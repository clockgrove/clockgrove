// Two scratch world repositories in one zone, and the `world:deploy --plan` CLI. Not a test file.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { durableObjectLocationHint } from "../../infra/check-configuration.mjs";
import { root } from "../../scripts/ci/evidence.mjs";

export const head = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const temporaries = [];
// For each test file's afterAll: removes the scratch repositories it wrote.
export const removeScratchWorlds = () =>
  Promise.all(temporaries.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));

// Two scratch worlds served from one zone, each at its own host. The pack's recorded seed projection
// covers its world id.
export const zoneId = "8f2e4a6c0b1d3f5e7a9c2b4d6e8f0a1c";
export const harbour = {
  id: "scratch.harbour",
  slug: "scratch-harbour",
  host: "cave.example.com",
  seedProjection: "bb59816c9659e727ae4daccca375e7db63338cf08d988d0db0c67fd50abfd15d",
};
export const cove = {
  id: "scratch.cove",
  slug: "scratch-cove",
  host: "fixture.example.com",
  seedProjection: "67b8ca6fde74521be5d5ccb798ecc8fdc26e9b5ff4fe82b35ed5996b95709e0b",
};

// The (world, environment) pair prefixes every name: here environment `production`.
export const names = (world) => (suffix) => `clockgrove-${world.slug}--production--${suffix}`;
export function production(world) {
  const name = names(world);
  const queue = (base) => ({ name: name(base), deadLetter: name(`${base}-dlq`) });
  return {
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
      aiGateway: `clockgrove-${world.slug}_production_models`,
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
    domains: { runtime: world.host, dnsTarget: "example.com" },
    safeIds: {
      cloudflareAccountId: "3c1d9a7e5b2f4d6c8e0a1b3d5f7c9e2a",
      cloudflareZoneId: zoneId,
    },
    retention: { queueSeconds: 86400, databaseSeconds: 21600, artifactDays: 30 },
    budgets: { modelMonthlyUsd: 50, requestsPerMinute: 60, databaseMinCu: 0.25, databaseMaxCu: 1 },
    compatibilityDate: "2026-10-01",
    modelAliases: { default: "interactive-standard", background: "background-standard" },
  };
}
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
export const scratchManifest = {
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
function scratchWrangler(world) {
  const name = names(world);
  const config = production(world);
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

export async function scratchWorld(pin, manifest = scratchManifest, world = harbour) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clockgrove-scratch-world-"));
  temporaries.push(dir);
  await mkdir(path.join(dir, "deploy/environments"), { recursive: true });
  await mkdir(path.join(dir, "deploy/wrangler"), { recursive: true });
  const write = (file, value) => writeFile(path.join(dir, file), `${JSON.stringify(value)}\n`);
  await mkdir(path.join(dir, "resources/policies"), { recursive: true });
  await writeFile(path.join(dir, "resources/policies/clock.json"), clockPolicy);
  await mkdir(path.join(dir, "resources/spaces"), { recursive: true });
  await writeFile(path.join(dir, "resources/spaces/quay.json"), quaySpace);
  await write("manifest.json", {
    ...manifest,
    id: world.id,
    expectedSeedProjectionHash: world.seedProjection,
  });
  await writeFile(path.join(dir, "CLOCKGROVE_COMMIT"), `${pin}\n`);
  await write("deploy/environments/production.json", production(world));
  await write("deploy/environments/production.secrets.json", secrets);
  await write("deploy/wrangler/production.json", scratchWrangler(world));
  return dir;
}

export const worldDeploy = (...args) =>
  spawnSync(process.execPath, ["scripts/world-deploy.mjs", ...args, "--plan"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

// Asynchronous, so two worlds plan at once.
export async function planDeploy(...args) {
  const child = spawn(process.execPath, ["scripts/world-deploy.mjs", ...args, "--plan"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => (output.stdout += chunk));
  child.stderr.on("data", (chunk) => (output.stderr += chunk));
  const [status] = await once(child, "close");
  return { status, ...output };
}

// From no state, every planned resource is a creation.
export function expectPlanned(result, expected) {
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ ...expected, clockgroveCommit: head, applied: false });
  expect(report.buildDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(report.plan.resources).toBeGreaterThan(0);
  expect(report.plan.pending).toHaveLength(report.plan.resources);
  for (const { actions } of report.plan.pending) expect(actions).toEqual(["create"]);
  return report;
}

// The name of every Cloudflare resource in OpenTofu's own plan of a world, by address.
export function cloudflareNames(proposed) {
  const resources = (module) => [
    ...(module?.resources ?? []),
    ...(module?.child_modules ?? []).flatMap(resources),
  ];
  return Object.fromEntries(
    resources(proposed.planned_values.root_module)
      .filter(({ type }) => type.startsWith("cloudflare_"))
      .map(({ address, values }) => [
        address,
        values.name ?? values.queue_name ?? values.bucket_name ?? values.pattern ?? values.id,
      ]),
  );
}

// The names `production(world)` declares, at the addresses main.tf gives them.
export function expectedNames(world) {
  const name = names(world);
  const queues = {
    worldReactions: "reactions",
    cognitiveIndexing: "indexing",
    externalEffects: "effects",
  };
  const buckets = ["artifacts", "assets", "backups"];
  return {
    "cloudflare_ai_gateway.models[0]": `clockgrove-${world.slug}_production_models`,
    "cloudflare_dns_record.runtime[0]": world.host,
    "cloudflare_hyperdrive_config.world[0]": name("postgres"),
    ...Object.fromEntries(
      Object.entries(queues).flatMap(([key, base]) => [
        [`cloudflare_queue.runtime["${key}"]`, name(base)],
        [`cloudflare_queue.runtime["${key}-dlq"]`, name(`${base}-dlq`)],
      ]),
    ),
    ...Object.fromEntries(
      buckets.flatMap((bucket) => [
        [`cloudflare_r2_bucket.artifacts["${bucket}"]`, name(bucket)],
        [`cloudflare_r2_bucket_lifecycle.retention["${bucket}"]`, name(bucket)],
      ]),
    ),
    "cloudflare_turnstile_widget.public[0]": name("public"),
    "cloudflare_workers_route.runtime[0]": `${world.host}/*`,
    "cloudflare_zero_trust_access_service_token.operations[0]": name("operations"),
  };
}
