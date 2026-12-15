// `pnpm infra:retire <environment> <commit> --world <dir> [--delete]`: retires the deployment a
// world's hosted environment got from <commit>, a commit of the world's repository (for a world
// inside the Clockgrove checkout, such as worlds/fixture, a Clockgrove commit), the runbook's "Moving a deployment to the Clockgrove names" steps 1 to 5
// (docs/runbooks/infrastructure.md). Runs in the environment's GitHub job (.github/workflows/retire.yml)
// with CLOUDFLARE_API_TOKEN, NEON_API_KEY, the INFRA_STATE_* settings, GITHUB_TOKEN and
// GITHUB_REPOSITORY. Without --delete it is a dry run: it lists everything it would delete and
// changes nothing. It never writes the OpenTofu state bucket itself (OpenTofu updates state while it
// destroys) and never changes anything on GitHub.
//
//   1. refuses while a Guarded release run is queued, waiting or running, or the state is locked;
//   2. records the newest state backup key;
//   3. deletes the commit's Worker (Cloudflare's API) and any of its Workflows left;
//   4. empties the commit's three buckets and applies a reviewed `tofu plan -destroy` made in a copy
//      of the commit's infra/, given the world's environment at that commit, with the
//      `prevent_destroy` lines removed;
//   5. checks that no name from the commit but the metrics dataset remains in Cloudflare or Neon.
//
// A reviewed delete Cloudflare answers with 404 is dropped from state and the destroy goes on. A
// retire from before the world scope whose earlier run destroyed the buckets and then failed
// resumes when dispatched again (destroyedByThisRetire).
//
// A Clockgrove commit from before the (world, environment) scope (#402), whose main.tf declares no
// `world`, deployed Clockgrove's own `development` or `staging` (scripts/ci/state-store.mjs,
// preWorldScope). For the world inside the checkout, the fixture world, such a commit is retired as
// it deployed: its environment and Wrangler files are its infra/environments/ and infra/wrangler/
// ones, its names carry `clockgrove-<environment>-` and hold no `--`, and its state is
// `<environment>/terraform.tfstate`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maskedOutput, maskSecretValues, shownName } from "./check-secrets.mjs";
import { diagnosticCodes, tofuDiagnostics, tofuErrors, tofuLimits } from "./ci/deploy.mjs";
import {
  deployScope,
  hostedTofuEnv,
  stateBackend,
  stateSecrets,
} from "./ci/deployment-authority.mjs";
import { root } from "./ci/evidence.mjs";
import { assertRoutingMetadata } from "./ci/routing-metadata.mjs";
import {
  describeLock,
  isBackupKey,
  preWorldScope,
  readLock,
  scopeKeys,
  scopeName,
  shownKey,
  stateStore,
} from "./ci/state-store.mjs";
import { ownedSubprocess } from "./lib/subprocess.mjs";
import { withProviderIpc } from "./provider-ipc.mjs";
import {
  parseJsonFile,
  readWorld,
  readWorldEnvironment,
  resourcePrefix,
  worldEnvironments,
  worldSlug,
} from "./world/repository.mjs";

const usage = "infra:retire <environment> <40-character commit> --world <dir> [--delete]";
// Release runs in these states may still deploy (GitHub's run statuses that are not completed).
const liveRunStatuses = ["queued", "waiting", "requested", "pending", "in_progress"];
const requestTimeout = () => AbortSignal.timeout(30_000);

// The paths at a commit of a repository, extracted into a new temporary directory from its object
// store.
function extract(repository, commit, paths, directory) {
  const tar = execFileSync("git", ["-C", repository, "archive", "--format=tar", commit, ...paths], {
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", directory], { input: tar });
}

// The Clockgrove commit the world's commit pinned: its CLOCKGROVE_COMMIT then, or, for a world kept
// in the Clockgrove checkout itself, the commit.
function pinnedClockgrove(worldRepository, commit, prefix, inCheckout) {
  let pin;
  try {
    pin = execFileSync(
      "git",
      ["-C", worldRepository, "show", `${commit}:${prefix}CLOCKGROVE_COMMIT`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).replace(/\n$/u, "");
  } catch {
    assert(
      inCheckout,
      `commit ${commit} of the world's repository has no ${prefix}CLOCKGROVE_COMMIT`,
    );
    return commit;
  }
  assert(/^[0-9a-f]{40}$/u.test(pin), `commit ${commit} pins no 40-character Clockgrove commit`);
  return pin;
}

// Every name the commit gave the environment: its manifest's resource names (but the metrics
// dataset, which only ages out), its Worker and Workflow names, and the names main.tf builds from
// the environment (the zone rulesets).
// `scope` is the (world, environment) pair; the commit's main.tf names resources from its prefix.
export function commitNames(config, wrangler, mainTf, scope) {
  const { analytics: _metrics, database, queues, buckets, ...single } = config.resources;
  const templated = [...mainTf.matchAll(/\bname\s*=\s*"([^"]*)"/gu)]
    .map(([, name]) => name)
    .filter((name) => /\$\{(?:var\.environment|local\.prefix)\}/u.test(name))
    .map((name) =>
      name
        .replaceAll("${local.prefix}", resourcePrefix(scope.world, scope.environment).slice(0, -1))
        .replaceAll("${var.environment}", scope.environment),
    )
    .filter((name) => !name.includes("${"));
  return [
    ...new Set([
      ...Object.values(single),
      ...Object.values(queues).flatMap(({ name, deadLetter }) => [name, deadLetter]),
      ...Object.values(buckets),
      database.project,
      wrangler.name,
      ...(wrangler.workflows ?? []).map(({ name }) => name),
      ...templated,
    ]),
  ].sort();
}

// A name a message may print, or the withheld text (scripts/check-secrets.mjs).
export { shownName };

// The names a planned delete carries in its prior state: a resource's name, a queue's or a
// bucket lifecycle's bucket name, a Worker route's script, an AI Gateway's id (its name).
export function plannedNames({ type, change }) {
  const before = change.before ?? {};
  const fields = ["name", "queue_name", "bucket_name", "script"];
  if (type === "cloudflare_ai_gateway") fields.push("id");
  return fields.map((field) => before[field]).filter((name) => typeof name === "string");
}

// The Cloudflare API with the environment's token: one result, every page of a list, or a delete.
// A refusal names the endpoint and Cloudflare's error codes, never the request.
// The endpoint a refusal names: its fixed path words only. An account or zone ID, a resource name or
// an R2 object key, which may hold anything, is printed as `…`.
const endpointWords = new Set([
  "consumers",
  "objects",
  "queues",
  "r2",
  "buckets",
  "routes",
  "scripts",
  "workers",
  "workflows",
]);
export const endpointKind = (suffix) =>
  suffix
    .split("?")[0]
    .replace(/^(?:accounts|zones)\/[^/]+\//u, "")
    .split("/")
    .map((word) => (endpointWords.has(word) ? word : "…"))
    .join("/")
    .replace(/(?:\/…)+/gu, "/…");

function cloudflareApi(token, request) {
  const base = "https://api.cloudflare.com/client/v4/";
  const call = async (suffix, method = "GET") => {
    const response = await request(`${base}${suffix}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: requestTimeout(),
    });
    const body = await response.json().catch(() => null);
    if (method === "DELETE" && response.status === 404) return null;
    const codes = (body?.errors ?? []).map((error) => error.code).join(", ");
    assert(
      response.ok && body?.success,
      `Cloudflare ${method} ${endpointKind(suffix)} refused (HTTP ${response.status}${codes ? `, codes ${codes}` : ""})`,
    );
    return body;
  };
  return {
    delete: (suffix) => call(suffix, "DELETE"),
    // Page-numbered lists; R2's lists are cursor-paged and return `{ buckets }` for buckets.
    async list(suffix, { cursor = false } = {}) {
      const items = [];
      const separator = suffix.includes("?") ? "&" : "?";
      for (let page = 1, next = ""; ; page++) {
        const body = await call(
          cursor
            ? `${suffix}${separator}per_page=1000${next ? `&cursor=${encodeURIComponent(next)}` : ""}`
            : `${suffix}${separator}page=${page}&per_page=50`,
        );
        const result = Array.isArray(body.result) ? body.result : (body.result?.buckets ?? []);
        items.push(...result);
        if (cursor) {
          next = body.result_info?.cursor ?? "";
          if (!next || body.result_info?.is_truncated === false) return items;
        } else if (
          result.length === 0 ||
          items.length >= (body.result_info?.total_count ?? items.length)
        )
          return items;
      }
    },
  };
}

// Release runs that may still deploy. A dispatched run waiting for approval counts.
async function liveReleaseRuns(env, request) {
  assert(env.GITHUB_TOKEN?.trim() && env.GITHUB_REPOSITORY?.trim(), "missing GITHUB_TOKEN");
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const runs = [];
  for (const status of liveRunStatuses) {
    const response = await request(
      `${api}/repos/${env.GITHUB_REPOSITORY}/actions/workflows/release.yml/runs?status=${status}&per_page=100`,
      {
        headers: {
          authorization: `Bearer ${env.GITHUB_TOKEN}`,
          accept: "application/vnd.github+json",
        },
        signal: requestTimeout(),
      },
    );
    assert(response.ok, `GitHub release run listing unavailable (HTTP ${response.status})`);
    const { workflow_runs: found } = await response.json();
    assert(Array.isArray(found), "GitHub release run listing malformed");
    runs.push(...found.map((run) => `${run.id} (${run.status})`));
  }
  return runs;
}

// Names from `names` still present in the environment's Cloudflare account and zone, and the Neon
// project `project` if it still exists.
async function remainingNames(names, project, config, env, cloudflare, request) {
  const wanted = new Set(names);
  const account = `accounts/${config.safeIds.cloudflareAccountId}`;
  const zone = `zones/${config.safeIds.cloudflareZoneId}`;
  const found = [];
  for (const [kind, suffix, field, options] of [
    ["Worker", `${account}/workers/scripts`, "id"],
    ["Workflow", `${account}/workflows`, "name"],
    ["Durable Object namespace of", `${account}/workers/durable_objects/namespaces`, "script"],
    ["queue", `${account}/queues`, "queue_name"],
    ["R2 bucket", `${account}/r2/buckets`, "name", { cursor: true }],
    ["Hyperdrive", `${account}/hyperdrive/configs`, "name"],
    ["AI Gateway", `${account}/ai-gateway/gateways`, "id"],
    ["Turnstile widget", `${account}/challenges/widgets`, "name"],
    ["Access service token", `${account}/access/service_tokens`, "name"],
    ["zone ruleset", `${zone}/rulesets`, "name"],
    ["Worker route to", `${zone}/workers/routes`, "script"],
  ])
    for (const item of await cloudflare.list(suffix, options))
      if (wanted.has(item[field])) found.push(`${kind} ${shownName(item[field])}`);
  const response = await request(
    `https://console.neon.tech/api/v2/projects?search=${encodeURIComponent(project)}&limit=400`,
    {
      headers: {
        authorization: `Bearer ${env.NEON_API_KEY}`,
        accept: "application/json",
      },
      signal: requestTimeout(),
    },
  );
  assert(response.ok, `Neon project listing unavailable (HTTP ${response.status})`);
  const { projects } = await response.json();
  assert(Array.isArray(projects) && projects.length < 400, "Neon project listing incomplete");
  for (const { name, id } of projects)
    if (name === project)
      found.push(`Neon project ${shownName(name)} (${maskSecretValues(String(id))})`);
  return [...new Set(found)].sort();
}

// The managed resource instances of a raw OpenTofu state, each as its address parts and ID, and
// the names of its R2 buckets. Null when the text is no state.
function stateInstances(text) {
  let state;
  try {
    state = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(state?.resources)) return null;
  const instances = new Set();
  const buckets = new Set();
  for (const resource of state.resources.filter(({ mode }) => mode === "managed"))
    for (const { index_key: key, attributes } of resource.instances ?? []) {
      instances.add(
        JSON.stringify([
          resource.module ?? "",
          resource.type,
          resource.name,
          key ?? null,
          attributes?.id ?? null,
        ]),
      );
      if (resource.type === "cloudflare_r2_bucket") buckets.add(attributes?.name);
    }
  return { instances, buckets };
}

// Before the world scope only: whether this pair's state lacks the commit's buckets `missing`
// because an earlier run of this same retire destroyed them and then failed. The newest backup
// `backup` is the one the commit's own deploy wrote last (its label ends in the commit's first 12
// characters) and holds every bucket of the commit; the state holds no resource instance that backup
// does not (same address and ID), so it is that deployment less what was destroyed; and no missing
// bucket is left in Cloudflare. Cloudflare is read only once the state bucket has shown the rest.
async function destroyedByThisRetire({
  store,
  scope,
  backup,
  commit,
  buckets,
  missing,
  listBuckets,
}) {
  if (!backup?.endsWith(`-${commit.slice(0, 12)}.tfstate`)) return false;
  const saved = stateInstances(String((await store.get(backup)) ?? ""));
  const now = stateInstances(String((await store.get(scopeKeys(scope).state)) ?? ""));
  if (!saved || !now) return false;
  if (!buckets.every((bucket) => saved.buckets.has(bucket))) return false;
  if (![...now.instances].every((instance) => saved.instances.has(instance))) return false;
  const left = new Set((await listBuckets()).map(({ name }) => name));
  return !missing.some((bucket) => left.has(bucket));
}

// The reviewed deletes a failed destroy apply found already gone: every error is an HTTP 404 and
// every errored resource is a delete of `reviewed` not dropped before. Empty for any other failure.
function goneOnDelete(result, reviewed, dropped) {
  if (result.timedOut || result.signal || !Number.isInteger(result.status)) return [];
  const errored = [];
  for (const line of String(result.stdout ?? "").split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === "apply_errored") errored.push(event.hook ?? {});
  }
  const addresses = [...new Set(errored.map((hook) => hook.resource?.addr))];
  const errors = tofuErrors(result.stdout);
  const gone =
    errored.length > 0 &&
    errors.length > 0 &&
    errored.every(
      ({ action, resource }) =>
        action === "delete" && reviewed.has(resource?.addr) && !dropped.has(resource?.addr),
    ) &&
    errors.every(
      (diagnostic) =>
        diagnosticCodes(diagnostic).has("404") &&
        (!diagnostic.address || addresses.includes(diagnostic.address)),
    );
  return gone ? addresses : [];
}

// One OpenTofu or Wrangler call, bounded like the deploy's (scripts/ci/deploy.mjs, tofuLimits).
// Output is withheld on failure but for OpenTofu's reduced diagnostics. A failure `accept` takes
// returns null instead.
async function step(run, label, executable, args, options, accept = () => false) {
  const apply = args[0] === "apply";
  const result = await run(executable, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeoutMs: (apply ? tofuLimits.applySeconds : tofuLimits.callSeconds) * 1000,
    killGraceMs: tofuLimits.graceSeconds * 1000,
    stopSignal: "SIGINT",
    ...options,
  });
  if (result.status !== 0 || result.timedOut) {
    if (accept(result)) return null;
    const why = executable === "tofu" ? tofuDiagnostics(result.stdout) : "";
    assert.fail(
      `${label} ${result.timedOut ? "stopped at its time limit" : "failed"}${why ? `; ${why}` : ""}; other output withheld${executable === "tofu" ? "; the state lock may be held (pnpm infra:state lock)" : ""}`,
    );
  }
  maskedOutput().log(`${label}: done`);
  return result.stdout;
}

// Retires what `commit` deployed to the world's `target`. Returns the report's lines; throws on a
// refusal. `world` comes from readWorld; `request` (fetch), `run` (a subprocess) and `repository`
// (the Clockgrove checkout) and `worldRepository` (the world's own repository) are replaced only by
// the test.
export async function retire(target, commit, options = {}) {
  const {
    world,
    remove = false,
    env = process.env,
    request = fetch,
    run = ownedSubprocess,
    repository = root,
    log = (line) => maskedOutput(env).log(line),
  } = options;
  const relative = world ? path.relative(root, world.directory) : "";
  const inCheckout = !relative.startsWith("..") && !path.isAbsolute(relative);
  assert(world, usage);
  assert(
    (await worldEnvironments(world)).includes(target),
    `${usage}: ${target} is not a hosted environment of ${world.id}`,
  );
  assert(/^[0-9a-f]{40}$/u.test(commit ?? ""), usage);
  for (const name of ["CLOUDFLARE_API_TOKEN", "NEON_API_KEY", ...stateSecrets])
    assert(env[name]?.trim(), `missing ${name}`);
  const { config, files } = await readWorldEnvironment(world, target);
  assertRoutingMetadata(config, target);
  // The world's place in its own repository, where the commit's files are read.
  const prefix = execFileSync("git", ["-C", world.directory, "rev-parse", "--show-prefix"], {
    encoding: "utf8",
  }).trim();
  const deploy = `${prefix}deploy`;
  // The commit's deploy/ comes from the world's repository, and infra/ from the Clockgrove commit
  // that commit pinned.
  const worldRepository =
    options.worldRepository ??
    (inCheckout
      ? repository
      : execFileSync("git", ["-C", world.directory, "rev-parse", "--show-toplevel"], {
          encoding: "utf8",
        }).trim());
  const temporary = await mkdtemp(path.join(os.tmpdir(), `clockgrove-retire-${target}-`));
  try {
    const clockgrove = pinnedClockgrove(worldRepository, commit, prefix, inCheckout);
    try {
      extract(repository, clockgrove, ["infra"], temporary);
    } catch {
      assert.fail(`Clockgrove commit ${clockgrove} or its infra/ is not in this checkout`);
    }
    const infra = path.join(temporary, "infra");
    const read = async (file) => {
      assert(existsSync(path.join(temporary, file)), `commit ${commit} has no ${file}`);
      return readFile(path.join(temporary, file), "utf8");
    };
    const mainTf = await read("infra/opentofu/main.tf");
    const worldVariable = /^variable "world"/mu.test(mainTf);
    // A commit before the world scope; only the checkout's own world can have one.
    const preWorld = inCheckout && !worldVariable;
    try {
      extract(
        worldRepository,
        commit,
        [...(preWorld ? [] : [deploy]), `${prefix}manifest.json`],
        temporary,
      );
    } catch {
      assert.fail(`commit ${commit} or its ${deploy}/ is not in the world's repository`);
    }
    const configFile = preWorld ? `infra/environments/${target}.json` : `${prefix}${files.config}`;
    const wranglerFile = preWorld ? `infra/wrangler/${target}.json` : `${prefix}${files.wrangler}`;
    const oldConfig = await read(configFile);
    const old = parseJsonFile(oldConfig, `${commit}:${configFile}`);
    const wrangler = parseJsonFile(await read(wranglerFile), `${commit}:${wranglerFile}`);
    // The commit deployed this world: its manifest names the same world, so a repository that has
    // since changed worlds retires nothing of the one it held before.
    const oldManifest = parseJsonFile(
      await read(`${prefix}manifest.json`),
      `${commit}:${prefix}manifest.json`,
    );
    let oldSlug;
    try {
      oldSlug = worldSlug(oldManifest.id);
    } catch {
      oldSlug = undefined;
    }
    assert(
      oldSlug === world.slug,
      `commit ${commit} deploys another world than ${world.id}; refused`,
    );
    await mkdir(path.join(infra, "environments"), { recursive: true });
    await writeFile(path.join(infra, `environments/${target}.json`), oldConfig);
    for (const id of ["cloudflareAccountId", "cloudflareZoneId"])
      assert.equal(
        old.safeIds?.[id],
        config.safeIds[id],
        `commit ${commit} names a different Cloudflare ${id === "cloudflareAccountId" ? "account" : "zone"} for ${target} than ${files.config}; refused`,
      );
    const buckets = Object.values(old.resources.buckets ?? {});
    const scope = preWorld ? preWorldScope(target) : deployScope(world, target);
    // Steps 3 and 4 delete the Worker (each Queue consumer is that Worker), its Workflows and the
    // buckets outside OpenTofu, by the names the commit gives. Each must carry this pair's prefix,
    // the one infra/environment-schema.ts enforces, or a commit could name another world's
    // resource; every name is checked before the first request, the Worker first, and a refusal
    // names the offending one unless it is not shaped as a resource name.
    // A name from before the world scope holds no `--`, which every world's name holds, so it is
    // none of a world's whose slug begins with the environment's name.
    const pairPrefix = resourcePrefix(scope.world, scope.environment);
    const within = (name) =>
      typeof name === "string" &&
      name.startsWith(pairPrefix) &&
      name.length > pairPrefix.length &&
      !(scope.preWorld && name.includes("--"));
    for (const name of [
      wrangler.name,
      old.resources.worker,
      ...(wrangler.workflows ?? []).map((workflow) => workflow?.name),
      ...buckets,
    ])
      assert(
        within(name),
        `commit ${commit} names ${shownName(name)} outside ${scope.preWorld ? `${target}'s names before the world scope, prefix ${pairPrefix} without \`--\`` : `this world's ${target} prefix ${pairPrefix}`}; refused`,
      );
    // The Worker the commit publishes is the one its environment declares.
    assert(
      wrangler.name === old.resources.worker,
      `commit ${commit}'s ${wranglerFile} names another Worker than its ${configFile}; refused`,
    );
    assert(
      buckets.length > 0,
      `commit ${commit} names no bucket, so this pair's state cannot show it deployed them; refused`,
    );
    assert(
      !buckets.includes(env.INFRA_STATE_BUCKET),
      "the OpenTofu state bucket is one of the environment's buckets; refused",
    );
    const names = commitNames(old, wrangler, mainTf, scope);
    // The names a destroy plan may delete: the commit's own names and those of the resources inside
    // its Neon project and zone (branch, database, roles, the runtime DNS record).
    const { database } = old.resources;
    const ownNames = new Set([
      ...names,
      database.branch,
      database.database,
      ...Object.values(database.roles ?? {}),
      old.domains?.runtime,
    ]);
    const backend = stateBackend(scope, config, env.INFRA_STATE_BUCKET);
    const store = stateStore(
      backend.terraform.backend.s3,
      {
        accessKeyId: env.INFRA_STATE_ACCESS_KEY_ID,
        secretAccessKey: env.INFRA_STATE_SECRET_ACCESS_KEY,
      },
      request,
    );
    const cloudflare = cloudflareApi(env.CLOUDFLARE_API_TOKEN, request);
    const account = `accounts/${config.safeIds.cloudflareAccountId}`;

    // Step 1: hold deploys.
    const runs = await liveReleaseRuns(env, request);
    assert(
      runs.length === 0,
      `a Guarded release run may deploy (${runs.join(", ")}); retire once it has finished`,
    );
    const lock = await readLock(store, scope);
    assert(!lock, lock && `${describeLock(scope, store, lock)}; nothing retired`);

    // Step 2: the newest state backup.
    const backups = (await store.list(scopeKeys(scope).backups)).filter((key) =>
      isBackupKey(scope, key),
    );
    const backup = backups.at(-1);
    log(`newest state backup: ${backup ? `${store.bucket}/${shownKey(scope, backup)}` : "none"}`);
    await maskedOutput(env).summary(
      `Newest state backup: \`${backup ? shownKey(scope, backup) : "none"}\`\n`,
    );

    // The OpenTofu destroy, planned in the commit's own infra/ with its guards lifted only there.
    const work = path.join(infra, "opentofu");
    await writeFile(
      path.join(work, "main.tf"),
      mainTf.replace(/^.*\bprevent_destroy\s*=\s*true.*\n/gmu, ""),
    );
    await writeFile(path.join(work, "backend.tf.json"), JSON.stringify(backend));
    await withProviderIpc(work, async (ipc, anchor) => {
      const tofuEnv = hostedTofuEnv(env, ipc, anchor);
      const tofu = (label, args) => step(run, label, "tofu", args, { cwd: anchor, env: tofuEnv });
      await tofu("OpenTofu initialization", ["init", "-input=false", "-lockfile=readonly"]);
      const plan = path.join(anchor, "retire.tfplan");
      const planDestroy = () =>
        tofu("OpenTofu destroy plan", [
          "plan",
          "-destroy",
          "-input=false",
          `-var=environment=${target}`,
          // A commit's main.tf from before the (world, environment) prefix declares no world.
          ...(worldVariable ? [`-var=world=${scope.world}`] : []),
          "-var=activation_stage=routing",
          "-var=preserve_bindings=true",
          "-var=preserve_public_activation=true",
          `-out=${plan}`,
        ]);
      const show = async () =>
        JSON.parse(await tofu("OpenTofu destroy review", ["show", "-json", plan]));
      // The state holds whatever was last deployed, not necessarily `commit`'s deployment: every
      // named delete must carry one of the commit's names, or the plan destroys another deployment.
      // A plan made again after a resource was found gone deletes only what the first one did.
      const review = (proposed, allowed) => {
        const destroyed = [];
        for (const change of proposed.resource_changes ?? []) {
          assert(
            change.change.actions.every((action) => ["delete", "read", "no-op"].includes(action)),
            `the destroy plan would ${change.change.actions.join("+")} ${change.address}; refused`,
          );
          if (!change.change.actions.includes("delete")) continue;
          const named = plannedNames(change);
          const foreign = named.filter((name) => !ownNames.has(name));
          assert(
            foreign.length === 0,
            `the destroy plan would delete ${change.address} named ${foreign.map(shownName).join(", ")}, which commit ${commit} did not deploy; the state holds another deployment; refused`,
          );
          assert(
            !allowed || allowed.has(change.address),
            `the destroy plan made again would delete ${change.address}, which the reviewed plan did not; refused`,
          );
          destroyed.push({
            address: change.address,
            line: `${change.address}${named.length ? ` (${named.map(shownName).join(", ")})` : ""}`,
          });
        }
        return destroyed;
      };
      await planDestroy();
      const proposed = await show();
      const destroyed = review(proposed);
      // This pair's state holds the commit's deployment: the plan deletes each of its buckets. An
      // empty or other state proves nothing of the Worker, Workflows and buckets deleted outside
      // OpenTofu, so retirement stops before them.
      // Only an R2 bucket's own delete counts: a lifecycle, queue or route of the same name does not.
      const planned = new Set(
        (proposed.resource_changes ?? [])
          .filter(
            (change) =>
              change.type === "cloudflare_r2_bucket" && change.change.actions.includes("delete"),
          )
          .map((change) => change.change.before?.name),
      );
      const unowned = buckets.filter((bucket) => !planned.has(bucket));
      // Before the world scope, a retire that destroyed the buckets and then failed may resume.
      const resumed =
        unowned.length > 0 &&
        scope.preWorld &&
        (await destroyedByThisRetire({
          store,
          scope,
          backup,
          commit,
          buckets,
          missing: unowned,
          listBuckets: () => cloudflare.list(`${account}/r2/buckets`, { cursor: true }),
        }));
      if (resumed)
        log(
          `resuming: this retire already destroyed bucket ${unowned.map(shownName).join(", ")}; the state holds only what backup ${shownKey(scope, backup)} held`,
        );
      assert(
        unowned.length === 0 || resumed,
        `the state of ${scopeName(scope)} holds no bucket ${unowned.map(shownName).join(", ")} of commit ${commit}; it did not deploy this world's ${target}; refused`,
      );
      // Only now, with the state shown to hold the commit's deployment, are its resources read.
      // What steps 3 and 4 delete.
      const scripts = new Set(
        (await cloudflare.list(`${account}/workers/scripts`)).map((s) => s.id),
      );
      const workerExists = scripts.has(wrangler.name);
      // Cloudflare refuses to delete a Worker that still consumes a Queue (code 10064), so step 3
      // first removes it from every Queue's consumers.
      const consumers = workerExists
        ? (await cloudflare.list(`${account}/queues`)).flatMap((queue) =>
            (queue.consumers ?? [])
              .filter(
                (consumer) =>
                  (consumer.script ?? consumer.script_name ?? consumer.service) === wrangler.name,
              )
              .map((consumer) => ({
                queue: queue.queue_name,
                queueId: queue.queue_id,
                consumerId: consumer.consumer_id,
              })),
          )
        : [];
      const workflowNames = new Set((wrangler.workflows ?? []).map(({ name }) => name));
      const workflows = (await cloudflare.list(`${account}/workflows`))
        .map(({ name }) => name)
        .filter((name) => workflowNames.has(name));
      const existingBuckets = new Set(
        (await cloudflare.list(`${account}/r2/buckets`, { cursor: true })).map(({ name }) => name),
      );
      const objects = {};
      for (const bucket of buckets.filter((name) => existingBuckets.has(name)))
        objects[bucket] = (
          await cloudflare.list(`${account}/r2/buckets/${bucket}/objects`, {
            cursor: true,
          })
        ).map(({ key }) => key);
      const worker = shownName(wrangler.name);
      log(`Worker: ${workerExists ? worker : `${worker} (already gone)`}`);
      for (const { queue } of consumers) log(`Queue consumer: ${shownName(queue)} -> ${worker}`);
      for (const name of workflows) log(`Workflow: ${shownName(name)}`);
      for (const [bucket, keys] of Object.entries(objects)) {
        log(`bucket ${shownName(bucket)}: ${keys.length} objects`);
        // An object key is no resource name; only its secret-shaped spans are masked.
        for (const key of keys) log(`  object ${shownName(bucket)}/${maskSecretValues(key)}`);
      }
      for (const { line } of destroyed) log(`OpenTofu destroys: ${line}`);
      if (!remove) {
        log(`dry run: nothing deleted; dispatch again with dry_run off to delete the above`);
        return;
      }

      // Step 3: the Worker's Queue consumers, the Worker, then any of its Workflows Wrangler leaves.
      for (const { queue, queueId, consumerId } of consumers) {
        await cloudflare.delete(`${account}/queues/${queueId}/consumers/${consumerId}`);
        log(`removed ${worker} from the consumers of Queue ${shownName(queue)}`);
      }
      // Cloudflare's own delete, with the token the other steps use: `wrangler delete` asks
      // for more than the environment's token grants (code 10000) before it deletes anything.
      if (workerExists) {
        await cloudflare.delete(
          `${account}/workers/scripts/${encodeURIComponent(wrangler.name)}?force=true`,
        );
        log(`deleted Worker ${worker}`);
      }
      for (const { name } of await cloudflare.list(`${account}/workflows`))
        if (workflowNames.has(name)) {
          await cloudflare.delete(`${account}/workflows/${encodeURIComponent(name)}`);
          log(`deleted Workflow ${shownName(name)}`);
        }

      // Step 4: empty the buckets, then destroy exactly the reviewed plan.
      // A key listed again after its delete stops the retire rather than looping.
      for (const bucket of Object.keys(objects)) {
        const deleted = new Set();
        for (;;) {
          const keys = (
            await cloudflare.list(`${account}/r2/buckets/${bucket}/objects`, {
              cursor: true,
            })
          ).map(({ key }) => key);
          if (keys.length === 0) break;
          for (const key of keys) {
            assert(
              !deleted.has(key),
              `R2 object ${shownName(bucket)}/${maskSecretValues(key)} is still listed after its delete`,
            );
            await cloudflare.delete(
              `${account}/r2/buckets/${bucket}/objects/${key.split("/").map(encodeURIComponent).join("/")}`,
            );
            deleted.add(key);
          }
        }
        log(`emptied bucket ${shownName(bucket)} (${deleted.size} objects)`);
      }
      // A reviewed delete Cloudflare answers with 404 is already gone (a Worker's route goes with
      // the Worker): it is dropped from state and the rest planned, reviewed and applied again.
      // Each round drops a reviewed address not dropped before, so the rounds end.
      const reviewed = new Set(destroyed.map(({ address }) => address));
      const dropped = new Set();
      for (;;) {
        let gone = [];
        const applied = await step(
          run,
          "OpenTofu destroy apply",
          "tofu",
          ["apply", "-input=false", "-json", plan],
          { cwd: anchor, env: tofuEnv },
          (result) => (gone = goneOnDelete(result, reviewed, dropped)).length > 0,
        );
        if (applied !== null) break;
        for (const address of gone) {
          log(`OpenTofu destroy apply: ${address} is already gone (HTTP 404)`);
          await tofu(`OpenTofu drops ${address} from state`, ["state", "rm", address]);
          dropped.add(address);
        }
        await planDestroy();
        review(await show(), reviewed);
      }
    });
    if (!remove) return;

    // Step 5: nothing of the commit's names is left.
    const left = await remainingNames(
      names,
      old.resources.database.project,
      config,
      env,
      cloudflare,
      request,
    );
    assert(left.length === 0, `still present after the retire: ${left.join(", ")}`);
    log(
      `retired ${target} from ${commit}: no name from it remains but the metrics dataset ${shownName(old.resources.analytics)}`,
    );
  } finally {
    // Saved plans hold sensitive values.
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const output = maskedOutput();
  try {
    const at = args.indexOf("--world");
    assert(at >= 0 && args[at + 1], usage);
    const [target, commit, flag, ...rest] = args.toSpliced(at, 2);
    assert(rest.length === 0 && (flag === undefined || flag === "--delete"), usage);
    const world = await readWorld(args[at + 1]);
    await retire(target, commit, { world, remove: flag === "--delete" });
  } catch (error) {
    output.fail("infra:retire", error);
  }
}
