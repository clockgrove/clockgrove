import assert from "node:assert/strict";
import { parseSource } from "../scripts/boundary-run.mjs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { shownName, shownValue } from "../scripts/check-secrets.mjs";
import {
  parseJsonFile,
  readWorld,
  readWorldEnvironment,
  reservedEnvironments,
  worldEnvironments,
} from "../scripts/world/repository.mjs";
import {
  environmentSchema,
  modelGatewayCredentials,
  nameLimit,
  resourcePrefix,
  secretSchema,
  playerMediaSecrets,
} from "./environment-schema.ts";

const rootDirectory = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export async function readJson(root, relative) {
  return JSON.parse(await readFile(path.join(root, relative), "utf8"));
}

// Parse only literal data; never evaluate or import the native Cloudflare module.
export function deploymentSurface(source) {
  const file = parseSource("apps/runtime/src/cloudflare-entry.ts", source);
  function literal(node) {
    if (ts.isAsExpression(node)) return literal(node.expression);
    if (ts.isStringLiteral(node)) return node.text;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
    if (ts.isObjectLiteralExpression(node))
      return Object.fromEntries(
        node.properties.map((property) => {
          assert(ts.isPropertyAssignment(property), "deployment manifest must be literal data");
          return [property.name.getText(file).replaceAll('"', ""), literal(property.initializer)];
        }),
      );
    throw new Error("deployment manifest must be literal data");
  }
  const exports = new Set();
  let manifest;
  for (const statement of file.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements) exports.add(element.name.text);
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (declaration.name.getText(file) === "runtimeBindingManifest")
          manifest = literal(declaration.initializer);
  }
  assert(manifest, "runtime deployment manifest missing");
  return { manifest, exports };
}

// Decision: Durable Objects are created beside the database too: `placement` moves only the
// Worker's fetch handlers, and an owner's command makes about 40 sequential statements. Cloudflare's
// location hints (developers.cloudflare.com/durable-objects/reference/data-location/) by database
// region; closed, so a region gets its hint here before any environment can use it.
const durableObjectLocationHints = { "aws-us-west-2": "wnam" };

export function durableObjectLocationHint(region) {
  assert(
    Object.hasOwn(durableObjectLocationHints, region),
    `no Durable Object location hint for database region ${region}`,
  );
  return durableObjectLocationHints[region];
}

// The runtime's optional Durable Objects a Wrangler file binds, by binding name. Only the binding
// name decides: a wrong class under it is drift the full comparison refuses.
export function optionalDurableObjects(config, manifest) {
  const bound = new Set((config.durable_objects?.bindings ?? []).map(({ name }) => name));
  return Object.fromEntries(
    Object.entries(manifest.optionalDurableObjects).filter(([binding]) => bound.has(binding)),
  );
}

// Publication installs a definition for every visitor policy. Member play and both kinds of
// guest entry need the object that serves it. Only resources named by the manifest count.
async function hasVisitorPolicy(directory) {
  const root = await realpath(directory);
  const manifest = parseJsonFile(
    await readFile(path.join(root, "manifest.json"), "utf8"),
    "manifest.json",
  );
  const resources = path.join(root, "resources");
  for (const [index, policy] of (manifest.policies ?? []).entries()) {
    const field = `manifest.json policies[${index}]`;
    const file = path.resolve(resources, policy.path);
    assert(
      file.startsWith(resources + path.sep) &&
        (await realpath(file).catch(() => undefined)) === file,
      `${field} must name a file inside resources`,
    );
    const value = parseJsonFile(await readFile(file, "utf8"), field);
    if (value?.type === "clockgrove.visitor-policy") return true;
  }
  return false;
}

class MissingBindings extends assert.AssertionError {}

function requireBindings(config, runtime, objects, queues, migrations, configPath, fixtureStaging) {
  const missing = [];
  for (const [items, key, bindings] of [
    [config.durable_objects?.bindings, "name", objects],
    [config.workflows, "binding", runtime.workflows],
  ]) {
    for (const [name, type] of Object.entries(bindings))
      if (!items?.some((item) => item[key] === name && item.class_name === type))
        missing.push(`binding ${name} (${type})`);
  }
  for (const [items, names] of [
    [config.queues?.producers, [...runtime.queues, ...runtime.deadLetterQueues]],
    [config.r2_buckets, Object.keys(runtime.r2Buckets)],
    [config.analytics_engine_datasets, runtime.analyticsEngine],
  ]) {
    for (const name of names)
      if (!items?.some((item) => item.binding === name)) missing.push(`binding ${name}`);
  }
  if (fixtureStaging && config.version_metadata?.binding !== "QUALIFICATION_VERSION")
    missing.push("binding QUALIFICATION_VERSION");
  for (const name of runtime.variables)
    if (!Object.hasOwn(config.vars ?? {}, name)) missing.push(`variable ${name}`);
  for (const [index, { tag, new_sqlite_classes, renamed_classes }] of migrations.entries()) {
    const actual = config.migrations?.[index];
    if (renamed_classes) {
      for (const { from, to } of renamed_classes)
        if (actual?.tag !== tag || !actual.renamed_classes?.some((item) => item.from === from && item.to === to))
          missing.push(`Durable Object migrations ${tag} renamed_classes [${from} to ${to}]`);
      continue;
    }
    const absent = new_sqlite_classes.filter(
      (name) => actual?.tag !== tag || !actual.new_sqlite_classes?.includes(name),
    );
    if (absent.length)
      missing.push(`Durable Object migrations ${tag} new_sqlite_classes [${absent.join(", ")}]`);
  }
  for (const cron of Object.values(runtime.crons))
    if (!config.triggers?.crons?.includes(cron)) missing.push(`cron trigger "${cron}"`);
  for (const { name } of queues)
    if (!config.queues?.consumers?.some(({ queue }) => queue === name))
      missing.push(`queue consumer ${name}`);
  if (missing.length)
    throw new MissingBindings({ message: `${configPath}: missing ${missing.join(", ")}` });
}

export function verifyWrangler(config, manifest, surface, root, configPath, visitors = false) {
  assert.equal(
    path.resolve(root, path.dirname(configPath), config.main),
    path.join(root, "apps/runtime/src/cloudflare-entry.ts"),
  );
  assert.equal(config.name, manifest.resources.worker);
  assert.equal(config.compatibility_date, manifest.compatibilityDate);
  const fixtureStaging =
    path.resolve(root, configPath) === path.join(root, "worlds/fixture/deploy/wrangler/staging.json");
  // Decision: the fixture's validation deployment replays committed scenarios inside one request
  // (Wave 8). On staging, cedar-growth used 32.5 s of CPU, past the 30 s default, and
  // months-fast-forward replays about twice as long. HTTP requests may take up to 5 minutes of CPU
  // (developers.cloudflare.com/workers/platform/limits/). A staged copy in another world may carry
  // the same limit; every other deployment keeps the default.
  if (fixtureStaging || (manifest.environment === "staging" && config.limits !== undefined))
    assert.deepEqual(config.limits, { cpu_ms: 300_000 });
  else assert.equal(config.limits, undefined);
  // The fixture requires this profile. A staged copy in another world can use the same
  // bindings without owning the fixture host, while ordinary worlds keep the base profile.
  const stagedMcp =
    manifest.environment === "staging" &&
    (fixtureStaging || config.compatibility_flags?.includes("global_fetch_strictly_public"));
  assert.deepEqual(
    config.compatibility_flags,
    stagedMcp ? ["nodejs_compat", "global_fetch_strictly_public"] : ["nodejs_compat"],
  );
  // Decision: requests run beside the database, in the cloud region of its Neon region, not beside
  // the caller. An authenticated request makes many database round trips in sequence: on staging
  // they took 2.3 to 2.8 s from PDX, beside the database, and 8.7 to 10.5 s from IAD.
  assert.deepEqual(config.placement, {
    region: manifest.resources.database.region.replace("-", ":"),
  });
  const pairs = (items, key) => {
    assert.equal(new Set(items.map((item) => item[key])).size, items.length, "duplicate binding");
    return Object.fromEntries(items.map((item) => [item[key], item.class_name]));
  };
  // The runtime's own Durable Objects and Workflows run in this Worker: a `script_name` would bind
  // the same names to another Worker, another world's in a shared account.
  for (const [kind, items, key] of [
    ["Durable Object", config.durable_objects?.bindings ?? [], "name"],
    ["workflow", config.workflows ?? [], "binding"],
  ])
    for (const item of items)
      assert(
        item.script_name === undefined,
        `${configPath}: ${kind} binding ${shownValue(item[key])} names another Worker through script_name; the runtime's own must be in its own Worker`,
      );
  const ownerObjects =
    manifest.environment === "local" || stagedMcp ? surface.manifest.localDurableObjects : {};
  const optionalObjects = optionalDurableObjects(config, surface.manifest);
  if (visitors)
    optionalObjects.GUEST_DO = surface.manifest.optionalDurableObjects.GUEST_DO;
  const objects = { ...surface.manifest.durableObjects, ...ownerObjects, ...optionalObjects };
  const classes = Object.values(surface.manifest.durableObjects);
  // Each later group of classes is created by its own migration, appended after the tags before it.
  const migrations = [classes, Object.values(ownerObjects), optionalObjects.GUEST_DO ? ["PrivateGameDO"] : []]
    .filter((group) => group.length > 0)
    .map((group, index) => ({ tag: `v${index + 1}`, new_sqlite_classes: group }));
  if (optionalObjects.GUEST_DO)
    migrations.push({ tag: `v${migrations.length + 1}`, renamed_classes: [{from:"PrivateGameDO",to:optionalObjects.GUEST_DO}] });
  const queues = Object.values(manifest.resources.queues);
  requireBindings(config, surface.manifest, objects, queues, migrations, configPath, fixtureStaging);
  if (fixtureStaging) assert.deepEqual(config.version_metadata, { binding: "QUALIFICATION_VERSION" });
  assert.equal(
    config.vars?.DURABLE_OBJECT_LOCATION_HINT,
    durableObjectLocationHint(manifest.resources.database.region),
  );
  assert.deepEqual(pairs(config.durable_objects.bindings, "name"), objects);
  assert.deepEqual(pairs(config.workflows, "binding"), surface.manifest.workflows);
  assert.deepEqual(config.migrations, migrations, `${configPath}: Durable Object migrations`);
  for (const name of [
    ...classes,
    ...Object.values(ownerObjects),
    ...Object.values(optionalObjects),
    ...Object.values(surface.manifest.workflows),
  ])
    assert(surface.exports.has(name), `${name} must be exported`);
  assert.equal(new Set(config.workflows.map(({ name }) => name)).size, config.workflows.length);
  const { OWNER_CREATION: ownerCreation, ...vars } = config.vars;
  assert.deepEqual(Object.keys(vars).sort(), [...surface.manifest.variables].sort());
  assert(
    ownerCreation === undefined || ["worker", "hint"].includes(ownerCreation),
    `${configPath}: OWNER_CREATION is worker (the default) or hint, how new Durable Objects are created (docs/runbooks/runtime.md#where-owners-run)`,
  );
  // The deploy adds the Worker's rate-limiting bindings at publication, with namespaces derived
  // from the (world, environment) pair (requestLimits, scripts/ci/deployment-authority.mjs),
  // as it adds Hyperdrive's id; a committed file declares none.
  assert.deepEqual(surface.manifest.rateLimits, ["REQUEST_LIMIT", "RELAY_REQUEST_LIMIT"]);
  assert.equal(
    config.ratelimits,
    undefined,
    `${configPath}: ratelimits is added by the deploy at publication`,
  );
  // OpenTofu owns the Worker's one hostname binding (its route on the runtime host). A Wrangler
  // route could claim another world's host in the same zone, so a committed file declares none.
  for (const key of ["route", "routes"])
    assert.equal(
      config[key],
      undefined,
      `${configPath}: ${key} is refused; OpenTofu binds the Worker to its runtime host`,
    );
  assert.deepEqual(
    config.queues.producers.map(({ binding }) => binding).sort(),
    [...surface.manifest.queues, ...surface.manifest.deadLetterQueues].sort(),
  );
  assert.deepEqual(
    config.analytics_engine_datasets,
    surface.manifest.analyticsEngine.map((binding) => ({
      binding,
      dataset: manifest.resources.analytics,
    })),
  );
  // Each R2 binding names the bucket its environment declares (and OpenTofu creates) for its key.
  assert.deepEqual(
    config.r2_buckets,
    Object.entries(surface.manifest.r2Buckets).map(([binding, bucket]) => {
      assert(bucket in manifest.resources.buckets, `${binding} names an undeclared bucket`);
      return { binding, bucket_name: manifest.resources.buckets[bucket] };
    }),
    "R2 bindings must name the environment's declared buckets",
  );
  // `scheduled` dispatches on the cron expression, so each trigger must be one the entry names.
  assert.deepEqual(
    config.triggers.crons,
    Object.values(surface.manifest.crons),
    "Cron Triggers must match the runtime entry",
  );
  assert.equal(config.vars.RUNTIME_ORIGIN, `https://${manifest.domains.runtime}`);
  assert.equal(config.vars.PROVIDER_ENVIRONMENT, manifest.authentication.providerEnvironment);
  assert.equal(config.vars.TRUSTED_ISSUERS, JSON.stringify(manifest.authentication.trustedIssuers));
  assert.equal(config.vars.CLIENT_ORIGINS, JSON.stringify(manifest.authentication.clientOrigins));
  assert.equal(config.vars.SAFETY_RULES, JSON.stringify(manifest.authentication.safetyRules));
  assert.equal(new Set(config.queues.producers.map(({ queue }) => queue)).size, queues.length * 2);
  assert.equal(config.queues.consumers.length, queues.length);
  for (const [index, binding] of surface.manifest.queues.entries()) {
    const producer = config.queues.producers.find((producer) => producer.binding === binding);
    assert.equal(producer.queue, queues[index].name);
    assert.equal(config.vars[`${binding}_NAME`], producer.queue);
    assert.deepEqual(
      config.queues.producers.find(({ binding }) => binding === surface.manifest.deadLetterQueues[index]),
      { binding: surface.manifest.deadLetterQueues[index], queue: queues[index].deadLetter },
    );
    // Decision: `max_batch_timeout: 0`, as the local runtime consumes. The consumer handles each
    // message on its own, so waiting to fill a batch (Cloudflare's default, 5 s) only delays a
    // reaction or an effect; messages already waiting still arrive together.
    assert.deepEqual(
      config.queues.consumers.filter(({ queue }) => queue === producer.queue),
      [
        {
          queue: producer.queue,
          dead_letter_queue: queues[index].deadLetter,
          max_retries: 30,
          max_batch_timeout: 0,
        },
      ],
    );
  }
}

// Workflows are named per account like the declared resources, so they carry the same
// (world, environment) prefix and limit.
function verifyWorkflowNames(wrangler, prefix, configPath) {
  for (const { name } of wrangler.workflows ?? []) {
    assert(
      typeof name === "string" && name.startsWith(prefix),
      `${configPath}: each workflow name must start with ${prefix}`,
    );
    assert(
      name.length <= nameLimit,
      `${configPath}: workflow ${shownName(name)} is longer than ${nameLimit} characters, Cloudflare's name limit`,
    );
  }
}

const runtimeEntry = (root) => path.join(root, "apps/runtime/src/cloudflare-entry.ts");

// One world environment's Wrangler file against its validated manifest and the runtime entry: the
// Worker, every binding and every workflow are the environment's own, before a deploy publishes
// them or a retire deletes them. A world outside the checkout cannot point at Clockgrove's entry;
// the deploy sets `main` to it, so its file is checked as if it did, and so is one that names none.
export async function checkWorldWrangler(world, manifest, wrangler, file, root = rootDirectory) {
  const surface = deploymentSurface(await readFile(runtimeEntry(root), "utf8"));
  const configPath = path.relative(root, path.join(world.directory, file));
  const outside = configPath.startsWith("..") || path.isAbsolute(configPath);
  const checked =
    wrangler.main === undefined || outside
      ? { ...wrangler, main: path.relative(path.dirname(path.join(root, configPath)), runtimeEntry(root)) }
      : wrangler;
  verifyWrangler(
    checked,
    manifest,
    surface,
    root,
    configPath,
    await hasVisitorPolicy(world.directory),
  );
  verifyWorkflowNames(wrangler, resourcePrefix(world.slug, manifest.environment), configPath);
}

export const requiredSecrets = Object.fromEntries([
  ["CLOUDFLARE_API_TOKEN", "opentofu/cloudflare"],
  ["NEON_API_KEY", "opentofu/neon"],
  ["INFRA_STATE_ACCESS_KEY_ID", "opentofu/state"],
  ["INFRA_STATE_SECRET_ACCESS_KEY", "opentofu/state"],
  ["DATABASE_URL", "hyperdrive/runtime-role"],
  ["MIGRATION_DATABASE_URL", "database/migrations"],
  ["SUPPORT_DATABASE_URL", "database/support"],
  ["BACKUP_DATABASE_URL", "database/backup-verification"],
  ["RUNTIME_SIGNING_SECRET", "runtime/signing"],
  ["MANAGEMENT_DATABASE_URL", "runtime/management-readers"],
  ["WORLD_AUTHORIZATION_DATABASE_URL", "runtime/world-authorization"],
  ["MODEL_PROVIDER_API_KEY", "ai-gateway/provider"],
  ["TURNSTILE_SECRET_KEY", "runtime/turnstile"],
  ["CF_ACCESS_CLIENT_SECRET", "operations/access"],
  ["SENTRY_OTLP_TOKEN", "observability/sentry"],
  ["ARTIFACT_KEYRING", "runtime/artifact-encryption"],
]);

/**
 * The secrets an environment declares: the catalog, plus the key of the model gateway its manifest
 * names. Paid world media and player checks share the Vercel credential.
 * @param {{ modelGateway?: keyof typeof modelGatewayCredentials, mediaFactory?: {paid?: object}, mediaSearch?: string, playerMedia?: object }} manifest
 */
export function declaredSecrets(manifest) {
  return {
    ...requiredSecrets,
    ...(manifest.mediaSearch ? { MEDIA_SEARCH_KEY: "runtime/media-search" } : {}),
    ...(manifest.mediaFactory?.paid || manifest.playerMedia ? { [modelGatewayCredentials.vercel]: "runtime/model-gateway" } : {}),
    ...(manifest.modelGateway === undefined
      ? {}
      : { [modelGatewayCredentials[manifest.modelGateway]]: "runtime/model-gateway" }),
    ...(manifest.playerMedia && Object.fromEntries(playerMediaSecrets.map((name) => [name, "runtime/player-media"]))),
  };
}

// Checks Clockgrove's no-account environments and every environment of one world (by default the
// fixture world, Clockgrove's own).
export async function checkInfrastructure(root, worldDirectory = path.join(root, "worlds/fixture")) {
  const surface = deploymentSurface(
    await readFile(path.join(root, "apps/runtime/src/cloudflare-entry.ts"), "utf8"),
  );
  assert.deepEqual(surface.manifest.secrets, [
    "RUNTIME_SIGNING_SECRET",
    "MANAGEMENT_DATABASE_URL",
    "WORLD_AUTHORIZATION_DATABASE_URL",
    "ARTIFACT_KEYRING",
  ]);
  const allQueues = [];
  // Clockgrove's own no-account environments, then every environment of the world.
  const world = await readWorld(worldDirectory);
  const declared = [
    ...reservedEnvironments.map((environment) => ({
      environment,
      configPath: `infra/wrangler/${environment}.json`,
      read: async () => ({
        config: environmentSchema.parse(
          await readJson(root, `infra/environments/${environment}.json`),
        ),
        secrets: secretSchema.parse(
          await readJson(root, `infra/environments/${environment}.secrets.json`),
        ),
        wrangler: await readJson(root, `infra/wrangler/${environment}.json`),
      }),
    })),
    ...(await worldEnvironments(world)).map((environment) => ({
      environment,
      configPath: path.relative(
        root,
        path.join(world.directory, `deploy/wrangler/${environment}.json`),
      ),
      // A world outside the checkout cannot point at Clockgrove's entry; the deploy and
      // infra:validate set `main` to it, so a file that names none is checked as if it did.
      read: async () => {
        const read = await readWorldEnvironment(world, environment);
        if (read.wrangler.main !== undefined) return read;
        const entry = path.join(root, "apps/runtime/src/cloudflare-entry.ts");
        const directory = path.join(world.directory, "deploy/wrangler");
        return { ...read, wrangler: { ...read.wrangler, main: path.relative(directory, entry) } };
      },
    })),
  ];
  const missing = [];
  for (const { environment, configPath, read } of declared) {
    const files = await read().catch((error) => {
      if (!(error instanceof MissingBindings)) throw error;
      missing.push(error.message);
    });
    if (!files) continue;
    const { config: manifest, secrets: declaration, wrangler } = files;
    assert.equal(manifest.environment, environment);
    assert.equal(declaration.environment, environment);
    assert.deepEqual(
      Object.fromEntries(declaration.secrets.map(({ name, consumer }) => [name, consumer])),
      reservedEnvironments.includes(environment) ? {} : declaredSecrets(manifest),
    );
    verifyWrangler(wrangler, manifest, surface, root, configPath);
    verifyWorkflowNames(
      wrangler,
      resourcePrefix(reservedEnvironments.includes(environment) ? undefined : world.slug, environment),
      configPath,
    );
    allQueues.push(
      ...Object.values(manifest.resources.queues).flatMap(({ name, deadLetter }) => [
        name,
        deadLetter,
      ]),
    );
  }
  assert(!missing.length, missing.join("; "));
  assert.equal(
    new Set(allQueues).size,
    allQueues.length,
    "environments must isolate physical queues",
  );
}
