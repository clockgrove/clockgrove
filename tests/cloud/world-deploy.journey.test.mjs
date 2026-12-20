// `pnpm world:deploy --plan` through the real CLI: a world repository outside this checkout, and
// Clockgrove's own worlds/fixture, resolve their pin, read their environment, build the candidate
// worker and plan the no-account provision, reporting where each would be served with nothing
// applied. Planned beside worlds/fixture's staging in the same Cloudflare zone, a second world owns
// only its own host there, and its Worker counts its own request budget. A pin to another
// Clockgrove commit is refused before any build.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { sharedZoneRefusal } from "../../apps/runtime/src/shared-zone.ts";
import { durableObjectLocationHint } from "../../infra/check-configuration.mjs";
import {
  checkSeedGenesis,
  checkValidateAndBuild,
} from "../../packages/simulator/test/conformance/checks.ts";
import { loadPack } from "../../packages/simulator/test/conformance/pack-source.ts";
import { root } from "../../scripts/ci/evidence.mjs";

const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const temporaries = [];
afterAll(() => Promise.all(temporaries.map((dir) => rm(dir, { recursive: true, force: true }))));

// The (world, environment) pair prefixes every name: world `scratch.harbour`, environment `production`.
const naming = (environment) => (suffix) => `clockgrove-scratch-harbour--${environment}--${suffix}`;
const name = naming("production");
// One environment of the scratch world, every name under its own pair's prefix.
const scratchEnvironment = (environment, overrides) => {
  const name = naming(environment);
  const queue = (base) => ({ name: name(base), deadLetter: name(`${base}-dlq`) });
  return {
    ...production,
    ...overrides,
    environment,
    resources: {
      ...production.resources,
      worker: name("runtime"),
      queues: {
        worldReactions: queue("reactions"),
        cognitiveIndexing: queue("indexing"),
        externalEffects: queue("effects"),
      },
      buckets: { artifacts: name("artifacts"), assets: name("assets"), backups: name("backups") },
      hyperdrive: name("postgres"),
      analytics: name("metrics"),
      aiGateway: `clockgrove-scratch-harbour_${environment}_models`,
      serviceToken: name("operations"),
      turnstile: name("public"),
      database: {
        ...production.resources.database,
        project: name("postgres"),
        branch: name("main"),
        database: name("world"),
      },
    },
    authentication: { ...production.authentication, providerEnvironment: environment },
  };
};
const queue = (base) => ({ name: name(base), deadLetter: name(`${base}-dlq`) });
const production = {
  environment: "production",
  resources: {
    worker: name("runtime"),
    queues: {
      worldReactions: queue("reactions"),
      cognitiveIndexing: queue("indexing"),
      externalEffects: queue("effects"),
    },
    buckets: { artifacts: name("artifacts"), assets: name("assets"), backups: name("backups") },
    hyperdrive: name("postgres"),
    analytics: name("metrics"),
    // The AI Gateway id holds no `--` (scripts/world/repository.mjs, gatewayPrefix).
    aiGateway: "clockgrove-scratch-harbour_production_models",
    serviceToken: name("operations"),
    turnstile: name("public"),
    database: {
      project: name("postgres"),
      branch: name("main"),
      database: name("world"),
      roles: {
        migrations: "clockgrove_migrator",
        runtime: "clockgrove_runtime",
        support: "clockgrove_support",
        backup: "clockgrove_backup",
        management: "clockgrove_management_reader",
        worldAuthorization: "clockgrove_world_reader",
      },
      region: "aws-us-west-2",
    },
  },
  authentication: {
    providerEnvironment: "production",
    trustedIssuers: [
      { kind: "oidc", issuer: "https://login.example.net", audience: "harbour-players" },
    ],
    clientOrigins: ["https://harbour.example.net"],
    safetyRules: [],
  },
  domains: { runtime: "harbour.example.net", dnsTarget: "example.net" },
  cloudflareZonePlan: "free",
  safeIds: {
    cloudflareAccountId: "3c1d9a7e5b2f4d6c8e0a1b3d5f7c9e2a",
    cloudflareZoneId: "8f2e4a6c0b1d3f5e7a9c2b4d6e8f0a1c",
  },
  retention: { queueSeconds: 86400, databaseSeconds: 21600, artifactDays: 30 },
  budgets: { modelMonthlyUsd: 50, requestsPerMinute: 60, databaseMinCu: 0.25, databaseMaxCu: 1 },
  compatibilityDate: "2026-10-01",
  modelAliases: { default: "interactive-standard", background: "background-standard" },
};
const secrets = {
  environment: "production",
  secrets: [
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
  ].map(([secret, consumer]) => ({ name: secret, consumer })),
};

// A world pack written by hand for this test, nothing from this checkout's worlds/: one clock
// policy, one named random stream and no actors. The SDK validates and builds it, and its seed
// projection is the recorded one (the first test).
const clockPolicy =
  '{"decisionIntervalMs":{"$bigint":"60000"},"epoch":{"$bigint":"0"},"simulationMillisecondsPerWallMillisecond":1,"type":"clockgrove.clock-policy","wallEpoch":"2026-06-01T00:00:00.000Z"}';
const quaySpace =
  '{"anchorGraph":null,"frame":{"axes":{"axes":[{"name":"x","positiveDirection":"east"},{"name":"y","positiveDirection":"north"}]},"dimensions":2,"frameId":"frame-quay","gravity":{"kind":"constant-vector","vector":[{"$bigint":"0"},{"$bigint":"0"}]},"origin":[{"$bigint":"0"},{"$bigint":"0"}],"unit":{"fractionalDigits":3,"name":"meter"},"version":1},"id":"harbour.quay","regions":[{"frameId":"frame-quay","frameVersion":1,"regionId":"quay","shape":{"kind":"rectangle","max":[{"$bigint":"3000"},{"$bigint":"500"}],"min":[{"$bigint":"0"},{"$bigint":"0"}]},"version":1}],"version":1}';
const scratchManifest = {
  schemaVersion: 2,
  id: "scratch.harbour",
  version: "0.4.0",
  engineCompatibility: ">=1.0.0 <2.0.0",
  dependencies: [],
  components: [],
  archetypes: [],
  traits: [],
  // One space: the deploy provisions the world at its first space and refuses a pack with none.
  spaces: [
    {
      id: "harbour.quay",
      path: "spaces/quay.json",
      sha256: createHash("sha256").update(quaySpace).digest("hex"),
      version: 1,
    },
  ],
  actors: [],
  rules: [],
  capabilities: [],
  policies: [
    {
      id: "harbour.clock",
      path: "policies/clock.json",
      sha256: createHash("sha256").update(clockPolicy).digest("hex"),
      version: 1,
    },
  ],
  cognitiveSeeds: [],
  assets: [],
  randomStreams: [
    {
      algorithm: "pure-rand@8.4.2/xoroshiro128plus",
      algorithmVersion: 1,
      draws: 0,
      name: "tide",
      seed: "harbour-tide",
      state: [-1, 5, -6, 7],
    },
  ],
  seedCommands: [],
  migrations: [],
  expectedSeedProjectionHash: "bb59816c9659e727ae4daccca375e7db63338cf08d988d0db0c67fd50abfd15d",
};

// The world's Wrangler file, written for this world alone (nothing from the checkout's worlds/):
// the runtime's bindings under this pair's names and production's variables, naming no `main`
// (the deploy sets Clockgrove's entry).
const workflowNames = {
  WORLD_PROVISIONING_WORKFLOW: ["provisioning", "WorldProvisioningWorkflow"],
  WORLD_READINESS_WORKFLOW: ["readiness", "WorldReadinessWorkflow"],
  WORLD_CATCH_UP_WORKFLOW: ["catch-up", "WorldCatchUpWorkflow"],
  WORLD_PACK_UPGRADE_WORKFLOW: ["pack-upgrade", "WorldPackUpgradeWorkflow"],
  INGESTION_WORKFLOW: ["ingestion", "IngestionWorkflow"],
  CONSOLIDATION_WORKFLOW: ["consolidation", "ConsolidationWorkflow"],
  AUTHORING_WORKFLOW: ["authoring", "AuthoringWorkflow"],
  AGENT_JOB_WORKFLOW: ["agent-job", "AgentJobWorkflow"],
  TRANSFER_RECOVERY_WORKFLOW: ["transfers", "TransferRecoveryWorkflow"],
};
const queueBindings = {
  WORLD_REACTIONS: "reactions",
  COGNITIVE_INDEXING: "indexing",
  EXTERNAL_EFFECTS: "effects",
};
function scratchWrangler(config = production) {
  const name = naming(config.environment);
  const { authentication } = config;
  const objects = { WORLD_DO: "WorldDO", SPACE_DO: "SpaceDO", ACTOR_AGENT_DO: "ActorAgentDO" };
  return {
    name: name("runtime"),
    compatibility_date: config.compatibilityDate,
    compatibility_flags: ["nodejs_compat"],
    placement: { region: config.resources.database.region.replace("-", ":") },
    workers_dev: false,
    preview_urls: false,
    durable_objects: {
      bindings: Object.entries(objects).map(([binding, class_name]) => ({
        name: binding,
        class_name,
      })),
    },
    migrations: [{ tag: "v1", new_sqlite_classes: Object.values(objects) }],
    workflows: Object.entries(workflowNames).map(([binding, [suffix, class_name]]) => ({
      binding,
      name: name(suffix),
      class_name,
    })),
    queues: {
      producers: Object.entries(queueBindings).flatMap(([binding, base]) => [
        { binding: `${binding}_QUEUE`, queue: name(base) },
        { binding: `${binding}_DLQ`, queue: name(`${base}-dlq`) },
      ]),
      consumers: Object.values(queueBindings).map((base) => ({
        queue: name(base),
        dead_letter_queue: name(`${base}-dlq`),
        max_retries: 30,
        max_batch_timeout: 0,
      })),
    },
    vars: {
      ...Object.fromEntries(
        Object.entries(queueBindings).map(([binding, base]) => [
          `${binding}_QUEUE_NAME`,
          name(base),
        ]),
      ),
      RUNTIME_ORIGIN: `https://${config.domains.runtime}`,
      PROVIDER_ENVIRONMENT: authentication.providerEnvironment,
      TRUSTED_ISSUERS: JSON.stringify(authentication.trustedIssuers),
      CLIENT_ORIGINS: JSON.stringify(authentication.clientOrigins),
      SAFETY_RULES: JSON.stringify(authentication.safetyRules),
      DURABLE_OBJECT_LOCATION_HINT: durableObjectLocationHint(config.resources.database.region),
    },
    analytics_engine_datasets: [{ binding: "METRICS", dataset: name("metrics") }],
    r2_buckets: [
      { binding: "ARTIFACTS_BUCKET", bucket_name: name("artifacts") },
      { binding: "ASSETS_BUCKET", bucket_name: name("assets") },
    ],
    observability: { enabled: true, head_sampling_rate: 1 },
    triggers: { crons: ["*/5 * * * *", "2,7,12,17,22,27,32,37,42,47,52,57 * * * *"] },
  };
}

// `environments` maps each environment name to its manifest; production's by default.
async function scratchWorld(pin, manifest = scratchManifest, environments = { production }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clockgrove-scratch-world-"));
  temporaries.push(dir);
  await mkdir(path.join(dir, "deploy/environments"), { recursive: true });
  await mkdir(path.join(dir, "deploy/wrangler"), { recursive: true });
  const write = (file, value) => writeFile(path.join(dir, file), `${JSON.stringify(value)}\n`);
  await mkdir(path.join(dir, "resources/policies"), { recursive: true });
  await writeFile(path.join(dir, "resources/policies/clock.json"), clockPolicy);
  await mkdir(path.join(dir, "resources/spaces"), { recursive: true });
  await writeFile(path.join(dir, "resources/spaces/quay.json"), quaySpace);
  await write("manifest.json", manifest);
  await writeFile(path.join(dir, "CLOCKGROVE_COMMIT"), `${pin}\n`);
  for (const [environment, config] of Object.entries(environments)) {
    await write(`deploy/environments/${environment}.json`, config);
    await write(`deploy/environments/${environment}.secrets.json`, { ...secrets, environment });
    await write(`deploy/wrangler/${environment}.json`, scratchWrangler(config));
  }
  return dir;
}

const worldDeploy = (...args) =>
  spawnSync(process.execPath, ["scripts/world-deploy.mjs", ...args, "--plan"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

const fixtureStagingZone = {
  id: "e18af0fcffa47500d76130f5a36d9cd3",
  shared: true,
  host: "staging.clockgrove.dev",
  dnsRecord: {
    name: "staging.clockgrove.dev",
    type: "CNAME",
    content: "runtime.clockgrove.dev",
    proxied: true,
  },
  workersRoute: {
    pattern: "staging.clockgrove.dev/*",
    script: "clockgrove-clockgrove-test-world--staging--runtime",
  },
  rulesets: [],
  requestBudget: {
    enforcedBy: "worker",
    host: "staging.clockgrove.dev",
    binding: {
      name: "REQUEST_BUDGET",
      namespace_id: "39595036",
      simple: { limit: 60, period: 60 },
    },
  },
};
const harbourStagingZone = {
  id: "e18af0fcffa47500d76130f5a36d9cd3",
  shared: true,
  host: "harbour.clockgrove.dev",
  dnsRecord: {
    name: "harbour.clockgrove.dev",
    type: "CNAME",
    content: "runtime.clockgrove.dev",
    proxied: true,
  },
  workersRoute: {
    pattern: "harbour.clockgrove.dev/*",
    script: "clockgrove-scratch-harbour--staging--runtime",
  },
  rulesets: [],
  requestBudget: {
    enforcedBy: "worker",
    host: "harbour.clockgrove.dev",
    binding: { name: "REQUEST_BUDGET", namespace_id: "578714", simple: { limit: 120, period: 60 } },
  },
};

// The scratch world's staging in worlds/fixture's staging account and zone, on its own host.
const harbourStaging = scratchEnvironment("staging", {
  domains: { runtime: "harbour.clockgrove.dev", dnsTarget: "runtime.clockgrove.dev" },
  cloudflareZonePlan: "free",
  sharedZone: true,
  safeIds: {
    cloudflareAccountId: "615b168aa61f6905a475eba2eac9413d",
    cloudflareZoneId: "e18af0fcffa47500d76130f5a36d9cd3",
  },
  budgets: { ...production.budgets, requestsPerMinute: 120 },
});

// A Workers Rate Limiting binding in memory, as each world's reported binding configures it: one
// count per key in its own namespace, admitted up to `simple.limit` (the test runs within a period).
function fakeBudget(binding, namespaces) {
  const counts = namespaces.get(binding.namespace_id) ?? new Map();
  namespaces.set(binding.namespace_id, counts);
  return {
    async limit({ key }) {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { success: count <= binding.simple.limit };
    },
  };
}

function expectPlanned(result, expected) {
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ ...expected, clockgroveCommit: head, applied: false });
  expect(report.buildDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(report.plan.resources).toBe(0);
  expect(report.plan.pending).toEqual([]);
}

it("starts from a scratch world pack the SDK validates, builds and seeds as recorded", async () => {
  const pack = await loadPack(await scratchWorld(head));
  await checkSeedGenesis(pack, await checkValidateAndBuild(pack));
}, 120_000);

it("plans a world repository outside the checkout through the deploy path", async () => {
  const result = worldDeploy("--world", await scratchWorld(head), "--environment", "production");
  expectPlanned(result, {
    world: { id: "scratch.harbour", packVersion: "0.4.0" },
    environment: "production",
    servedAt: "https://harbour.example.net",
  });
  // Declaring no shared zone, it owns the zone's rulesets as before.
  expect(JSON.parse(result.stdout).zone).toEqual({
    id: "8f2e4a6c0b1d3f5e7a9c2b4d6e8f0a1c",
    shared: false,
    host: "harbour.example.net",
    dnsRecord: {
      name: "harbour.example.net",
      type: "CNAME",
      content: "example.net",
      proxied: true,
    },
    workersRoute: {
      pattern: "harbour.example.net/*",
      script: "clockgrove-scratch-harbour--production--runtime",
    },
    rulesets: [
      "clockgrove-scratch-harbour--production--rate-limit",
      "clockgrove-scratch-harbour--production--waf",
    ],
    requestBudget: {
      enforcedBy: "zone ruleset",
      rule: {
        expression: 'http.request.uri.path wildcard "/v1/*"',
        period: 10,
        requests: 10,
        mitigation_timeout: 10,
      },
    },
  });
}, 600_000);

it("plans worlds/fixture's staging through the same path", async () => {
  const { id, version } = JSON.parse(
    await readFile(path.join(root, "worlds/fixture/manifest.json"), "utf8"),
  );
  expect(id).toBe("clockgrove.test-world");
  const result = worldDeploy("--world", "worlds/fixture", "--environment", "staging");
  expectPlanned(result, {
    world: { id, packVersion: version },
    environment: "staging",
    servedAt: "https://staging.clockgrove.dev",
  });
  expect(JSON.parse(result.stdout).zone).toEqual(fixtureStagingZone);
}, 600_000);

it("plans a second world beside worlds/fixture's staging in one shared zone, each owning only its host", async () => {
  const harbour = await scratchWorld(head, scratchManifest, { staging: harbourStaging });
  const result = worldDeploy("--world", harbour, "--environment", "staging");
  expectPlanned(result, {
    world: { id: "scratch.harbour", packVersion: "0.4.0" },
    environment: "staging",
    servedAt: "https://harbour.clockgrove.dev",
  });
  // Beside the fixture's zone report (the test above): the same zone, and nothing of the other's.
  expect(JSON.parse(result.stdout).zone).toEqual(harbourStagingZone);
  expect(harbourStagingZone.id).toBe(fixtureStagingZone.id);
}, 600_000);

it("counts each world's request budget on its own host in the shared zone, HTTPS only", async () => {
  const namespaces = new Map();
  const budgets = [fixtureStagingZone, harbourStagingZone].map(({ requestBudget }) =>
    fakeBudget(requestBudget.binding, namespaces),
  );
  const [fixture, harbour] = budgets;
  const request = (host, scheme = "https") =>
    new Request(`${scheme}://${host}/v1/worlds`, {
      headers: { "cf-connecting-ip": "203.0.113.7" },
    });
  for (let count = 0; count < 120; count++)
    expect(await sharedZoneRefusal(request("harbour.clockgrove.dev"), harbour)).toBeUndefined();
  const exhausted = await sharedZoneRefusal(request("harbour.clockgrove.dev"), harbour);
  expect(exhausted?.status).toBe(429);
  expect(await exhausted?.json()).toEqual({ error: "request_budget_exceeded" });
  expect(await sharedZoneRefusal(request("staging.clockgrove.dev"), fixture)).toBeUndefined();
  for (const [host, budget] of [
    ["staging.clockgrove.dev", fixture],
    ["harbour.clockgrove.dev", harbour],
  ]) {
    const plain = await sharedZoneRefusal(request(host, "http"), budget);
    expect(plain?.status).toBe(403);
    expect(await plain?.json()).toEqual({ error: "https_required" });
  }
});

it("refuses a pack the deploy cannot provision before building or reaching an account", async () => {
  const spaceless = await scratchWorld(head, { ...scratchManifest, spaces: [] });
  const result = worldDeploy("--world", spaceless, "--environment", "production");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("world pack cannot be provisioned;");
  expect(result.stderr).not.toContain("candidate build");
}, 120_000);

it("refuses a world pinned to another Clockgrove commit before building", async () => {
  const pin = "0".repeat(40);
  const result = worldDeploy("--world", await scratchWorld(pin), "--environment", "production");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr.trim()).toBe(
    `world:deploy: scratch.harbour pins Clockgrove ${pin} but the checkout is ${head}; check Clockgrove out at the pinned commit`,
  );
}, 60_000);
