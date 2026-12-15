// `pnpm world:deploy --plan` through the real CLI: a world repository outside this checkout, and
// Clockgrove's own worlds/fixture, resolve their pin, read their environment, build the candidate
// worker and plan the no-account provision, reporting where each would be served with nothing
// applied. A pin to another Clockgrove commit is refused before any build.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { durableObjectLocationHint } from "../../infra/check-configuration.mjs";
import {
  checkSeedGenesis,
  checkValidateAndBuild,
} from "../../packages/simulator/test/conformance/checks.ts";
import { loadPack } from "../../packages/simulator/test/conformance/pack-source.ts";
import { root } from "../../scripts/ci/evidence.mjs";

const TRACE = Buffer.from(
  "aW1wb3J0IGNwIGZyb20gIm5vZGU6Y2hpbGRfcHJvY2VzcyI7CmltcG9ydCB7IHN5bmNCdWlsdGluRVNNRXhwb3J0cyB9IGZyb20gIm5vZGU6bW9kdWxlIjsKaW1wb3J0IHd0IGZyb20gIm5vZGU6d29ya2VyX3RocmVhZHMiOwpjb25zdCB0MCA9IHBlcmZvcm1hbmNlLm5vdygpOwpjb25zdCBsb2cgPSAobSkgPT4gcHJvY2Vzcy5zdGRlcnIud3JpdGUoYFt0cmFjZSAke01hdGgucm91bmQocGVyZm9ybWFuY2Uubm93KCkgLSB0MCl9bXNdICR7bX1cbmApOwpjb25zdCBvcmlnID0gY3Auc3Bhd247CmNwLnNwYXduID0gZnVuY3Rpb24gKGNtZCwgYXJncywgLi4ucmVzdCkgewogIGNvbnN0IGxhYmVsID0gYCR7U3RyaW5nKGNtZCkuc3BsaXQoIi8iKS5wb3AoKX0gJHsoYXJncyA/PyBbXSkuc2xpY2UoMCwgMikuam9pbigiICIpfWA7CiAgY29uc3QgcyA9IHBlcmZvcm1hbmNlLm5vdygpOwogIGxvZyhgc3RhcnQgJHtsYWJlbH1gKTsKICBjb25zdCBjaGlsZCA9IG9yaWcuY2FsbCh0aGlzLCBjbWQsIGFyZ3MsIC4uLnJlc3QpOwogIGNoaWxkLm9uY2UoImV4aXQiLCAoYykgPT4gbG9nKGBlbmQgJHtsYWJlbH0gKCR7TWF0aC5yb3VuZChwZXJmb3JtYW5jZS5ub3coKSAtIHMpfW1zLCAke2N9KWApKTsKICByZXR1cm4gY2hpbGQ7Cn07CmNvbnN0IE9XID0gd3QuV29ya2VyOwp3dC5Xb3JrZXIgPSBjbGFzcyBleHRlbmRzIE9XIHsgY29uc3RydWN0b3IoLi4uYSkgeyBzdXBlciguLi5hKTsgY29uc3QgcyA9IHBlcmZvcm1hbmNlLm5vdygpOyBsb2coIndvcmtlciBzdGFydCIpOyB0aGlzLm9uY2UoImV4aXQiLCAoKSA9PiBsb2coYHdvcmtlciBleGl0ICR7TWF0aC5yb3VuZChwZXJmb3JtYW5jZS5ub3coKSAtIHMpfW1zYCkpOyB0aGlzLm9uY2UoIm1lc3NhZ2UiLCAoKSA9PiBsb2coYHdvcmtlciBtZXNzYWdlICR7TWF0aC5yb3VuZChwZXJmb3JtYW5jZS5ub3coKSAtIHMpfW1zYCkpOyB9IH07CnN5bmNCdWlsdGluRVNNRXhwb3J0cygpOwpwcm9jZXNzLm9uKCJleGl0IiwgKCkgPT4gbG9nKCJwcm9jZXNzIGV4aXQiKSk7CmxvZygibG9hZGVkIik7Cg==",
  "base64",
);
const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const temporaries = [];
afterAll(() => Promise.all(temporaries.map((dir) => rm(dir, { recursive: true, force: true }))));

// The (world, environment) pair prefixes every name: world `scratch.harbour`, environment `production`.
const prefix = "clockgrove-scratch-harbour--production--";
const name = (suffix) => `${prefix}${suffix}`;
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
function scratchWrangler() {
  const { authentication } = production;
  const objects = { WORLD_DO: "WorldDO", SPACE_DO: "SpaceDO", ACTOR_AGENT_DO: "ActorAgentDO" };
  return {
    name: name("runtime"),
    compatibility_date: production.compatibilityDate,
    compatibility_flags: ["nodejs_compat"],
    placement: { region: production.resources.database.region.replace("-", ":") },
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
      RUNTIME_ORIGIN: `https://${production.domains.runtime}`,
      PROVIDER_ENVIRONMENT: authentication.providerEnvironment,
      TRUSTED_ISSUERS: JSON.stringify(authentication.trustedIssuers),
      CLIENT_ORIGINS: JSON.stringify(authentication.clientOrigins),
      SAFETY_RULES: JSON.stringify(authentication.safetyRules),
      DURABLE_OBJECT_LOCATION_HINT: durableObjectLocationHint(production.resources.database.region),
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

async function scratchWorld(pin, manifest = scratchManifest) {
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
  await write("deploy/environments/production.json", production);
  await write("deploy/environments/production.secrets.json", secrets);
  await write("deploy/wrangler/production.json", scratchWrangler());
  return dir;
}

// One OpenTofu plugin cache for this file's plans: OpenTofu installs each lock-file-pinned provider
// into it once, under its own lock, and links it, lock-hash checked, into every plan's data directory.
const pluginCache = await mkdtemp(path.join(os.tmpdir(), "clockgrove-world-deploy-providers-"));
temporaries.push(pluginCache);

// PROBE ONLY (never merged): times each child of a plan.
const traceFile = path.join(pluginCache, "..", `probe-trace-${process.pid}.mjs`);
await writeFile(traceFile, TRACE);
const worldDeploy = (...args) => worldDeployWith(pluginCache, ...args);
const worldDeployWith = (cache, ...args) =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", traceFile, "scripts/world-deploy.mjs", ...args, "--plan"],
      {
        cwd: root,
        env: { ...process.env, TF_PLUGIN_CACHE_DIR: cache },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", (error) => resolve({ status: null, stdout: "", stderr: String(error) }));
    child.once("close", (status) =>
      resolve({
        status,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
  });

// Starts `operation` now; the returned promise is awaited by a test, which reports its failure.
const started = (operation) => {
  const promise = operation();
  promise.catch(() => {});
  return promise;
};

// The two plans share no directory: each builds into its own producer and build directories and
// plans in its own OpenTofu workspace, so they run at once and each test awaits its own.
let plans;
beforeAll(() => {
  plans = {
    outside: started(async () =>
      worldDeploy("--world", await scratchWorld(head), "--environment", "production"),
    ),
    fixture: started(() => worldDeploy("--world", "worlds/fixture", "--environment", "staging")),
  };
});

const show = (label, result) =>
  console.log(
    `PROBE ${label} cpus=${os.availableParallelism()}\n${result.stderr
      .split("\n")
      .filter((l) => l.startsWith("[trace"))
      .join("\n")}`,
  );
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
  show("outside (overlapped)", await plans.outside);
  expectPlanned(await plans.outside, {
    world: { id: "scratch.harbour", packVersion: "0.4.0" },
    environment: "production",
    servedAt: "https://harbour.example.net",
  });
}, 600_000);

it("plans worlds/fixture's staging through the same path", async () => {
  const { id, version } = JSON.parse(
    await readFile(path.join(root, "worlds/fixture/manifest.json"), "utf8"),
  );
  expect(id).toBe("clockgrove.test-world");
  show("fixture (overlapped)", await plans.fixture);
  expectPlanned(await plans.fixture, {
    world: { id, packVersion: version },
    environment: "staging",
    servedAt: "https://staging.clockgrove.dev",
  });
}, 600_000);

it("refuses a pack the deploy cannot provision before building or reaching an account", async () => {
  const spaceless = await scratchWorld(head, { ...scratchManifest, spaces: [] });
  const result = await worldDeploy("--world", spaceless, "--environment", "production");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("world pack cannot be provisioned;");
  expect(result.stderr).not.toContain("candidate build");
}, 120_000);

it("refuses a world pinned to another Clockgrove commit before building", async () => {
  const pin = "0".repeat(40);
  const result = await worldDeploy(
    "--world",
    await scratchWorld(pin),
    "--environment",
    "production",
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr.trim()).toBe(
    `world:deploy: scratch.harbour pins Clockgrove ${pin} but the checkout is ${head}; check Clockgrove out at the pinned commit`,
  );
}, 60_000);

it("PROBE: one plan alone, warm cache, then one alone with a cold cache, then one alone with no cache", async () => {
  show("alone warm", await worldDeploy("--world", "worlds/fixture", "--environment", "staging"));
  const cold = await mkdtemp(path.join(os.tmpdir(), "probe-cold-"));
  temporaries.push(cold);
  show(
    "alone cold cache",
    await worldDeployWith(cold, "--world", "worlds/fixture", "--environment", "staging"),
  );
  show(
    "alone no cache",
    await worldDeployWith("", "--world", "worlds/fixture", "--environment", "staging"),
  );
}, 600_000);
