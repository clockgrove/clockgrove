// `pnpm world:deploy --plan` through the real CLI: a world repository outside this checkout, and
// Clockgrove's own worlds/fixture, resolve their pin, read their environment, build the candidate
// worker and plan the no-account provision, reporting where each would be served with nothing
// applied. A pin to another Clockgrove commit is refused before any build.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { root } from "../../scripts/ci/evidence.mjs";

const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const temporaries = [];
afterAll(() => Promise.all(temporaries.map((dir) => rm(dir, { recursive: true, force: true }))));

const name = (suffix) => `clockgrove-production-${suffix}`;
const queue = (base) => ({ name: name(base), deadLetter: name(`${base}-dlq`) });
const production = {
  environment: "production",
  resources: {
    worker: name("runtime"),
    queues: {
      worldReactions: queue("world-reactions"),
      cognitiveIndexing: queue("cognitive-indexing"),
      externalEffects: queue("external-effects"),
    },
    buckets: { artifacts: name("artifacts"), assets: name("assets"), backups: name("backups") },
    hyperdrive: name("postgres"),
    analytics: name("metrics"),
    aiGateway: name("models"),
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

async function scratchWorld(pin) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clockgrove-scratch-world-"));
  temporaries.push(dir);
  await mkdir(path.join(dir, "deploy/environments"), { recursive: true });
  await mkdir(path.join(dir, "deploy/wrangler"), { recursive: true });
  const write = (file, value) => writeFile(path.join(dir, file), `${JSON.stringify(value)}\n`);
  await write("manifest.json", { id: "scratch.harbour", version: "0.4.0" });
  await writeFile(path.join(dir, "CLOCKGROVE_COMMIT"), `${pin}\n`);
  await write("deploy/environments/production.json", production);
  await write("deploy/environments/production.secrets.json", secrets);
  await write("deploy/wrangler/production.json", { name: name("runtime") });
  return dir;
}

const worldDeploy = (...args) =>
  spawnSync(process.execPath, ["scripts/world-deploy.mjs", ...args, "--plan"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

function expectPlanned(result, expected) {
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ ...expected, clockgroveCommit: head, applied: false });
  expect(report.buildDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(report.plan.resources).toBe(0);
  expect(report.plan.pending).toEqual([]);
}

it("plans a world repository outside the checkout through the deploy path", async () => {
  const result = worldDeploy("--world", await scratchWorld(head), "--environment", "production");
  expectPlanned(result, {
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
  const result = worldDeploy("--world", "worlds/fixture", "--environment", "staging");
  expectPlanned(result, {
    world: { id, packVersion: version },
    environment: "staging",
    servedAt: "https://staging.clockgrove.dev",
  });
}, 600_000);

it("refuses a world pinned to another Clockgrove commit before building", async () => {
  const pin = "0".repeat(40);
  const result = worldDeploy("--world", await scratchWorld(pin), "--environment", "production");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr.trim()).toBe(
    `world:deploy: scratch.harbour pins Clockgrove ${pin} but the checkout is ${head}; check Clockgrove out at the pinned commit`,
  );
}, 60_000);
