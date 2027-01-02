import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { restrictedRoleKeys } from "../database/deployment-roles.mjs";
import { resourcePrefix } from "../world/repository.mjs";
import { root } from "./evidence.mjs";
import { scopeKeys, stateStore } from "./state-store.mjs";

// The state backend's settings, read from the protected environment at job start: the bucket is
// the environment variable INFRA_STATE_BUCKET, and its bucket-scoped R2 credentials are the
// environment secrets INFRA_STATE_ACCESS_KEY_ID and INFRA_STATE_SECRET_ACCESS_KEY.
export const stateSecrets = ["INFRA_STATE_ACCESS_KEY_ID", "INFRA_STATE_SECRET_ACCESS_KEY"];

// A hosted deploy's scope: the (world, environment) pair that owns its state keys and resource names.
export const deployScope = (world, environment) => ({ world: world.slug, environment });

// The OpenTofu variables naming the scope, so derived names carry the pair's prefix.
export const scopeVars = (scope) => [
  `-var=environment=${scope.environment}`,
  `-var=world=${scope.world}`,
];

// Each budget has its own namespace for this (world, environment). Cloudflare shares counters
// between Workers in the same account and limits namespace ids to positive 31-bit integers.
export function requestLimits({ budgets }, scope) {
  const prefix = resourcePrefix(scope.world, scope.environment);
  const binding = (name, namespace, limit) => {
    const digest = createHash("sha256").update(namespace).digest();
    return {
      name,
      namespace_id: String((digest.readUInt32BE(0) % 0x7fffffff) + 1),
      simple: { limit, period: 60 },
    };
  };
  const ratelimits = [binding("REQUEST_LIMIT", prefix, budgets.requestsPerMinute)];
  const { relay, addressRequestsPerMinute } = budgets;
  if (relay)
    ratelimits.push(binding("RELAY_REQUEST_LIMIT", `${prefix}:relay`, relay.requestsPerMinute));
  if (addressRequestsPerMinute !== undefined)
    ratelimits.push(
      binding("ADDRESS_REQUEST_LIMIT", `${prefix}:address`, addressRequestsPerMinute),
    );
  return {
    ratelimits,
    vars: { RELAY_ISSUER: relay?.issuer ?? "", RELAY_SUBJECT: relay?.subject ?? "" },
  };
}

// OpenTofu state in a Cloudflare R2 bucket through the S3-compatible backend, one object per
// (world, environment) pair, locked with a conditional-write lock object. R2 encrypts objects at rest; state
// carries no OpenTofu encryption. Credentials stay out of the file: the backend reads them from
// hostedTofuEnv.
export function stateBackend(scope, config, bucket) {
  assert(
    /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket ?? ""),
    "INFRA_STATE_BUCKET must name an R2 bucket",
  );
  return {
    terraform: {
      backend: {
        s3: {
          bucket,
          key: scopeKeys(scope).state,
          region: "auto",
          endpoints: {
            s3: `https://${config.safeIds.cloudflareAccountId}.r2.cloudflarestorage.com`,
          },
          use_path_style: true,
          use_lockfile: true,
          skip_credentials_validation: true,
          skip_metadata_api_check: true,
          skip_region_validation: true,
          skip_requesting_account_id: true,
          skip_s3_checksum: true,
        },
      },
    },
  };
}

// A new temporary copy of infra/ wired to the environment's R2 state. Saved plans hold sensitive
// values, so callers remove the whole directory when done. Returns it and its OpenTofu directory.
export async function stateWorkspace(scope, config, env) {
  for (const name of stateSecrets) assert(env[name]?.trim(), `missing ${name}`);
  const backend = stateBackend(scope, config, env.INFRA_STATE_BUCKET);
  const target = scope.environment;
  const temporary = await mkdtemp(path.join(os.tmpdir(), `clockgrove-${target}-`));
  await cp(path.join(root, "infra"), path.join(temporary, "infra"), {
    recursive: true,
    filter: (source) =>
      ![".terraform", "node_modules"].includes(path.basename(source)) &&
      !/\.tfstate|\.tfplan/u.test(source),
  });
  // A hosted environment's configuration comes from its world; OpenTofu reads it beside local and ci.
  if (!["local", "ci"].includes(target))
    await writeFile(
      path.join(temporary, `infra/environments/${target}.json`),
      JSON.stringify(config),
    );
  const work = path.join(temporary, "infra/opentofu");
  await writeFile(path.join(work, "backend.tf.json"), JSON.stringify(backend));
  return { temporary, work };
}

// A client for the environment's state bucket, with the same backend settings OpenTofu uses.
export function stateStoreFor(scope, config, env) {
  for (const name of stateSecrets) assert(env[name]?.trim(), `missing ${name}`);
  return stateStore(stateBackend(scope, config, env.INFRA_STATE_BUCKET).terraform.backend.s3, {
    accessKeyId: env.INFRA_STATE_ACCESS_KEY_ID,
    secretAccessKey: env.INFRA_STATE_SECRET_ACCESS_KEY,
  });
}

// The credentials OpenTofu reads: the Cloudflare provider reads CLOUDFLARE_API_TOKEN itself, the
// Neon provider reads NEON_TOKEN, which carries NEON_API_KEY, and the S3 backend reads the R2 state
// credentials under its AWS_* names. TF_ENCRYPTION is cleared: state is not OpenTofu-encrypted.
export const hostedTofuEnv = (env, ipc, work) => ({
  ...env,
  TMPDIR: ipc,
  TF_DATA_DIR: path.join(work, ".terraform"),
  TF_ENCRYPTION: "",
  NEON_TOKEN: env.NEON_API_KEY,
  AWS_ACCESS_KEY_ID: env.INFRA_STATE_ACCESS_KEY_ID,
  AWS_SECRET_ACCESS_KEY: env.INFRA_STATE_SECRET_ACCESS_KEY,
});

export function ownedInventory(state) {
  const resources = [];
  function walk(module) {
    for (const resource of module?.resources ?? []) {
      assert(resource.mode === "managed", "unexpected state resource mode");
      resources.push({ address: resource.address, id: resource.values.id });
    }
    for (const child of module?.child_modules ?? []) walk(child);
  }
  walk(state.values?.root_module);
  return resources.sort((a, b) => a.address.localeCompare(b.address));
}

// The plan arguments that keep a world's old zone rulesets, which its state still holds from before
// its limits moved into its Worker, in force through the provision and bindings stages: those
// plans exclude them. The configuration declares none, so the routing plan, which runs only after
// the Worker carrying the limits is published, deletes them.
export function retainedZoneRulesetArgs(inventory, stage) {
  if (stage === "routing") return [];
  const addresses = inventory
    .map(
      (resource) => /^(cloudflare_ruleset\.(?:rate_limit|waf))\[0\]$/u.exec(resource.address)?.[1],
    )
    .filter(Boolean);
  return [...new Set(addresses)].map((address) => `-exclude=${address}`);
}

export function deploymentRoleKeys(config) {
  return config.resources.database.roles.mcpSecrets
    ? [...restrictedRoleKeys, "mcpSecrets", "researchExecutor"]
    : restrictedRoleKeys;
}

export function resourceAddresses(config) {
  return new Set([
    ...Object.keys(config.resources.queues).flatMap((key) => [
      `cloudflare_queue.runtime["${key}"]`,
      `cloudflare_queue.runtime["${key}-dlq"]`,
    ]),
    ...Object.keys(config.resources.buckets).flatMap((key) => [
      `cloudflare_r2_bucket.artifacts["${key}"]`,
      `cloudflare_r2_bucket_lifecycle.retention["${key}"]`,
    ]),
    'neon_role.database["migrations"]',
    ...deploymentRoleKeys(config).map((key) => `random_password.database["${key}"]`),
    "neon_project.world[0]",
    "neon_database.world[0]",
    "neon_database.alternate[0]",
    "cloudflare_hyperdrive_config.alternate[0]",
    "cloudflare_hyperdrive_config.world[0]",
    "cloudflare_ai_gateway.models[0]",
    "cloudflare_turnstile_widget.public[0]",
    "cloudflare_zero_trust_access_service_token.operations[0]",
    "cloudflare_dns_record.runtime[0]",
    "cloudflare_workers_route.runtime[0]",
    "cloudflare_ruleset.rate_limit[0]",
    "cloudflare_ruleset.waf[0]",
    ...retiredPasswords,
    ...retiredResources,
  ]);
}

// Only these identifiers survive from the former service. Its state stays untouched
// until the replacement Worker is live. R2 refuses to delete a non-empty bucket.
export const retiredMediaService = [
  'random_bytes.media_desk["world"]',
  'random_bytes.media_desk["desk"]',
  "cloudflare_workers_route.media_desk[0]",
];
// Excluding a database password also excludes dependent Hyperdrive bindings.
// Forgetting the generated value does not change the login in PostgreSQL.
const retiredPasswords = ["guestAdmission", "worldAuthorization"].map(
  (key) => `random_password.database["${key}"]`,
);
const retiredResources = [
  ...retiredMediaService,
  'cloudflare_r2_bucket_lifecycle.retention["mediaDesk"]',
  'cloudflare_r2_bucket.artifacts["mediaDesk"]',
];

export function retainRetiredResources(inventory, stage) {
  if (stage === "routing") return [];
  return inventory
    .filter(({ address }) => retiredResources.includes(address))
    .map(({ address }) => `-exclude=${address}`);
}

// Whether restoring `backup` (a raw OpenTofu state file) would bring a Neon API role back to an
// environment whose restricted roles are created with SQL: the backup holds a `neon_role.database`
// instance and one of `others` (the current state and the other backups) holds that key's
// generated password, so the environment's roles are SQL-created. Plan review would refuse the
// deploy from such a state, and the role of that name is live, so the restore is refused too.
export function restoresRetiredRoles(others, backup) {
  const instances = (state, type) =>
    (JSON.parse(String(state)).resources ?? [])
      .filter((resource) => resource.type === type && resource.name === "database")
      .flatMap((resource) => resource.instances.map((instance) => instance.index_key));
  const migrated = new Set(others.flatMap((state) => instances(state, "random_password")));
  return instances(backup, "neon_role").some((key) => migrated.has(key));
}

// A zone's entry-point ruleset is the zone owner's too: a world's old one is deleted only while
// every rule it holds (the plan's prior state) is one the world's configuration wrote before its
// limits moved into its Worker, never with a rule the owner has added since. Those are the rules
// matching only the world's runtime host and, for a zone on Cloudflare's Free plan, which allowed
// only the Path field, the engine's own runtime API rate limit, recognised by its whole shape.
const freeZoneRateLimit = {
  action: "block",
  expression: 'http.request.uri.path wildcard "/v1/*"',
  characteristics: ["cf.colo.id", "ip.src"],
  period: 10,
  mitigationTimeout: 10,
};
function isFreeZoneRateLimit(rule) {
  const limit = rule?.ratelimit ?? {};
  return (
    rule?.action === freeZoneRateLimit.action &&
    rule?.expression === freeZoneRateLimit.expression &&
    JSON.stringify(limit.characteristics) === JSON.stringify(freeZoneRateLimit.characteristics) &&
    limit.period === freeZoneRateLimit.period &&
    limit.mitigation_timeout === freeZoneRateLimit.mitigationTimeout
  );
}
export function assertOwnZoneRules(change, config) {
  if (!change.address.startsWith("cloudflare_ruleset.")) return;
  const host = `http.host eq "${config.domains.runtime}"`;
  const rules = change.change.before?.rules ?? [];
  // The Free zone's rule was the ruleset's only rule; beside any other, it is refused.
  const freeZone =
    change.address === "cloudflare_ruleset.rate_limit[0]" &&
    rules.length === 1 &&
    isFreeZoneRateLimit(rules[0]);
  const own = {
    "cloudflare_ruleset.rate_limit[0]": (rule) => rule?.expression === host,
    "cloudflare_ruleset.waf[0]": (rule) => rule?.expression === `${host} and not ssl`,
  }[change.address];
  assert(
    own && (freeZone || rules.every(own)),
    `zone ruleset deletion refused: ${change.address} holds rules this world did not write`,
  );
}

export function verifyPlan(plan, config, stage, preservePublic) {
  const allowed = resourceAddresses(config);
  const changes = plan.resource_changes ?? [];
  assert(changes.length <= allowed.size, "infrastructure resource bound exceeded");
  for (const change of changes) {
    assert(allowed.has(change.address), "undeclared infrastructure resource");
    const ruleset = change.address.startsWith("cloudflare_ruleset.");
    // A world's old zone rulesets are only ever kept or, once its Worker carrying the limits is
    // published, deleted.
    const rulesetDeletion =
      ruleset && stage === "routing" && change.change.actions.join() === "delete";
    if (rulesetDeletion) assertOwnZoneRules(change, config);
    const password = retiredPasswords.includes(change.address);
    const retired = password || retiredResources.includes(change.address);
    const deletable =
      rulesetDeletion ||
      (retired &&
        stage === (password ? "provision" : "routing") &&
        change.change.actions.join() === "delete");
    if (retired && !change.change.actions.includes("delete"))
      assert(change.change.actions.join() === "no-op", "retired resource mutation refused");
    assert(
      deletable || !change.change.actions.includes("delete"),
      "destructive infrastructure plan refused",
    );
    assert(
      change.change.actions.every(
        (action) => ["no-op", "create", "read", "update"].includes(action) || deletable,
      ),
      "unreviewed infrastructure plan action refused",
    );
    if (ruleset) {
      assert(
        change.change.actions.every((action) => ["no-op", "delete"].includes(action)),
        "zone ruleset creation or change refused",
      );
    }
    if (
      preservePublic &&
      (change.address === 'random_password.database["runtime"]' ||
        change.address.startsWith("neon_role.database[") ||
        change.address.startsWith("neon_database.") ||
        change.address.startsWith("cloudflare_hyperdrive_config."))
    ) {
      const creation =
        change.address.endsWith(".alternate[0]") && change.change.actions.join() === "create";
      assert(
        creation || change.change.actions.join() === "no-op",
        "live database binding or credential mutation refused",
      );
    }
    if (stage === "provision" && change.address.startsWith("cloudflare_hyperdrive_config.")) {
      assert(
        change.change.actions.every((action) => action === "no-op"),
        "binding mutation before current database isolation checks refused",
      );
    }
    if (
      stage !== "routing" &&
      /^(?:cloudflare_dns_record|cloudflare_workers_route)\./u.test(change.address)
    ) {
      const kept = retired || preservePublic;
      assert(
        kept && change.change.actions.every((action) => action === "no-op"),
        "public activation before qualified Worker publication refused",
      );
    }
  }
}

// Why a provider refused, safe for release logs: the HTTP status and the provider's own error
// codes and messages. Nothing this process sent (headers, tokens, bodies) is echoed.
async function refusal(response) {
  let detail = "";
  try {
    const body = await response.json();
    const errors = Array.isArray(body?.errors) ? body.errors : body?.message ? [body] : [];
    detail = errors
      .slice(0, 3)
      .map((error) => `${error.code ?? "?"} ${String(error.message ?? "").slice(0, 160)}`)
      .join("; ");
  } catch {
    // A body that is not JSON adds nothing beyond the status.
  }
  return `HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
}

// The endpoint a refusal came from, without the account or zone ID or the query.
const endpoint = (suffix) => suffix.replace(/^(?:accounts|zones)\/[^/]+\//u, "").split("?")[0];

export async function cloudflareFact(token, suffix) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/${suffix}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    assert.fail(
      `authenticated Cloudflare activation facts unavailable (${endpoint(suffix)}, ${await refusal(response)})`,
    );
  const body = await response.json();
  assert(body.success, "authenticated Cloudflare activation facts refused");
  return body.result;
}

// Whether Wrangler will need the account's workers.dev subdomain to publish this Worker: Wrangler 4
// looks it up whenever a Worker that defines Workflows is published with workers.dev routing off,
// and in CI refuses ("Workflows require your account to have a workers.dev subdomain") rather than
// register one. A Workflow names another Worker's class only through `script_name`.
export function workersDevSubdomainRequired(wrangler) {
  return (
    wrangler.workers_dev !== true &&
    (wrangler.workflows ?? []).some(
      (workflow) => !workflow.script_name || workflow.script_name === wrangler.name,
    )
  );
}

// Refuses, before anything changes, an account without a workers.dev subdomain, which Wrangler
// would otherwise refuse only at Worker publication, after provisioning and migrations. The token's
// Workers Scripts permission reads it (GET accounts/<id>/workers/subdomain).
export async function assertWorkersDevSubdomain(config, token, request = fetch) {
  const account = config.safeIds.cloudflareAccountId;
  const response = await request(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/subdomain`,
    { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
  );
  let said;
  if (response.ok) {
    const body = await response.json().catch(() => null);
    if (body?.success && typeof body.result?.subdomain === "string" && body.result.subdomain)
      return body.result.subdomain;
    said = "HTTP 200 without a subdomain";
  } else said = await refusal(response);
  assert.fail(
    `Cloudflare account workers.dev subdomain unavailable (workers/subdomain, ${said}); Wrangler publishes a Worker that defines Workflows only on an account with one. Register it at https://dash.cloudflare.com/${account}/workers/onboarding, or grant the token Workers Scripts if the refusal is a permission`,
  );
}

// Owned resources whose names the provider does not keep unique: with state that does not record
// them, a create makes a second copy instead of failing. Every other owned resource fails to create
// on its existing name.
export function duplicableResources(config) {
  return [
    {
      address: "neon_project.world[0]",
      kind: "Neon project",
      name: config.resources.database.project,
    },
    {
      address: "cloudflare_turnstile_widget.public[0]",
      kind: "Turnstile widget",
      name: config.resources.turnstile,
    },
    {
      address: "cloudflare_zero_trust_access_service_token.operations[0]",
      kind: "Access service token",
      name: config.resources.serviceToken,
    },
  ];
}

// Every page of one Cloudflare list endpoint.
async function cloudflareList(token, suffix) {
  const items = [];
  for (let page = 1; ; page++) {
    const separator = suffix.includes("?") ? "&" : "?";
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/${suffix}${separator}page=${page}&per_page=50`,
      { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
    );
    if (!response.ok)
      assert.fail(
        `authenticated Cloudflare resource listing unavailable (${endpoint(suffix)}, ${await refusal(response)})`,
      );
    const body = await response.json();
    assert(body.success && Array.isArray(body.result), "authenticated Cloudflare listing refused");
    items.push(...body.result);
    const total = body.result_info?.total_count ?? items.length;
    if (body.result.length === 0 || items.length >= total) return items;
  }
}

// IDs of the provider's existing resources of one duplicable kind with exactly this name.
export async function existingByName(resource, config, env) {
  const account = `accounts/${config.safeIds.cloudflareAccountId}`;
  const name = encodeURIComponent(resource.name);
  if (resource.kind === "Neon project") {
    const response = await fetch(
      `https://console.neon.tech/api/v2/projects?search=${name}&limit=400`,
      {
        headers: { authorization: `Bearer ${env.NEON_API_KEY}`, accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok)
      assert.fail(`authenticated Neon project listing unavailable (${await refusal(response)})`);
    const { projects } = await response.json();
    assert(Array.isArray(projects) && projects.length < 400, "Neon project listing incomplete");
    return projects.filter((project) => project.name === resource.name).map(({ id }) => id);
  }
  const listed =
    resource.kind === "Turnstile widget"
      ? await cloudflareList(
          env.CLOUDFLARE_API_TOKEN,
          `${account}/challenges/widgets?filter=name:${name}`,
        )
      : await cloudflareList(
          env.CLOUDFLARE_API_TOKEN,
          `${account}/access/service_tokens?name=${name}`,
        );
  return listed
    .filter((item) => item.name === resource.name)
    .map((item) => item.id ?? item.sitekey);
}

// Duplicable resources the state does not record but the provider already holds by name.
export function unrecordedDuplicates(inventory, found) {
  const recorded = new Set(inventory.map((resource) => resource.address));
  return found.filter(({ address, ids }) => !recorded.has(address) && ids.length > 0);
}

// Runs before any plan that may create: refuses when state lost track of a resource that a create
// would silently duplicate, whether the state object is missing, empty or older than the resources.
export async function assertNoUnrecordedDuplicates(config, env, inventory, target) {
  const recorded = new Set(inventory.map((resource) => resource.address));
  const found = [];
  for (const resource of duplicableResources(config))
    if (!recorded.has(resource.address))
      found.push({ ...resource, ids: await existingByName(resource, config, env) });
  const [first, ...rest] = unrecordedDuplicates(inventory, found);
  assert(
    !first,
    first &&
      `state does not record ${[first, ...rest].map(({ kind, name, ids }) => `the existing ${kind} ${name} (${ids.join(", ")})`).join(", ")}; a deploy would create a second copy. Restore the latest state backup (\`pnpm infra:state backups ${target} --world <dir>\`, then \`pnpm infra:state restore ${target} <key> --replace --world <dir>\`) or import the resources before deploying`,
  );
}

// Public routing in state is preserved only when Cloudflare's current route and DNS record are the
// ones state names, with this environment's identity. State holding only one of them is refused.
export async function verifyPriorActivation(config, token, inventory) {
  const route = inventory.find(
    (resource) => resource.address === "cloudflare_workers_route.runtime[0]",
  );
  const dns = inventory.find((resource) => resource.address === "cloudflare_dns_record.runtime[0]");
  if (!route && !dns) return false;
  assert(route && dns, "partial public routing in state refused");
  const prefix = `zones/${config.safeIds.cloudflareZoneId}`;
  const actualRoute = await cloudflareFact(token, `${prefix}/workers/routes/${route.id}`);
  const actualDns = await cloudflareFact(token, `${prefix}/dns_records/${dns.id}`);
  assert(
    actualRoute.script === config.resources.worker &&
      actualRoute.pattern === `${config.domains.runtime}/*`,
    "authenticated Worker routing identity mismatch",
  );
  assert(
    actualDns.name === config.domains.runtime &&
      actualDns.type === "CNAME" &&
      actualDns.content === config.domains.dnsTarget &&
      actualDns.proxied === true,
    "authenticated DNS identity mismatch",
  );
  return true;
}

// State owns both databases, but only the deployed version says which one is serving.
// Read the actual binding again on every deploy, including after a manual rollback.
export async function servingWorker(config, token, inventory) {
  const script = `accounts/${config.safeIds.cloudflareAccountId}/workers/scripts/${config.resources.worker}`;
  const { deployments } = await cloudflareFact(token, `${script}/deployments`);
  const versions = deployments[0]?.versions;
  assert(
    versions?.length === 1 && versions[0].percentage === 100,
    "expected one serving Worker version",
  );
  const version = versions[0].version_id;
  assert(/^[a-f0-9-]{36}$/iu.test(version), "invalid Worker version");
  const { resources } = await cloudflareFact(token, `${script}/versions/${version}`);
  const binding = resources.bindings.find(({ name }) => name === "HYPERDRIVE");
  assert(binding?.type === "hyperdrive" && binding.id, "serving Worker lacks Hyperdrive");
  const slot = ["world", "alternate"].find((key) =>
    inventory.some(
      ({ address, id }) =>
        address === `cloudflare_hyperdrive_config.${key}[0]` && id === binding.id,
    ),
  );
  assert(slot, "serving Worker database is not in owned state");
  return { version, slot };
}

export function slotConfig(config, scope, slot) {
  if (slot === "world") return config;
  assert.equal(slot, "alternate");
  const { resources } = config;
  const name = `${resourcePrefix(scope.world, scope.environment)}swap`;
  assert(
    name !== resources.database.database && name !== resources.hyperdrive,
    "alternate database name collision",
  );
  return {
    ...config,
    resources: {
      ...resources,
      hyperdrive: name,
      database: { ...resources.database, database: name },
    },
  };
}

export const hasAlternate = (inventory) =>
  inventory.some(({ address }) => address === "neon_database.alternate[0]");

// The generated passwords of the roles the migration role creates with SQL, keyed by role key.
export function restrictedRolePasswords(credentials, config) {
  return Object.fromEntries(
    deploymentRoleKeys(config).map((key) => {
      const role = credentials?.roles?.[key];
      assert(
        role?.name === config.resources.database.roles[key] && role.password,
        `missing generated ${key} role credential`,
      );
      return [key, role.password];
    }),
  );
}

// Neon applies a role change to the compute after its API request returns, and the provider waits
// only before each request. The role SQL runs once the project has no operation in progress, so it
// never meets an API role change that is still being applied. The wait is bounded (`maxSeconds`
// in all, polling every `interval`); one 5xx answer is retried. An operation created since `since`
// (the deploy's start) that ended failed, in error or cancelled stops the deploy, named.
const operationNames = (operations) =>
  operations
    .map(({ action, status }) => `${String(action).replace(/[^a-z_]/gu, "")} (${status})`)
    .join(", ");
export async function awaitNeonOperations(projectId, token, options = {}) {
  const {
    since = 0,
    maxSeconds = 180,
    interval = 5,
    sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
    request = fetch,
    now = Date.now,
  } = options;
  const deadline = now() + maxSeconds * 1000;
  let serverErrors = 0;
  for (;;) {
    const response = await request(
      `https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}/operations?limit=50`,
      {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      },
    );
    let pending = [];
    if (response.status >= 500 && ++serverErrors === 1) {
      pending = [{ action: "listing", status: `HTTP ${response.status}` }];
    } else {
      if (!response.ok)
        assert.fail(
          `authenticated Neon operation listing unavailable (${await refusal(response)})`,
        );
      const { operations } = await response.json();
      assert(Array.isArray(operations), "Neon operation listing refused");
      const ended = operations.filter(
        ({ status, created_at }) =>
          ["failed", "error", "cancelled"].includes(status) && Date.parse(created_at) >= since,
      );
      assert(
        ended.length === 0,
        `Neon operations of this deploy did not succeed: ${operationNames(ended)}`,
      );
      pending = operations.filter(({ status }) =>
        ["scheduling", "running", "cancelling"].includes(status),
      );
      if (pending.length === 0) return;
    }
    assert(
      now() + interval * 1000 <= deadline,
      `Neon project operations still in progress after ${maxSeconds} s: ${operationNames(pending)}`,
    );
    await sleep(interval);
  }
}

export function priorDatabaseCredentials(state) {
  const output = state.values?.outputs?.database_credentials?.value;
  if (output != null) return output;

  // An interrupted provision can persist Neon resources before the root output.
  const values = (address) =>
    state.values?.root_module?.resources?.find((resource) => resource.address === address)?.values;
  const database = values("neon_database.world[0]");
  if (!database) return undefined;
  const project = values("neon_project.world[0]");
  const migrations = values('neon_role.database["migrations"]');
  assert(
    project?.id &&
      project.branch?.id &&
      database.project_id === project.id &&
      database.branch_id === project.branch.id &&
      migrations?.project_id === project.id &&
      migrations.branch_id === project.branch.id &&
      database.owner_name === migrations.name,
    "owned database identity missing",
  );
  return {
    project_id: project.id,
    branch_id: project.branch.id,
    host: project.branch.endpoint?.host,
    database: database.name,
    roles: { migrations: { name: migrations.name, password: migrations.password } },
  };
}

export function roleConnections(credentials, config, { migrationsOnly = false } = {}) {
  assert(
    credentials?.project_id &&
      credentials.branch_id &&
      credentials.host &&
      credentials.database === config.resources.database.database,
    "owned database identity missing",
  );
  const connections = {};
  for (const [key, canonical] of [
    ["runtime", "DATABASE_URL"],
    ["migrations", "MIGRATION_DATABASE_URL"],
    ["management", "MANAGEMENT_DATABASE_URL"],
    ...(config.resources.database.roles.mcpSecrets
      ? [
          ["mcpSecrets", "MCP_SECRETS_DATABASE_URL"],
          ["researchExecutor", "RESEARCH_EXECUTOR_DATABASE_URL"],
        ]
      : []),
  ]) {
    if (migrationsOnly && key !== "migrations") continue;
    const role = credentials.roles?.[key];
    assert(
      role?.name === config.resources.database.roles[key] && role.password,
      `missing generated ${canonical} role credential`,
    );
    const url = new URL(`postgresql://${credentials.host}:5432`);
    url.username = role.name;
    url.password = role.password;
    url.pathname = `/${credentials.database}`;
    url.searchParams.set("sslmode", "verify-full");
    connections[canonical] = url.toString();
  }
  return connections;
}
