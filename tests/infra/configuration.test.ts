import { spawnSync } from "node:child_process";
import { chmod, cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { moderationShadowPolicy } from "../../apps/runtime/src/moderation-shadow.ts";
import {
  checkInfrastructure,
  declaredSecrets,
  deploymentSurface,
  durableObjectLocationHint,
  readJson,
  requiredSecrets,
  verifyWrangler,
} from "../../infra/check-configuration.mjs";
import {
  environmentSchema,
  modelGatewayCredentials,
  secretSchema,
  worldEnvironmentSchema,
} from "../../infra/environment-schema.ts";
import { MODEL_GATEWAYS } from "../../packages/model-gateway/src/gateways.ts";
import {
  applyStage,
  artifactKeyring,
  assertProvisionableWorld,
  assertSharedGuestsServed,
  boundedDeploymentPhase,
  cloudflareAccountEnv,
  demoGatewayKey,
  deploymentBounds,
  failedDeploymentStatus,
  guestVariables,
  mcpFixtureWorker,
  modelGatewaySecrets,
  providerMessage,
  provisionOptions,
  publishWorker,
  recordDeploymentPhase,
  reportRecipient,
  telemetrySecrets,
  tofuBounds,
  tofuDiagnostics,
  tofuLimits,
  trustedIssuerKeys,
  workerSecrets,
  workerVariables,
  worldFailureReason,
} from "../../scripts/ci/deploy.mjs";
import {
  assertWorkersDevSubdomain,
  awaitNeonOperations,
  duplicableResources,
  priorDatabaseCredentials,
  resourceAddresses,
  restoresRetiredRoles,
  restrictedRolePasswords,
  retainRetiredResources,
  roleConnections,
  stateBackend,
  unrecordedDuplicates,
  verifyPlan,
  workersDevSubdomainRequired,
} from "../../scripts/ci/deployment-authority.mjs";
import {
  assertDeploymentOutcome,
  outstandingPhases,
  provisionRetry,
} from "../../scripts/ci/evidence.mjs";
import { missingRoutingMetadata } from "../../scripts/ci/routing-metadata.mjs";
import { describeLock, isBackupKey, signV4 } from "../../scripts/ci/state-store.mjs";
import {
  deploymentRolesInput,
  restrictedRoleKeys,
  roleCheckFailures,
} from "../../scripts/database/deployment-roles.mjs";
import { restore } from "../../scripts/infra-state.mjs";
import { readWorld, readWorldEnvironment } from "../../scripts/world/repository.mjs";
import { environmentRefusal } from "../../scripts/world-deploy.mjs";

// infra:validate proves the committed manifests pass; these prove the validator still refuses drift.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// The fixture world's hosted environments live in the world, not in infra/.
const hosted = (name: string) => `worlds/fixture/deploy/environments/${name}.json`;
const fixture = () => readJson(root, hosted("development"));
// The fixture world's slug (`clockgrove.test-world`) and the deploy scope of its staging.
const fixtureSchema = worldEnvironmentSchema("clockgrove-test-world");
const staging = { world: "clockgrove-test-world", environment: "staging" };
const stagingKey = (key: string) => `clockgrove-test-world/staging/${key}`;

it("publishes the OTLP telemetry secrets only with an https endpoint", () => {
  const endpoint = "https://otlp.example.test/otlp";
  expect(telemetrySecrets(undefined, undefined, reportRecipient({}))).toEqual({});
  for (const policy of [{ sharedGuests: true, privateGuests: false }, { privateGuests: true }]) {
    const recipient = reportRecipient(policy);
    expect(() => telemetrySecrets("", "", recipient)).toThrow(
      "The world operator (clockgrove_migrator) receives player reports. Grafana alerts require TELEMETRY_OTLP_ENDPOINT.",
    );
    expect(telemetrySecrets(endpoint, "", recipient)).toEqual({
      TELEMETRY_OTLP_ENDPOINT: endpoint,
    });
  }
  for (const headers of ["secret", "Authorization=%XX", "bad name=x", "Authorization=x%0Ay"])
    expect(() => telemetrySecrets(endpoint, headers)).toThrow(
      "invalid TELEMETRY_OTLP_HEADERS: expected comma-separated name=value pairs",
    );
  expect(() => telemetrySecrets(endpoint + "?token=secret", "")).toThrow(/https URL/u);
  expect(telemetrySecrets(undefined, undefined)).toEqual({});
  expect(telemetrySecrets("", "")).toEqual({});
  expect(telemetrySecrets(endpoint, "")).toEqual({ TELEMETRY_OTLP_ENDPOINT: endpoint });
  expect(telemetrySecrets(endpoint, "Authorization=Basic%20eA")).toEqual({
    TELEMETRY_OTLP_ENDPOINT: endpoint,
    TELEMETRY_OTLP_HEADERS: "Authorization=Basic%20eA",
  });
  expect(() => telemetrySecrets("", "Authorization=x")).toThrow(/needs TELEMETRY_OTLP_ENDPOINT/u);
  expect(() => telemetrySecrets("http://otlp.example.test", undefined)).toThrow(/https URL/u);
  expect(() => telemetrySecrets("otlp.example.test", undefined)).toThrow(/https URL/u);
});

async function bindings(world: string, target: string, gatewayKey?: string) {
  const url = (host: string) => `postgres://${host}.example.test/db`;
  const fixture = await mcpFixtureWorker(world, target, root, "account");
  return workerSecrets(
    "s".repeat(32),
    {
      MANAGEMENT_DATABASE_URL: url("management"),
      MCP_SECRETS_DATABASE_URL: url("mcp"),
      RESEARCH_EXECUTOR_DATABASE_URL: url("research"),
    },
    undefined,
    undefined,
    Boolean(fixture),
    gatewayKey,
  );
}

it("publishes only the demo and pilot gateway bindings and only on fixture staging", async () => {
  const directory = path.join(root, "worlds/fixture");
  const key = "test-gateway";
  const gateway = async (world: string, target: string, input?: string) => {
    const secrets = await bindings(world, target, input);
    return Object.fromEntries(
      Object.entries(secrets).filter(([name]) => /GATEWAY|ANTHROPIC/.test(name)),
    );
  };
  expect(await gateway(directory, "staging", key)).toEqual({
    QUALIFICATION_DEMO_GATEWAY_KEY: key,
    RUBRIC_PILOT_GATEWAY_KEY: key,
  });
  expect(await gateway(directory, "production", key)).toEqual({});
  expect(await gateway(root, "staging", key)).toEqual({});
  expect(await gateway(directory, "staging")).toEqual({});
  expect(await gateway(directory, "staging", "  ")).toEqual({});
});

it("publishes a named model gateway and its key, refusing an unknown gateway or a missing key", async () => {
  const base = await fixture();
  expect(() => fixtureSchema.parse({ ...base, modelGateway: "foo" })).toThrow(
    "modelGateway foo is no model gateway: choose vercel or openrouter",
  );
  expect(
    Object.fromEntries(
      Object.entries(MODEL_GATEWAYS).map(([name, { credential }]) => [name, credential]),
    ),
  ).toEqual(modelGatewayCredentials);
  const declared = secretSchema.parse({
    environment: base.environment,
    secrets: [{ name: "OPENROUTER_API_KEY", consumer: "runtime/model-gateway" }],
  });
  const openrouter = fixtureSchema.parse({ ...base, modelGateway: "openrouter" });
  const key = "test-openrouter-key";
  const missing = "modelGateway openrouter needs OPENROUTER_API_KEY in the deploy environment";
  expect(() =>
    modelGatewaySecrets(openrouter, { ...declared, secrets: [] }, { OPENROUTER_API_KEY: key }),
  ).toThrow(
    "modelGateway openrouter needs OPENROUTER_API_KEY declared in development.secrets.json",
  );
  expect(() => modelGatewaySecrets(openrouter, declared, {})).toThrow(missing);
  expect(() => modelGatewaySecrets(openrouter, declared, { OPENROUTER_API_KEY: " " })).toThrow(
    missing,
  );
  expect(modelGatewaySecrets(openrouter, declared, { OPENROUTER_API_KEY: key })).toEqual({
    vars: { MODEL_GATEWAY: "openrouter" },
    secrets: { OPENROUTER_API_KEY: key },
  });
  // A world naming none publishes nothing more than before, whatever keys the deploy holds.
  const keys = { OPENROUTER_API_KEY: key, VERCEL_AI_GATEWAY_API_KEY: key };
  expect(modelGatewaySecrets(fixtureSchema.parse(base), declared, keys)).toEqual({
    vars: {},
    secrets: {},
  });
});

it("declares a named gateway's key beside the catalog and keeps the Vercel demo keys off another gateway", async () => {
  const base = await fixture();
  expect(declaredSecrets(fixtureSchema.parse(base))).toEqual(requiredSecrets);
  for (const [name, credential] of Object.entries(modelGatewayCredentials))
    expect(declaredSecrets(fixtureSchema.parse({ ...base, modelGateway: name }))).toEqual({
      ...requiredSecrets,
      [credential]: "runtime/model-gateway",
    });
  const vercelKey = "test-vercel-key";
  const env = { VERCEL_AI_GATEWAY_API_KEY: vercelKey };
  expect(demoGatewayKey(fixtureSchema.parse(base), env)).toBe("test-vercel-key");
  expect(demoGatewayKey(fixtureSchema.parse({ ...base, modelGateway: "vercel" }), env)).toBe(
    "test-vercel-key",
  );
  expect(
    demoGatewayKey(fixtureSchema.parse({ ...base, modelGateway: "openrouter" }), env),
  ).toBeUndefined();
});

it("keeps an unknown gateway's refusal through the world deploy's error boundary", async () => {
  const base = await fixture();
  let refused: unknown;
  try {
    fixtureSchema.parse({ ...base, modelGateway: "foo" });
  } catch (error) {
    refused = error;
  }
  expect(environmentRefusal(refused)?.message).toBe(
    "deployment refused: modelGateway: modelGateway foo is no model gateway: choose vercel or openrouter",
  );
  expect(environmentRefusal(new Error("modelGateway foo"))).toBeUndefined();
});

const judge = { modelAlias: "personal-details-judge", model: "openai/gpt-5-mini" };
const modelsOff =
  'models are off for the personal-details check (no modelGateway or no moderationJudge): state "personalDetails": "opt-out"; without a judge, passwords and government ids are caught only by the exact checks';

it("refuses a deployed world with models off for personal details unless it states the opt-out", async () => {
  const { personalDetails, ...base } = await fixture();
  expect(personalDetails).toBe("opt-out");
  expect(fixtureSchema.parse({ ...base, personalDetails }).personalDetails).toBe("opt-out");
  // A gateway key without a judge is models off too.
  for (const gateway of [{}, { modelGateway: "openrouter" }])
    for (const stated of [{}, { personalDetails: "on" }]) {
      const result = fixtureSchema.safeParse({ ...base, ...gateway, ...stated });
      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([
        expect.objectContaining({ path: ["personalDetails"], message: modelsOff }),
      ]);
    }
  const on = fixtureSchema.parse({ ...base, modelGateway: "openrouter", moderationJudge: judge });
  expect(on.personalDetails).toBeUndefined();
  let refused: unknown;
  try {
    fixtureSchema.parse(base);
  } catch (error) {
    refused = error;
  }
  expect(environmentRefusal(refused)?.message).toBe(
    `deployment refused: personalDetails: ${modelsOff}`,
  );
  const local = await readJson(root, "infra/environments/local.json");
  expect(local.personalDetails).toBeUndefined();
  expect(environmentSchema.parse(local).environment).toBe("local");
});

it("allows swearing only when the world enables it, even with kept variables", async () => {
  const base = await fixture();
  const omitted = fixtureSchema.parse(base);
  expect(omitted.allowSwearing).toBe(false);
  const kept = { ALLOW_SWEARING: "true" };
  expect(workerVariables(omitted, kept, true).ALLOW_SWEARING).toBe("false");
  const disabled = fixtureSchema.parse({ ...base, allowSwearing: false });
  expect(workerVariables(disabled, kept, true).ALLOW_SWEARING).toBe("false");
  const enabled = fixtureSchema.parse({ ...base, allowSwearing: true });
  expect(workerVariables(enabled, {}).ALLOW_SWEARING).toBe("true");
  expect(fixtureSchema.safeParse({ ...base, allowSwearing: "true" }).success).toBe(false);
});

it("publishes the personal-details setting always and clears a removed judge", async () => {
  const base = fixtureSchema.parse(await fixture());
  const kept = { PERSONAL_DETAILS: "opt-out", MODERATION_SHADOW_CONFIG: "{}" };
  // A Wrangler file with keep_vars keeps the earlier judge unless the deploy overwrites it.
  const off = workerVariables(base, {
    PERSONAL_DETAILS: "opt-out",
    MODERATION_SHADOW_CONFIG: JSON.stringify(judge),
  });
  expect(off.PERSONAL_DETAILS).toBe("opt-out");
  expect(off.MODERATION_SHADOW_CONFIG).toBe("");
  expect(workerVariables(base, { BRING_MEDIA: '{"level":"full"}' }).BRING_MEDIA).toBe("");
  const capped = fixtureSchema.parse({
    ...base,
    bringing: { level: "words", photograph: { perVisitor: 2 } },
  });
  expect(workerVariables(capped, {}).BRING_MEDIA).toBe(
    '{"level":"words","photograph":{"perVisitor":2}}',
  );
  expect(fixtureSchema.safeParse({ ...base, bringing: { search: "world" } }).success).toBe(false);
  expect(moderationShadowPolicy(off.MODERATION_SHADOW_CONFIG)).toBeUndefined();
  const on = workerVariables(
    fixtureSchema.parse({
      ...base,
      personalDetails: undefined,
      modelGateway: "openrouter",
      moderationJudge: { ...judge, confidenceThreshold: 7000 },
    }),
    kept,
  );
  expect(on.PERSONAL_DETAILS).toBe("on");
  expect(on.MODERATION_SHADOW_CONFIG).toBe(
    '{"modelAlias":"personal-details-judge","model":"openai/gpt-5-mini","confidenceThreshold":7000}',
  );
  expect(moderationShadowPolicy(on.MODERATION_SHADOW_CONFIG)).toEqual({
    policyVersion: "moderation-shadow@3",
    ...judge,
    confidenceThreshold: 7000,
    maxCostMicrousd: 1000,
  });
});

it("requires a priced crisis judge and installed wording before deploying a speaking world with models", async () => {
  const base = { ...(await fixture()), modelGateway: "vercel" };
  const crisisJudge = {
    modelAlias: "operator.crisis",
    model: "operator/decision",
    priceUsdPerMTok: { input: 0.1, output: 0.4 },
    maxOutputTokens: 64,
  };
  for (const invalid of [
    { priceUsdPerMTok: { input: -1, output: 1 } },
    { priceUsdPerMTok: { input: 1 } },
    { deadlineMs: 5001 },
    { maxOutputTokens: 0 },
    { confidenceThreshold: 10001 },
    { maxCostMicrousd: 0 },
  ])
    expect(() =>
      fixtureSchema.parse({ ...base, crisisJudge: { ...crisisJudge, ...invalid } }),
    ).toThrow("crisisJudge");
  const config = fixtureSchema.parse({ ...base, crisisJudge });
  const directory = path.join(root, "worlds/fixture");
  await expect(assertProvisionableWorld(directory, fixtureSchema.parse(base))).rejects.toThrow(
    "set crisisJudge",
  );
  await expect(
    assertProvisionableWorld(directory, {
      ...config,
      crisisJudge: { ...crisisJudge, maxCostMicrousd: 30 },
    }),
  ).rejects.toThrow("increase maxCostMicrousd");
  await assertProvisionableWorld(directory, { ...config, modelGateway: "openrouter" });
  await expect(assertProvisionableWorld(directory, { playerMedia: {} })).rejects.toThrow(
    "set crisisJudge",
  );
  await assertProvisionableWorld(directory, config);
  expect(workerVariables(config, {}).CRISIS_REFERRAL_CONFIG).toBe(
    '{"modelAlias":"operator.crisis","model":"operator/decision","priceUsdPerMTok":{"input":0.1,"output":0.4},"maxOutputTokens":64}',
  );
  expect(
    workerVariables(await fixture(), { CRISIS_REFERRAL_CONFIG: "{}" }, true).CRISIS_REFERRAL_CONFIG,
  ).toBe("");
  const copy = await mkdtemp(path.join(tmpdir(), "crisis-pack-"));
  try {
    await cp(path.join(directory, "resources"), path.join(copy, "resources"), { recursive: true });
    const manifest = await readJson(directory, "manifest.json");
    manifest.policies = manifest.policies.filter(
      ({ id }: { id: string }) => id !== "beacon.crisis-referral",
    );
    await rm(path.join(copy, "resources/policies/crisis-referral.json"));
    await writeFile(path.join(copy, "manifest.json"), JSON.stringify(manifest));
    await expect(assertProvisionableWorld(copy, config)).rejects.toThrow(
      "add a clockgrove.crisis-referral-policy",
    );
    await assertProvisionableWorld(copy, fixtureSchema.parse(await fixture()));
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});

it("always writes the guest definition, empty when the pack declares no visitor policy", () => {
  const digest = "a".repeat(64);
  expect(guestVariables({ OTHER: "kept" }, digest)).toEqual({
    OTHER: "kept",
    GUEST_DEFINITION: digest,
  });
  // A world file with keep_vars: true keeps any var the deploy leaves out, so an earlier digest is
  // overwritten rather than omitted.
  expect(guestVariables({ GUEST_DEFINITION: digest }, undefined)).toEqual({
    GUEST_DEFINITION: "",
  });
});

it("refuses a pack that lets guests into its shared space when the Worker binds no guest play", () => {
  const bound = { durable_objects: { bindings: [{ name: "GUEST_DO" }] } };
  expect(() => assertSharedGuestsServed(true, {})).toThrow(/sharedGuests.*GUEST_DO/u);
  expect(() => assertSharedGuestsServed(true, bound)).not.toThrow();
  expect(() => assertSharedGuestsServed(false, {})).not.toThrow();
});

it("names the world's Cloudflare account to deployment phases once its configuration is read", () => {
  const cloudflareAccountId = "f".repeat(32);
  expect(cloudflareAccountEnv({ safeIds: { cloudflareAccountId } })).toEqual({
    CLOUDFLARE_ACCOUNT_ID: cloudflareAccountId,
  });
  expect(cloudflareAccountEnv(undefined)).toEqual({});
});

it("derives a stable MCP credential key only for the fixture staging world Worker", async () => {
  const directory = path.join(root, "worlds/fixture");
  expect(await bindings(directory, "production")).not.toHaveProperty("MCP_CREDENTIAL_KEY");
  expect(await bindings(root, "staging")).not.toHaveProperty("MCP_CREDENTIAL_KEY");
  expect(await bindings(root, "staging")).not.toHaveProperty("MCP_SECRETS_DATABASE_URL");
  expect(await bindings(directory, "production")).not.toHaveProperty("MCP_SECRETS_DATABASE_URL");
  expect(await bindings(root, "staging")).not.toHaveProperty("RESEARCH_EXECUTOR_DATABASE_URL");
  expect(await bindings(directory, "production")).not.toHaveProperty(
    "RESEARCH_EXECUTOR_DATABASE_URL",
  );
  const utf8 = new TextEncoder();
  const signingKey = await crypto.subtle.importKey(
    "raw",
    utf8.encode("s".repeat(32)),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const expected = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: utf8.encode("clockgrove/fixture/staging/mcp-credential/v1"),
    },
    signingKey,
    256,
  );
  expect(await bindings(directory, "staging")).toHaveProperty(
    "MCP_CREDENTIAL_KEY",
    Buffer.from(expected).toString("base64url"),
  );
});

it("serves the standalone MCP Worker only for the fixture staging deployment", async () => {
  const directory = path.join(root, "worlds/fixture");
  const runtime = await readJson(root, "worlds/fixture/deploy/wrangler/staging.json");
  const publication = (world: string, target: string) =>
    mcpFixtureWorker(world, target, root, "account");
  expect(await publication(directory, "production")).toBeUndefined();
  expect(await publication(root, "staging")).toBeUndefined();
  const worker = await publication(directory, "staging");
  expect(worker.main).toBe(path.join(root, "build/mcp-fixture/mcp-fixture-entry.js"));
  expect(worker.name).not.toBe(runtime.name);
  expect(worker.routes).toEqual([{ pattern: "mcp-staging.clockgrove.dev", custom_domain: true }]);
  const source = await readJson(root, "infra/wrangler/mcp-fixture.json");
  const { unstable_dev } = await import("wrangler");
  const server = await unstable_dev(path.resolve(root, "infra/wrangler", source.main), {
    logLevel: "error",
    local: true,
    compatibilityDate: worker.compatibility_date,
    compatibilityFlags: worker.compatibility_flags,
    vars: worker.vars,
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
  });
  try {
    const metadata = await server.fetch("/.well-known/oauth-authorization-server/issuer");
    expect(await metadata.json()).toMatchObject({
      issuer: "https://mcp-staging.clockgrove.dev/issuer",
    });
    const call = (endpoint: string) =>
      server.fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "lookup", arguments: { query: "word" } },
        }),
      });
    expect((await call("/static")).status).toBe(401);
    expect((await call("/oauth")).status).toBe(401);
    const events = await (await call("/anonymous")).text();
    const data = events.split("\n").find((line) => line.startsWith("data:"));
    expect(JSON.parse(data?.slice(5) ?? "null")).toMatchObject({
      id: 1,
      result: { content: [{ type: "text", text: "fixture" }] },
    });
  } finally {
    await server.stop();
  }
});

describe("canonical environment CLI", () => {
  const plan = (...args: string[]) =>
    spawnSync(process.execPath, ["scripts/infra-plan.mjs", ...args], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      encoding: "utf8",
    });
  it("refuses production exactly like another environment the world does not declare", () => {
    for (const name of ["production", "unknown-environment"]) {
      const result = plan(name, "--world", "worlds/fixture");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`no ${name} environment`);
    }
  });
  it("refuses a hosted environment without its world", () => {
    const result = plan("staging");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("needs --world");
  });
});

describe("world repository", () => {
  const scratch: string[] = [];
  afterAll(() => Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true }))));
  // A world outside the checkout holding the fixture world's staging inputs, pinned to HEAD.
  async function externalWorld() {
    const dir = await mkdtemp(path.join(tmpdir(), "clockgrove-world-"));
    scratch.push(dir);
    await cp(path.join(root, "worlds/fixture/deploy"), path.join(dir, "deploy"), {
      recursive: true,
      filter: (source) => !/development/u.test(path.basename(source)),
    });
    const wrangler = path.join(dir, "deploy/wrangler/staging.json");
    const { main: _main, ...config } = JSON.parse(await readFile(wrangler, "utf8"));
    await writeFile(wrangler, JSON.stringify(config));
    await writeFile(
      path.join(dir, "manifest.json"),
      JSON.stringify({ id: "clockgrove.test-world", version: "1.0.0" }),
    );
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
    await writeFile(path.join(dir, "CLOCKGROVE_COMMIT"), head.stdout);
    return dir;
  }

  it("loads only Node built-ins where the release workflow selects and admits, with no install", async () => {
    // Every module select-candidate.mjs loads statically, followed through relative imports.
    const seen = new Set<string>();
    const bare: string[] = [];
    const visit = async (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = await readFile(file, "utf8");
      for (const [, specifier] of source.matchAll(
        /^(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gmu,
      ))
        if (specifier.startsWith(".")) await visit(path.resolve(path.dirname(file), specifier));
        else if (!specifier.startsWith("node:"))
          bare.push(`${path.relative(root, file)}: ${specifier}`);
    };
    await visit(path.join(root, "scripts/ci/select-candidate.mjs"));
    expect(seen).toContain(path.join(root, "scripts/world/repository.mjs"));
    expect(bare).toEqual([]);
  });

  it("validates the selected world's inputs, not the fixture world's", async () => {
    const dir = await externalWorld();
    await expect(checkInfrastructure(root, dir)).resolves.toBeUndefined();
    const file = path.join(dir, "deploy/environments/staging.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...config, unreviewed: true }));
    await expect(checkInfrastructure(root, dir)).rejects.toThrow(/unreviewed/u);
  }, 60_000);

  it("names a malformed world file and where it stopped, never its contents", async () => {
    const dir = await externalWorld();
    // A secret-shaped value, assembled so the repository's secret scan never meets it in source.
    const value = ["sk", "live", "pastedSecretValue123"].join("_");
    await writeFile(path.join(dir, "deploy/environments/staging.json"), `{"key": ${value}}`);
    const world = await readWorld(dir);
    const failure = await readWorldEnvironment(world, "staging").catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(
      /^deploy\/environments\/staging\.json is not valid JSON; its contents are withheld$/u,
    );
    expect((failure as Error).message).not.toContain("pastedSecretValue");
    // Where the parser names a place, the diagnostic keeps it.
    await writeFile(path.join(dir, "manifest.json"), `{"id": "${value}" 1}`);
    const manifest = await readWorld(dir).catch((error: Error) => error);
    expect((manifest as Error).message).toMatch(
      /manifest\.json is not valid JSON at position 38 \(line 1 column 39\); its contents are withheld$/u,
    );
    expect((manifest as Error).message).not.toContain("pastedSecretValue");
  });
});

describe("infrastructure validator", () => {
  it("rejects unreviewed fields and secret-shaped values in environment manifests", async () => {
    const base = await fixture();
    const unreviewed = structuredClone(base);
    unreviewed.resources.unreviewed = "value";
    expect(() => fixtureSchema.parse(unreviewed)).toThrow();
    const secret = structuredClone(base);
    secret.domains[Object.keys(secret.domains)[0]] = "ghp_" + "b".repeat(36);
    expect(() => fixtureSchema.parse(secret)).toThrow();
    const legacy = structuredClone(base);
    legacy.resources.worker = `rw-${base.environment}-runtime`;
    expect(() => fixtureSchema.parse(legacy)).toThrow(/canonical environment prefix/u);
    // The environment-only prefix is no longer the world's: two worlds would share it.
    legacy.resources.worker = `clockgrove-${base.environment}-runtime`;
    expect(() => fixtureSchema.parse(legacy)).toThrow(
      /canonical environment prefix clockgrove-clockgrove-test-world--development--/u,
    );
    expect(() =>
      fixtureSchema.parse({
        ...base,
        authentication: { ...base.authentication, providerEnvironment: "staging" },
      }),
    ).toThrow(/authentication environment mismatch/u);
    const issuer = { kind: "oidc", issuer: "https://idp.example.test", audience: "world" };
    expect(() =>
      fixtureSchema.parse({
        ...base,
        authentication: { ...base.authentication, trustedIssuers: [issuer, issuer] },
      }),
    ).toThrow(/each trusted issuer is named once/u);
    const kind = (callerKind: unknown) =>
      fixtureSchema.safeParse({
        ...base,
        authentication: { ...base.authentication, trustedIssuers: [{ ...issuer, callerKind }] },
      }).success;
    expect([kind("service"), kind("system")]).toEqual([true, false]);
    // The world's guest issuer takes its name; no trusted issuer may.
    expect(() =>
      fixtureSchema.parse({
        ...base,
        authentication: {
          ...base.authentication,
          trustedIssuers: [{ ...issuer, issuer: `https://${base.domains.runtime}/private-games` }],
        },
      }),
    ).toThrow(/guest issuer/u);
    // The test owner's issuer must be a shared-key issuer the world trusts.
    const owner = (trustedIssuers: unknown[]) =>
      fixtureSchema.safeParse({
        ...base,
        authentication: {
          ...base.authentication,
          trustedIssuers,
          testOwner: { issuer: issuer.issuer, subject: "owner" },
        },
      }).success;
    expect([owner([{ ...issuer, kind: "shared-key" }]), owner([issuer]), owner([])]).toEqual([
      true,
      false,
      false,
    ]);
    // The fixture world's staging, Clockgrove's validation deployment, declares a test owner of a
    // shared-key test issuer; another world's staging, like every other environment, needs none.
    for (const file of [
      "infra/environments/local.json",
      "infra/environments/ci.json",
      hosted("development"),
      hosted("staging"),
    ])
      expect([
        file,
        (file.startsWith("infra/") ? environmentSchema : fixtureSchema).safeParse(
          await readJson(root, file),
        ).success,
      ]).toEqual([file, true]);
    const staging = await readJson(root, hosted("staging"));
    const { testOwner, ...withoutOwner } = staging.authentication;
    expect(
      staging.authentication.trustedIssuers.some(
        ({ kind, issuer }: { kind: string; issuer: string }) =>
          kind === "shared-key" && issuer === testOwner?.issuer,
      ),
    ).toBe(true);
    for (const authentication of [{ ...withoutOwner, trustedIssuers: [] }, withoutOwner])
      expect(fixtureSchema.safeParse({ ...staging, authentication }).success).toBe(true);
    const origins = (clientOrigins: unknown[]) =>
      fixtureSchema.safeParse({
        ...base,
        authentication: { ...base.authentication, clientOrigins },
      }).success;
    // Only exact https origins, or http on localhost, name a browser client.
    expect(origins(["https://play.game.example", "http://localhost:5173"])).toBe(true);
    for (const refused of ["http://game.example", "https://play.game.example/", "*", 1])
      expect([refused, origins([refused])]).toEqual([refused, false]);
    const rules = (safetyRules: unknown[]) =>
      fixtureSchema.safeParse({
        ...base,
        authentication: { ...base.authentication, safetyRules },
      }).success;
    expect([rules(["adults-only-free-text-chat"]), rules(["adults-only-voice-chat"])]).toEqual([
      true,
      false,
    ]);
  });
  it("rejects Wrangler deployment drift from the manifest and runtime entry", async () => {
    const surface = deploymentSurface(
      await readFile(path.join(root, "apps/runtime/src/cloudflare-entry.ts"), "utf8"),
    );
    const manifest = await fixture();
    const file = "worlds/fixture/deploy/wrangler/development.json";
    const original = await readJson(root, file);
    const localFile = "infra/wrangler/local.json";
    const local = await readJson(root, localFile);
    const localManifest = await readJson(root, "infra/environments/local.json");
    expect(() => verifyWrangler(local, localManifest, surface, root, localFile)).not.toThrow();
    const stagedFile = "worlds/fixture/deploy/wrangler/staging.json";
    const staged = await readJson(root, stagedFile);
    const stagedManifest = await readJson(root, hosted("staging"));
    const checkStaged = () => verifyWrangler(staged, stagedManifest, surface, root, stagedFile);
    expect(staged.compatibility_flags).toEqual(["nodejs_compat", "global_fetch_strictly_public"]);
    // The optional guest object comes last, after the staged owner's; without it the file
    // still passes.
    expect(staged.durable_objects.bindings.at(-1)).toEqual({
      name: "GUEST_DO",
      class_name: "GuestDO",
    });
    expect(staged.migrations.at(-1)).toEqual({
      tag: "v4",
      renamed_classes: [{ from: "PrivateGameDO", to: "GuestDO" }],
    });
    expect(staged.migrations.at(-2)).toEqual({ tag: "v3", new_sqlite_classes: ["PrivateGameDO"] });
    expect(checkStaged).not.toThrow();
    staged.durable_objects.bindings.pop();
    staged.migrations.splice(-2);
    expect(staged.durable_objects.bindings.at(-1)).toEqual({
      name: "MCP_OPERATOR_DO",
      class_name: "McpOperatorDO",
    });
    expect(staged.migrations.at(-1)).toEqual({ tag: "v2", new_sqlite_classes: ["McpOperatorDO"] });
    expect(checkStaged).not.toThrow();
    expect(staged.version_metadata).toEqual({ binding: "QUALIFICATION_VERSION" });
    const metadata = staged.version_metadata;
    delete staged.version_metadata;
    expect(checkStaged).toThrow();
    staged.version_metadata = metadata;
    const migration = staged.migrations.pop();
    expect(checkStaged).toThrow();
    staged.migrations.push(migration);
    staged.durable_objects.bindings.pop();
    expect(checkStaged).toThrow();
    staged.migrations.pop();
    staged.compatibility_flags.pop();
    expect(checkStaged).toThrow();
    const missingOwner = structuredClone(local);
    missingOwner.durable_objects.bindings = missingOwner.durable_objects.bindings.filter(
      ({ name }: { name: string }) => name !== "MCP_OPERATOR_DO",
    );
    expect(() => verifyWrangler(missingOwner, localManifest, surface, root, localFile)).toThrow();
    const hostedOwner = structuredClone(original);
    hostedOwner.durable_objects.bindings.push(local.durable_objects.bindings.at(-1));
    expect(() => verifyWrangler(hostedOwner, manifest, surface, root, file)).toThrow();
    for (const change of [
      (config: typeof original) => {
        config.vars.PROVIDER_ENVIRONMENT = "production";
      },
      (config: typeof original) => {
        config.vars.RUNTIME_ORIGIN = "https://production.runtime.example.org";
      },
      (config: typeof original) => {
        config.durable_objects.bindings[0].class_name = "Wrong";
      },
      (config: typeof original) => {
        config.queues.consumers[0].dead_letter_queue = "wrong";
      },
      (config: typeof original) => {
        config.analytics_engine_datasets[0].dataset = "clockgrove-production-metrics";
      },
      (config: typeof original) => {
        config.r2_buckets[0].bucket_name = "clockgrove-production-artifacts";
      },
      (config: typeof original) => {
        config.triggers.crons = ["*/5 * * * *"];
      },
    ]) {
      const config = structuredClone(original);
      change(config);
      expect(() => verifyWrangler(config, manifest, surface, root, file)).toThrow();
    }
    // One setting picks how owners are created (issue 2072); a world may leave it out.
    const created = (way: string) => () => {
      const vars = { ...original.vars, OWNER_CREATION: way };
      verifyWrangler({ ...structuredClone(original), vars }, manifest, surface, root, file);
    };
    expect(created("hint")).not.toThrow();
    expect(created("worker")).not.toThrow();
    expect(created("nearest")).toThrow("OWNER_CREATION is worker (the default) or hint");
    // OpenTofu owns the hostname binding: a Wrangler route could take another world's host.
    for (const [key, value] of [
      ["route", "fixture.example.com/*"],
      ["routes", [{ pattern: "fixture.example.com/*", zone_name: "example.com" }]],
      ["routes", [{ pattern: "fixture.example.com", custom_domain: true }]],
    ] as const)
      expect(() =>
        verifyWrangler(
          { ...structuredClone(original), [key]: value },
          manifest,
          surface,
          root,
          file,
        ),
      ).toThrow(`${key} is refused; OpenTofu binds the Worker to its runtime host`);
  });
  it("refuses a runtime Durable Object or Workflow bound to another world's Worker", async () => {
    const surface = deploymentSurface(
      await readFile(path.join(root, "apps/runtime/src/cloudflare-entry.ts"), "utf8"),
    );
    const manifest = await fixture();
    const file = "worlds/fixture/deploy/wrangler/development.json";
    const original = await readJson(root, file);
    const objects = structuredClone(original);
    objects.durable_objects.bindings[0].script_name =
      "clockgrove-harbour-world--development--runtime";
    expect(() => verifyWrangler(objects, manifest, surface, root, file)).toThrow(
      `${file}: Durable Object binding WORLD_DO names another Worker through script_name`,
    );
    const workflows = structuredClone(original);
    workflows.workflows[0].script_name = "clockgrove-harbour-world--development--runtime";
    expect(() => verifyWrangler(workflows, manifest, surface, root, file)).toThrow(
      `${file}: workflow binding ${original.workflows[0].binding} names another Worker through script_name`,
    );
  });
});

describe("hosted deploy inputs", () => {
  it("makes every new bucket beside the database and never replaces one made elsewhere", async () => {
    const mainTf = await readFile(path.join(root, "infra/opentofu/main.tf"), "utf8");
    const bucket = /resource "cloudflare_r2_bucket" "artifacts" \{\n([\s\S]*?)\n\}/u.exec(
      mainTf,
    )?.[1];
    expect(bucket).toContain("for_each   = local.cloud ? local.config.resources.buckets : {}");
    expect(bucket).toMatch(/^ {2}location = local\.storage_hint$/mu);
    expect(bucket).toMatch(/lifecycle \{\n\s*ignore_changes = \[location\]\n/u);
    // The same place as the owners' own hint, in every environment's region.
    const { region } = (await fixture()).resources.database;
    expect(mainTf).toContain(
      `storage_hint = local.cloud ? { "${region}" = "${durableObjectLocationHint(region)}" }[local.config.resources.database.region] : null`,
    );
  });
  it("keeps state in the account's R2 bucket with no credentials or encryption in the file", async () => {
    const config = await readJson(root, hosted("staging"));
    const backend = stateBackend(staging, config, "clockgrove-staging-state");
    expect(Object.keys(backend.terraform)).toEqual(["backend"]);
    const { s3 } = backend.terraform.backend;
    expect(s3).toMatchObject({
      bucket: "clockgrove-staging-state",
      key: stagingKey("terraform.tfstate"),
      endpoints: { s3: `https://${config.safeIds.cloudflareAccountId}.r2.cloudflarestorage.com` },
      use_lockfile: true,
    });
    expect(s3).not.toHaveProperty("access_key");
    expect(s3).not.toHaveProperty("secret_key");
    for (const bucket of [undefined, "", "Upper", "a"])
      expect(() => stateBackend(staging, config, bucket)).toThrow(/INFRA_STATE_BUCKET/u);
  });

  it("treats placeholder routing metadata as an unconfigured environment", async () => {
    const config = await readJson(root, hosted("staging"));
    expect(missingRoutingMetadata(config)).toEqual([]);
    const placeholder = structuredClone(config);
    placeholder.safeIds.cloudflareZoneId = "0".repeat(32);
    placeholder.domains.dnsTarget = "runtime.example.org";
    expect(missingRoutingMetadata(placeholder)).toEqual(["cloudflareZoneId", "dnsTarget"]);
  });

  it("refuses a create when state lost a resource the provider would duplicate", async () => {
    const config = await readJson(root, hosted("staging"));
    const found = duplicableResources(config).map((resource) => ({
      ...resource,
      ids: ["existing"],
    }));
    // Lost state: every existing duplicable resource is unrecorded.
    expect(unrecordedDuplicates([], found).map(({ address }) => address)).toEqual([
      "neon_project.world[0]",
      "cloudflare_turnstile_widget.public[0]",
      "cloudflare_zero_trust_access_service_token.operations[0]",
    ]);
    // Recorded resources, and names nothing holds yet, are not duplicates.
    const recorded = found.map(({ address }) => ({ address, id: "existing" }));
    expect(unrecordedDuplicates(recorded, found)).toEqual([]);
    expect(
      unrecordedDuplicates(
        [],
        found.map((item) => ({ ...item, ids: [] })),
      ),
    ).toEqual([]);
  });
  it("refuses, before provisioning, an account whose missing workers.dev subdomain would stop Worker publication", async () => {
    const config = await readJson(root, hosted("staging"));
    const wrangler = await readJson(root, "worlds/fixture/deploy/wrangler/staging.json");
    // Every hosted Worker defines its Workflows with workers.dev off, so Wrangler needs the subdomain.
    expect(workersDevSubdomainRequired(wrangler)).toBe(true);
    expect(workersDevSubdomainRequired({ ...wrangler, workers_dev: true })).toBe(false);
    expect(
      workersDevSubdomainRequired({
        ...wrangler,
        workflows: wrangler.workflows.map((workflow: object) => ({
          ...workflow,
          script_name: "another-worker",
        })),
      }),
    ).toBe(false);
    const answer = (status: number, body: object) => {
      const requests: string[] = [];
      const request = async (url: string) => {
        requests.push(url);
        return new Response(JSON.stringify(body), { status });
      };
      return { request, requests };
    };
    const registered = answer(200, { success: true, result: { subdomain: "clockgrove" } });
    await expect(assertWorkersDevSubdomain(config, "token", registered.request)).resolves.toBe(
      "clockgrove",
    );
    expect(registered.requests).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/${config.safeIds.cloudflareAccountId}/workers/subdomain`,
    ]);
    const missing = answer(404, {
      success: false,
      errors: [{ code: 10007, message: "This account has no subdomain" }],
    });
    await expect(assertWorkersDevSubdomain(config, "token", missing.request)).rejects.toThrow(
      `workers.dev subdomain unavailable (workers/subdomain, HTTP 404: 10007 This account has no subdomain); Wrangler publishes a Worker that defines Workflows only on an account with one. Register it at https://dash.cloudflare.com/${config.safeIds.cloudflareAccountId}/workers/onboarding`,
    );
    const refused = answer(403, { success: false, errors: [{ code: 10000, message: "Auth" }] });
    await expect(assertWorkersDevSubdomain(config, "token", refused.request)).rejects.toThrow(
      /HTTP 403: 10000 Auth\); .* or grant the token Workers Scripts/u,
    );
  });
});

describe("restricted database roles", () => {
  const generated = () =>
    Array.from({ length: 2 }, () => crypto.randomUUID())
      .join("")
      .replaceAll("-", "");
  const credentials = (config: { resources: { database: { roles: Record<string, string> } } }) => ({
    roles: Object.fromEntries(
      Object.entries(config.resources.database.roles).map(([key, name]) => [
        key,
        { name, password: generated() },
      ]),
    ),
  });

  it("owns only the migration role as a Neon API role, and plan review refuses deleting any role at every stage", async () => {
    const config = await readJson(root, hosted("staging"));
    const owned = resourceAddresses(config);
    expect([...owned].filter((address) => address.startsWith("neon_role."))).toEqual([
      'neon_role.database["migrations"]',
    ]);
    for (const key of [...restrictedRoleKeys, "mcpSecrets", "researchExecutor"]) {
      expect(owned.has(`random_password.database["${key}"]`)).toBe(true);
      // A state holding a restricted API role is outside the owned addresses.
      expect(owned.has(`neon_role.database["${key}"]`)).toBe(false);
    }
    const review =
      (address: string, actions: string[], action_reason?: string, stage = "provision") =>
      () =>
        verifyPlan(
          { resource_changes: [{ address, action_reason, change: { actions } }] },
          config,
          stage,
          false,
        );
    for (const stage of ["provision", "bindings", "routing"]) {
      expect(
        review('neon_role.database["runtime"]', ["delete"], "delete_because_each_key", stage),
      ).toThrow(/undeclared infrastructure resource/u);
      expect(
        review('neon_role.database["migrations"]', ["delete"], "delete_because_each_key", stage),
      ).toThrow(/destructive infrastructure plan refused/u);
    }
    expect(review("neon_project.world[0]", ["forget"])).toThrow(
      /unreviewed infrastructure plan action/u,
    );
    expect(review('random_password.database["support"]', ["create"])).not.toThrow();
  });

  it("plan review deletes a world's old zone rulesets only in routing and never creates or changes one", async () => {
    const config = await readJson(root, hosted("staging"));
    const review = (address: string, actions: string[], stage: string) => () =>
      verifyPlan({ resource_changes: [{ address, change: { actions } }] }, config, stage, false);
    for (const address of ["cloudflare_ruleset.rate_limit[0]", "cloudflare_ruleset.waf[0]"]) {
      expect(review(address, ["delete"], "routing")).not.toThrow();
      for (const stage of ["provision", "bindings", "routing"]) {
        expect(review(address, ["no-op"], stage)).not.toThrow();
        expect(review(address, ["create"], stage)).toThrow(/zone ruleset creation or change/u);
        expect(review(address, ["update"], stage)).toThrow(/zone ruleset creation or change/u);
        expect(review(address, ["delete", "create"], stage)).toThrow(/destructive/u);
      }
      for (const stage of ["provision", "bindings"])
        expect(review(address, ["delete"], stage)).toThrow(/destructive/u);
    }
    expect(review("cloudflare_dns_record.runtime[0]", ["delete"], "routing")).toThrow(
      /destructive/u,
    );
  });

  it("refuses to restore a pre-migration backup into a migrated environment, its state present or lost", async () => {
    const state = (type: string, keys: string[]) =>
      JSON.stringify({
        resources: [
          { type, name: "database", instances: keys.map((index_key) => ({ index_key })) },
        ],
      });
    const pre = state("neon_role", ["migrations", "runtime"]);
    const post = state("random_password", ["runtime", "support"]);
    expect(restoresRetiredRoles([post], pre)).toBe(true);
    expect(restoresRetiredRoles([post], state("neon_role", ["migrations"]))).toBe(false);
    expect(restoresRetiredRoles([pre], pre)).toBe(false);
    // An in-memory state bucket with the given objects.
    const bucket = (objects: Record<string, string>) => {
      const held = new Map(Object.entries(objects));
      return {
        bucket: "clockgrove-staging-state",
        held,
        get: async (key: string) => held.get(key) ?? null,
        read: async (key: string) => (held.has(key) ? { body: held.get(key), etag: "e" } : null),
        create: async (key: string, body: string) => {
          if (held.has(key)) throw new Error("exists");
          held.set(key, body);
        },
        replace: async (key: string, body: string) => {
          held.set(key, body);
        },
        delete: async (key: string) => {
          held.delete(key);
        },
        list: async (prefix: string) =>
          [...held.keys()].filter((key) => key.startsWith(prefix)).sort(),
      };
    };
    const backup = (name: string) => stagingKey(`backups/${name}.tfstate`);
    const backups = {
      [backup("2026-11-09T10-00-00-000Z-provision-pre")]: pre,
      [backup("2026-11-10T10-00-00-000Z-provision-post")]: post,
    };
    const refusal = /predates the SQL-created database roles/u;
    // Lost state: the newer backup shows the environment migrated.
    const lost = bucket(backups);
    await expect(
      restore(lost, staging, backup("2026-11-09T10-00-00-000Z-provision-pre")),
    ).rejects.toThrow(refusal);
    expect(lost.held.has(stagingKey("terraform.tfstate"))).toBe(false);
    expect(lost.held.has(stagingKey("terraform.tfstate.tflock"))).toBe(false);
    await expect(
      restore(lost, staging, backup("2026-11-10T10-00-00-000Z-provision-post")),
    ).resolves.toMatch(/^restored/u);
    // Present state that holds the passwords.
    const present = bucket({ ...backups, [stagingKey("terraform.tfstate")]: post });
    await expect(
      restore(present, staging, backup("2026-11-09T10-00-00-000Z-provision-pre"), {
        replace: true,
      }),
    ).rejects.toThrow(refusal);
    // An environment that never migrated restores its own backups.
    const never = bucket({ [backup("2026-11-09T10-00-00-000Z-provision-pre")]: pre });
    await expect(
      restore(never, staging, backup("2026-11-09T10-00-00-000Z-provision-pre")),
    ).resolves.toMatch(/^restored/u);
  });

  it("forgets retired login passwords at provision and omits it from Worker secrets", async () => {
    for (const environment of ["development", "staging"]) {
      const config = await readJson(root, hosted(environment));
      expect(config.resources.database.roles).not.toHaveProperty("guestAdmission");
      const prior = structuredClone(config);
      prior.resources.database.roles.guestAdmission = "clockgrove_guest_admission";
      expect(fixtureSchema.safeParse(prior).success).toBe(false);
      for (const key of ["guestAdmission", "worldAuthorization"]) {
        const address = `random_password.database["${key}"]`;
        const review = (stage: string, actions: string[]) =>
          verifyPlan({ resource_changes: [{ address, change: { actions } }] }, config, stage, true);
        for (const stage of ["provision", "bindings", "routing"]) {
          expect(retainRetiredResources([{ address }], stage)).toEqual([]);
          expect(() => review(stage, ["create"])).toThrow();
          expect(() => review(stage, ["delete", "create"])).toThrow();
        }
        expect(() => review("provision", ["delete"])).not.toThrow();
        expect(() => review("bindings", ["delete"])).toThrow();
        expect(() => review("routing", ["delete"])).toThrow();
      }
      const connections = roleConnections(
        {
          ...credentials(config),
          project_id: "test",
          branch_id: "branch",
          host: "db.example.test",
          database: config.resources.database.database,
        },
        config,
      );
      expect(connections).not.toHaveProperty("GUEST_ADMISSION_DATABASE_URL");
      expect(
        workerSecrets("s".repeat(32), connections, undefined, undefined, environment === "staging"),
      ).not.toHaveProperty("GUEST_ADMISSION_DATABASE_URL");
    }
  });

  it("recovers the migration connection after an interrupted provision without root outputs", async () => {
    const config = await readJson(root, hosted("staging"));
    const branch = { project_id: "project", branch_id: "branch" };
    const prefix = generated();
    const role = { ...branch, name: "clockgrove_migrator", password: `${prefix}/b` };
    const resources = [
      {
        address: "neon_project.world[0]",
        values: { id: "project", branch: { id: "branch", endpoint: { host: "db.example.test" } } },
      },
      { address: 'neon_role.database["migrations"]', values: role },
      {
        address: "neon_database.world[0]",
        values: { ...branch, name: config.resources.database.database, owner_name: role.name },
      },
    ];
    const state = { values: { root_module: { resources } } };
    const connections = roleConnections(priorDatabaseCredentials(state), config, {
      migrationsOnly: true,
    });
    expect(Object.keys(connections)).toEqual(["MIGRATION_DATABASE_URL"]);
    expect(new URL(String(connections.MIGRATION_DATABASE_URL))).toMatchObject({
      protocol: "postgresql:",
      username: "clockgrove_migrator",
      password: `${prefix}%2Fb`,
      host: "db.example.test:5432",
      pathname: "/clockgrove-clockgrove-test-world--staging--world",
      search: "?sslmode=verify-full",
      hash: "",
    });
    role.branch_id = "another";
    expect(() => priorDatabaseCredentials(state)).toThrow("owned database identity missing");
  });

  it("publishes dedicated direct TLS provider and executor logins only to the staging world Worker", async () => {
    const config = await readJson(root, hosted("staging"));
    expect(config.resources.database.roles.mcpSecrets).toBe("clockgrove_mcp_secrets");
    const owned = {
      ...credentials(config),
      project_id: "test",
      branch_id: "branch",
      host: "db.example.test",
      database: config.resources.database.database,
    };
    const connections = roleConnections(owned, config);
    const secrets = workerSecrets("s".repeat(32), connections, undefined, undefined, true);
    const provider = new URL(String(secrets.MCP_SECRETS_DATABASE_URL));
    expect(provider).toMatchObject({
      protocol: "postgresql:",
      username: "clockgrove_mcp_secrets",
      password: owned.roles.mcpSecrets.password,
      host: "db.example.test:5432",
      pathname: `/${owned.database}`,
      search: "?sslmode=verify-full",
      hash: "",
    });
    const executor = new URL(String(secrets.RESEARCH_EXECUTOR_DATABASE_URL));
    expect(executor).toMatchObject({
      protocol: "postgresql:",
      username: "clockgrove_research_executor",
      password: owned.roles.researchExecutor.password,
      host: "db.example.test:5432",
      pathname: `/${owned.database}`,
      search: "?sslmode=verify-full",
      hash: "",
    });
    expect(secrets).not.toHaveProperty("MIGRATION_DATABASE_URL");
    expect(() =>
      workerSecrets(
        "s".repeat(32),
        { ...connections, MCP_SECRETS_DATABASE_URL: undefined },
        undefined,
        undefined,
        true,
      ),
    ).toThrow(/missing MCP provider/u);
    expect(() =>
      workerSecrets(
        "s".repeat(32),
        { ...connections, RESEARCH_EXECUTOR_DATABASE_URL: undefined },
        undefined,
        undefined,
        true,
      ),
    ).toThrow(/missing research executor/u);
    delete config.resources.database.roles.researchExecutor;
    expect(fixtureSchema.safeParse(config).success).toBe(false);
    const development = await readJson(root, hosted("development"));
    expect(resourceAddresses(development).has('random_password.database["mcpSecrets"]')).toBe(
      false,
    );
    expect(resourceAddresses(development).has('random_password.database["researchExecutor"]')).toBe(
      false,
    );
    development.resources.database.roles.mcpSecrets = "clockgrove_mcp_secrets";
    expect(fixtureSchema.safeParse(development).success).toBe(false);
    development.resources.database.roles.researchExecutor = "clockgrove_research_executor";
    expect(fixtureSchema.safeParse(development).success).toBe(false);
  });

  it("hands psql only letter-and-digit passwords, on standard input, and reports checks by name", async () => {
    const config = await readJson(root, hosted("staging"));
    const passwords = restrictedRolePasswords(credentials(config), config);
    expect(Object.keys(passwords)).toEqual([
      ...restrictedRoleKeys,
      "mcpSecrets",
      "researchExecutor",
    ]);
    const input = await deploymentRolesInput(passwords);
    expect(input.split("\n").slice(0, Object.keys(passwords).length)).toEqual(
      Object.keys(passwords).map((key) => `\\set password_${key} '${passwords[key]}'`),
    );
    expect(input).not.toContain("password_worldAuthorization");
    expect(input).not.toContain("password_guestAdmission");
    for (const unsafe of [`${generated()}'`, `${generated()}\n\\! id`, generated().slice(0, 20)])
      await expect(deploymentRolesInput({ ...passwords, backup: unsafe })).rejects.toThrow(
        /backup role password/u,
      );
    const renamed = credentials(config);
    renamed.roles.support.name = "clockgrove_migrator";
    expect(() => restrictedRolePasswords(renamed, config)).toThrow(/support role credential/u);
    expect(
      roleCheckFailures(
        "psql:<stdin>:12: ERROR:  clockgrove role check: clockgrove_support is a member of neon_superuser\nCONTEXT:  PL/pgSQL function inline_code_block line 18 at RAISE\n",
      ),
    ).toBe("clockgrove_support is a member of neon_superuser");
    // Without a named check, PostgreSQL's own first error lines are kept, token-length text redacted.
    const leaked = generated();
    const said = roleCheckFailures(
      `psql:<stdin>:3: ERROR:  syntax error at or near "${leaked}"\nLINE 1: ${leaked}\n`,
    );
    expect(said).toBe('syntax error at or near "<redacted>"');
    expect(said).not.toContain(leaked);
    expect(
      roleCheckFailures(
        "psql:<stdin>:40: ERROR:  permission denied to create role\nDETAIL:  Only roles with the CREATEROLE attribute may create roles.\n",
      ),
    ).toBe("permission denied to create role");
    // psql's own client-side errors (connection, TLS, meta-commands) are named too.
    expect(
      roleCheckFailures(
        'psql: error: connection to server at "ep-x.neon.tech" (1.2.3.4), port 5432 failed: root certificate file "/home/runner/.postgresql/root.crt" does not exist\n',
      ),
    ).toContain("root certificate file");
    expect(roleCheckFailures("psql:<stdin>:7: error: \\bind: missing parameter\n")).toContain(
      "bind",
    );
    // The migration script's own thrown errors are named too.
    expect(
      roleCheckFailures(
        "node:internal/process 12\nError: available pgvector extension must be pgvector 1.0.x, or 0.8.6 or later in 0.8; found 0.8.5\n    at assertSupportedPgvectorVersion (lib.mjs:458:11)\n",
      ),
    ).toBe(
      "available pgvector extension must be pgvector 1.0.x, or 0.8.6 or later in 0.8; found 0.8.5",
    );
  });

  it("waits a bounded time for Neon's operations, retries one 5xx, and names what failed or never finished", async () => {
    const replies = (...answers: (string[] | number)[]) => {
      const requests: string[] = [];
      const request = async (url: string) => {
        requests.push(url);
        const answer = (answers.length > 1 ? answers.shift() : answers[0]) ?? [];
        if (typeof answer === "number") return new Response("{}", { status: answer });
        return new Response(
          JSON.stringify({
            operations: answer.map((status) => ({
              action: "apply_config",
              status,
              created_at: "2026-11-10T00:01:00Z",
            })),
          }),
        );
      };
      return { request, requests };
    };
    let clock = 0;
    const sleeps: number[] = [];
    const timing = {
      since: Date.parse("2026-11-10T00:00:00Z"),
      now: () => clock,
      sleep: async (seconds: number) => {
        sleeps.push(seconds);
        clock += seconds * 1000;
      },
    };
    const settled = replies(["running", "finished"], 503, ["finished"]);
    await awaitNeonOperations("project-1", "token", { ...timing, request: settled.request });
    expect(settled.requests).toEqual(
      Array(3).fill("https://console.neon.tech/api/v2/projects/project-1/operations?limit=50"),
    );
    expect(sleeps).toEqual([5, 5]);
    const stuck = replies(["scheduling"]);
    await expect(
      awaitNeonOperations("project-1", "token", { ...timing, request: stuck.request }),
    ).rejects.toThrow("still in progress after 180 s: apply_config (scheduling)");
    expect(stuck.requests).toHaveLength(37);
    await expect(
      awaitNeonOperations("project-1", "token", { ...timing, request: replies(503, 502).request }),
    ).rejects.toThrow(/Neon operation listing unavailable \(HTTP 502/u);
    await expect(
      awaitNeonOperations("project-1", "token", {
        ...timing,
        request: replies(["finished", "failed"]).request,
      }),
    ).rejects.toThrow("Neon operations of this deploy did not succeed: apply_config (failed)");
    // A failure from before this deploy is not its own.
    await expect(
      awaitNeonOperations("project-1", "token", {
        ...timing,
        since: Date.parse("2026-11-10T00:02:00Z"),
        request: replies(["cancelled"]).request,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("state bucket access", () => {
  it("signs requests as AWS Signature Version 4 does", () => {
    // AWS's published GetObject example (Amazon S3 API reference, "Signature Calculations").
    const headers = {
      host: "examplebucket.s3.amazonaws.com",
      range: "bytes=0-9",
      "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "x-amz-date": "20130524T000000Z",
    };
    expect(
      signV4({
        method: "GET",
        url: "https://examplebucket.s3.amazonaws.com/test.txt",
        headers,
        payloadHash: headers["x-amz-content-sha256"],
        // AWS's documented example credentials, split so the secret scan does not flag them.
        credentials: {
          accessKeyId: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
          secretAccessKey: ["wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"].join(""),
        },
        region: "us-east-1",
        service: "s3",
      }),
    ).toMatch(/Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/u);
  });

  it("names a held lock by object, holder's user name and age, never the host", () => {
    const lock = {
      id: "6c2fddfa-6ce2-5a65-e602-8837ac0179a3",
      operation: "OperationTypeApply",
      who: "runner@fv-az1",
      created: "2026-11-09T20:00:00Z",
    };
    expect(
      describeLock(
        staging,
        { bucket: "clockgrove-staging-state" },
        lock,
        new Date("2026-11-09T21:30:00Z"),
      ),
    ).toBe(
      "state lock clockgrove-staging-state/clockgrove-test-world/staging/terraform.tfstate.tflock held by runner (OperationTypeApply) for 90 min (since 2026-11-09T20:00:00Z), lock ID 6c2fddfa-6ce2-5a65-e602-8837ac0179a3",
    );
  });

  it("takes only a plain backup file name under the environment's backups prefix", () => {
    expect(
      isBackupKey(
        staging,
        "clockgrove-test-world/staging/backups/2026-11-09T20-00-00-000Z-provision-0123456789ab.tfstate",
      ),
    ).toBe(true);
    for (const key of [
      "clockgrove-test-world/staging/backups/../../development/backups/x.tfstate",
      "clockgrove-test-world/staging/backups/%2e%2e/%2E%2E/development/backups/x.tfstate",
      "clockgrove-test-world/staging/backups/..\\..\\development\\backups\\x.tfstate",
      "clockgrove-test-world/staging/backups/.\t./x.tfstate",
      "clockgrove-test-world/staging/backups/..",
      "clockgrove-test-world/staging/terraform.tfstate",
      "clockgrove-test-world/development/backups/x.tfstate",
      "other-world/staging/backups/2026-11-09T20-00-00-000Z-provision-0123456789ab.tfstate",
      "staging/backups/2026-11-09T20-00-00-000Z-provision-0123456789ab.tfstate",
      "clockgrove-test-world/staging/backups/nested/x.tfstate",
      undefined,
    ])
      expect(isBackupKey(staging, key)).toBe(false);
  });
});

describe("deploy diagnostics", () => {
  const diagnostic = (detail: string) =>
    JSON.stringify({
      type: "diagnostic",
      diagnostic: {
        severity: "error",
        summary: "Client Error",
        detail,
        address: "neon_project.world[0]",
      },
    });

  it("names the resource, the codes and the provider's message", () => {
    expect(
      tofuDiagnostics(
        diagnostic("Unable to create project, got error: status 400: not allowed on the free plan"),
      ),
    ).toBe(
      "Client Error at neon_project.world[0] (codes 400): status 400: not allowed on the free plan",
    );
    expect(tofuDiagnostics('{"type":"apply_start"}\nnot json')).toBe("");
  });

  it("never prints credential-shaped text from a detail", () => {
    // Built at run time so the repository's secret scan never sees a credential-shaped literal.
    const long = "Q".repeat(30);
    const short = ["hun", "ter2"].join("");
    const url = ["postgres://role:", long, "@host/db"].join("");
    const said = providerMessage(`got error: ${url} token=${short} password: ${short} ${long}`);
    for (const secret of [long, short]) expect(said).not.toContain(secret);
  });

  it("names why world provisioning failed without its detail", () => {
    // Built at run time so the repository's secret scan never sees a credential-shaped literal.
    const url = ["postgres://u", ":p", "@h"].join("");
    const refusal = Object.assign(new Error("the pack does not build: pack_invalid"), {
      name: "WorldRefusal",
    });
    expect(worldFailureReason(refusal)).toBe("the pack does not build: pack_invalid");
    const unique = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
      constraint: "identity_links_external_identity_id_key",
      detail: "Key (external_identity_id)=(identity-secret-subject) already exists.",
    });
    expect(worldFailureReason(unique)).toBe(
      "PostgreSQL SQLSTATE 23505 (identity_links_external_identity_id_key)",
    );
    class ProvisioningCaseFailedError extends Error {
      override name = "ProvisioningCaseFailedError";
    }
    expect(worldFailureReason(new ProvisioningCaseFailedError(`case-x: ${url}`))).toBe(
      "ProvisioningCaseFailedError",
    );
    expect(worldFailureReason(url)).toBe("unknown error");
  });
});

describe("trusted issuer keys", () => {
  const shared = { kind: "shared-key", issuer: "https://game.example.test" };
  const oidc = { kind: "oidc", issuer: "https://idp.example.test" };
  // Built at run time so the repository's secret scan never sees a key-shaped literal.
  const key = "k".repeat(43);

  it("stops a deploy whose shared-key issuer has no key, naming the issuer and not the key", () => {
    expect(() => trustedIssuerKeys([shared], undefined)).toThrow(/required for a shared-key/u);
    expect(() => trustedIssuerKeys([shared], "")).toThrow(/required for a shared-key/u);
    expect(() => trustedIssuerKeys([shared], "not json")).toThrow(/not a JSON object/u);
    expect(() => trustedIssuerKeys([shared, oidc], JSON.stringify({ [oidc.issuer]: key }))).toThrow(
      /no key for the shared-key issuer https:\/\/game\.example\.test/u,
    );
  });

  it("stops a deploy whose shared key the runtime would refuse: short or not base64url", () => {
    for (const bad of ["k".repeat(42), `${"k".repeat(42)}+`, `${"k".repeat(43)}=`])
      expect(() => trustedIssuerKeys([shared], JSON.stringify({ [shared.issuer]: bad }))).toThrow(
        /key for https:\/\/game\.example\.test that is not base64url of at least 32 bytes/u,
      );
  });

  it("publishes the keys when every shared-key issuer has one, and nothing when none is trusted", () => {
    const keys = JSON.stringify({ [shared.issuer]: key });
    expect(trustedIssuerKeys([shared, oidc], keys)).toBe(keys);
    expect(trustedIssuerKeys([oidc], undefined)).toBeUndefined();
    expect(trustedIssuerKeys([], "")).toBeUndefined();
  });

  it("publishes the staging issuer keys with the Worker and removes the secret file on failure", async () => {
    const staging = await readJson(root, hosted("staging"));
    const issuers = staging.authentication.trustedIssuers;
    const keys = JSON.stringify({ [staging.authentication.testOwner.issuer]: key });
    const url = (host: string) => `postgresql://${host}.example.test/world`;
    const secrets = workerSecrets(
      "s".repeat(32),
      {
        MANAGEMENT_DATABASE_URL: url("management"),
      },
      trustedIssuerKeys(issuers, keys),
      undefined,
    );
    const work = await mkdtemp(path.join(tmpdir(), "clockgrove-worker-upload-"));
    const config = path.join(work, "wrangler.json");
    const secretFile = path.join(work, "worker-secrets.json");
    let publications = 0;
    try {
      for (const failure of [false, true]) {
        const publication = publishWorker(
          async (phase: string, executable: string, args: string[]) => {
            publications++;
            expect(phase).toBe("Wrangler Worker publication");
            expect(executable).toBe("wrangler");
            expect(args).toEqual([
              "deploy",
              "--config",
              config,
              "--no-bundle",
              "--secrets-file",
              secretFile,
            ]);
            expect((await stat(secretFile)).mode & 0o777).toBe(0o600);
            expect(JSON.parse(await readFile(secretFile, "utf8"))).toEqual({
              ...secrets,
              TRUSTED_ISSUER_KEYS: keys,
            });
            if (failure) throw new Error("provider refused publication");
          },
          "wrangler",
          config,
          secrets,
        );
        if (failure) await expect(publication).rejects.toThrow("provider refused publication");
        else await publication;
        await expect(stat(secretFile)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(publications).toBe(2);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe("artifact keyring", () => {
  // Built at run time so the repository's secret scan never sees a key-shaped literal.
  const key = "k".repeat(43);
  const other = "q".repeat(43);
  const ring = (fields: Record<string, unknown>) =>
    JSON.stringify({
      version: 1,
      current: "kek-a",
      keys: { "kek-a": key, "kek-b": other },
      ...fields,
    });

  it("publishes a keyring the runtime accepts with the other Worker secrets, and stops a deploy without one", () => {
    const valid = ring({ current: "kek-b" });
    const signing = "s".repeat(32);
    const url = (host: string) => `postgres://${host}.example.test/db`;
    const connections = {
      MANAGEMENT_DATABASE_URL: url("management"),
    };
    expect(workerSecrets(signing, connections, undefined, artifactKeyring(valid))).toEqual({
      RUNTIME_SIGNING_SECRET: signing,
      ...connections,
      ARTIFACT_KEYRING: valid,
    });
    for (const blank of [undefined, "", "  "])
      expect(() => artifactKeyring(blank)).toThrow(/^missing ARTIFACT_KEYRING/u);
  });

  it("stops a deploy whose keyring the runtime would refuse, naming the rule and never a key or key ID", () => {
    const cases: [string, RegExp][] = [
      [`not json ${key}`, /^ARTIFACT_KEYRING is not JSON$/u],
      [ring({ extra: key }), /^ARTIFACT_KEYRING must have exactly version, current and keys$/u],
      [ring({ version: 2 }), /^ARTIFACT_KEYRING version must be 1$/u],
      [ring({ keys: [key] }), /^ARTIFACT_KEYRING keys must be an object$/u],
      [
        ring({ keys: { Bad_ID: key }, current: "Bad_ID" }),
        /^ARTIFACT_KEYRING has a key ID that does not match \^\[a-z0-9-\]\{1,64\}\$$/u,
      ],
      [
        ring({ keys: { "kek-a": "k".repeat(42) } }),
        /^ARTIFACT_KEYRING has a key that is not 32 bytes of unpadded base64url$/u,
      ],
      [
        ring({ keys: { "kek-a": `${"k".repeat(42)}=` } }),
        /^ARTIFACT_KEYRING has a key that is not 32 bytes of unpadded base64url$/u,
      ],
      [ring({ current: "kek-missing" }), /^ARTIFACT_KEYRING current does not name a key in keys$/u],
    ];
    for (const [value, message] of cases) {
      let thrown: unknown;
      try {
        artifactKeyring(value);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      const said = (thrown as Error).message;
      expect(said).toMatch(message);
      for (const secret of [key, other, "k".repeat(42), "kek-a", "kek-b", "kek-missing", "Bad_ID"])
        expect(said).not.toContain(secret);
    }
  });
});

describe("provision retry", () => {
  type Phase = {
    command: string[];
    status: string;
    attempt?: number;
    reason?: string;
    exitCode?: number | null;
    signal?: string | null;
    errorCode?: string | null;
  };
  type Reply = { status: number | null; signal?: string; stdout: string };
  const refusal = (address?: string) =>
    JSON.stringify({
      type: "diagnostic",
      diagnostic: {
        severity: "error",
        summary: "Client Error",
        detail:
          '{"code":"","message":"project already has running conflicting operations, scheduling of new ones is prohibited"}',
        ...(address ? { address } : {}),
      },
    });
  const locked = refusal('neon_role.database["migrations"]');
  const change = (address: string, action: string) => ({ address, change: { actions: [action] } });
  const create = change('neon_role.database["migrations"]', "create");
  let work = "";
  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "clockgrove-provision-"));
  });
  afterAll(() => rm(work, { recursive: true, force: true }));
  // Runs one provision stage against a stubbed `tofu`: each apply answers from `applies` in turn,
  // each review shows the next of `plans` (the last one repeats). `options` replaces the retry hook.
  // With `stuck`, applies run that executable (for real, unless refused) with those phase options.
  async function provision(
    applies: Reply[],
    plans: object[] = [{ resource_changes: [create] }],
    options: object = {},
    stuck?: { executable: string; options: object },
  ) {
    const config = await readJson(root, hosted("staging"));
    const result = { phases: [] as Phase[] };
    const calls: string[][] = [];
    const sleeps: number[] = [];
    const retries: number[] = [];
    const run = (_tofu: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "apply") return applies.shift();
      if (args[0] === "show")
        return { status: 0, stdout: JSON.stringify(plans.length > 1 ? plans.shift() : plans[0]) };
      return { status: 0, stdout: "" };
    };
    const outcome = applyStage("provision", {
      work,
      planArgs: ["-var=activation_stage=provision"],
      phase: (name: string, executable: string, args: string[], phaseOptions: object) =>
        recordDeploymentPhase(
          result,
          { commit: "a".repeat(40), tree: "b".repeat(40) },
          name,
          args[0] === "apply" && stuck ? stuck.executable : executable,
          args,
          args[0] === "apply" && stuck
            ? { ...phaseOptions, ...stuck.options }
            : { ...phaseOptions, run },
        ),
      review: (plan: object) => verifyPlan(plan, config, "provision", false),
      retry: provisionRetry,
      beforeRetry: async (attempt: number) => {
        retries.push(attempt);
      },
      sleep: async (seconds: number) => {
        sleeps.push(seconds);
      },
      ...options,
    }).then(
      () => "passed",
      (error: Error) => error.message,
    );
    return { outcome: await outcome, result, calls, sleeps, retries };
  }
  const applies = (calls: string[][]) => calls.filter((args) => args[0] === "apply");
  const steps = (phases: Phase[]) =>
    phases.map(({ command, status, attempt }) => `${command[0]} ${attempt ?? 1} ${status}`);

  it("re-plans, re-reviews and applies a new plan after a Neon lock, and the retry decides", async () => {
    const run = await provision([
      { status: 1, stdout: locked },
      { status: 0, stdout: "" },
    ]);
    expect(run.outcome).toBe("passed");
    expect(steps(run.result.phases)).toEqual([
      "OpenTofu provision plan 1 passed",
      "OpenTofu provision review 1 passed",
      "OpenTofu provision apply 1 unknown",
      "OpenTofu provision plan 2 passed",
      "OpenTofu provision review 2 passed",
      "OpenTofu provision apply 2 passed",
    ]);
    expect(new Set(applies(run.calls).map((args) => args.at(-1))).size).toBe(2);
    expect(run.sleeps).toEqual([15]);
    expect(run.retries).toEqual([2]);
    expect(outstandingPhases(run.result.phases).every(({ status }) => status === "passed")).toBe(
      true,
    );
  });

  it("stops after the last try with its diagnostics, its effect still unknown", async () => {
    const run = await provision(Array.from({ length: 5 }, () => ({ status: 1, stdout: locked })));
    expect(run.outcome).toMatch(
      /^OpenTofu provision apply \(attempt 4\) failed; Client Error at neon_role\.database\["migrations"\]: project already has running conflicting operations/u,
    );
    expect(applies(run.calls)).toHaveLength(4);
    expect(run.sleeps).toEqual([15, 30, 60]);
    expect(failedDeploymentStatus(run.result.phases, true)).toBe("unknown");
  });

  it("does not retry a non-Neon error, an interrupted apply, a failed project create or a plan that turned destructive", async () => {
    for (const reply of [
      { status: 1, stdout: refusal("cloudflare_queue.runtime") },
      { status: 1, stdout: refusal() },
      { status: null, signal: "SIGTERM", stdout: locked },
    ]) {
      const run = await provision([reply, { status: 0, stdout: "" }]);
      expect(run.outcome).toMatch(/^OpenTofu provision apply failed/u);
      expect(applies(run.calls)).toHaveLength(1);
    }
    // Neon may hold a project whose create failed; a retry could make a second one.
    const project = "neon_project.world[0]";
    const created = await provision(
      [
        { status: 1, stdout: refusal(project) },
        { status: 0, stdout: "" },
      ],
      [{ resource_changes: [change(project, "create"), create] }],
    );
    expect(applies(created.calls)).toHaveLength(1);
    const updated = await provision(
      [
        { status: 1, stdout: refusal(project) },
        { status: 0, stdout: "" },
      ],
      [{ resource_changes: [change(project, "update"), create] }],
    );
    expect(updated.outcome).toBe("passed");
    const destroy = change('neon_role.database["migrations"]', "delete");
    const run = await provision(
      [{ status: 1, stdout: locked }],
      [{ resource_changes: [create] }, { resource_changes: [destroy] }],
    );
    expect(run.outcome).toBe("destructive infrastructure plan refused");
    expect(applies(run.calls)).toHaveLength(1);
  });

  it("checks the lock and lost state before a retry, as the deploy wires it", async () => {
    // A state bucket holding nothing but, when `held`, the lock object.
    const store = (held: boolean) => ({
      bucket: "clockgrove-staging-state",
      read: async (key: string) =>
        held && key.endsWith(".tflock")
          ? { body: Buffer.from('{"ID":"lock-1","Who":"runner@host"}'), etag: "e" }
          : null,
    });
    const reads: number[] = [];
    const readInventory = async (attempt: number) => {
      reads.push(attempt);
    };
    const failThenPass = () => [
      { status: 1, stdout: locked },
      { status: 0, stdout: "" },
    ];
    const free = await provision(failThenPass(), undefined, {
      ...provisionOptions(store(false), staging, readInventory),
    });
    expect(free.outcome).toBe("passed");
    expect(applies(free.calls)[0]).toContain("-parallelism=1");
    expect(reads).toEqual([2]);
    const migrations = { command: ["database migrations"], status: "failed" };
    expect(failedDeploymentStatus([...free.result.phases, migrations], true)).toBe("failed");
    const held = await provision(failThenPass(), undefined, {
      ...provisionOptions(store(true), staging, readInventory),
    });
    expect(held.outcome).toMatch(
      /^state lock clockgrove-staging-state\/clockgrove-test-world\/staging\/terraform/u,
    );
    expect(reads).toEqual([2]);
    expect(failedDeploymentStatus(held.result.phases, true)).toBe("unknown");
  });

  it("stops a tofu that never returns: SIGINT first, SIGKILL after the grace, unknown, no retry", async () => {
    // A stub `tofu` that logs each SIGINT and, unless told to exit on one, never returns, as the
    // Neon provider does while it polls a failed operation.
    const stub = path.join(work, "tofu-stub.cjs");
    const log = path.join(work, "signals.log");
    await writeFile(
      stub,
      [
        "#!/usr/bin/env node",
        'const { appendFileSync } = require("node:fs");',
        'process.on("SIGINT", () => {',
        '  appendFileSync(process.env.STUB_LOG, "SIGINT\\n");',
        '  if (process.env.STUB_EXIT_ON_INT === "1") process.exit(1);',
        "});",
        "setInterval(() => {}, 1000);",
        'process.stdout.write("ready\\n");',
      ].join("\n"),
    );
    await chmod(stub, 0o755);
    const stuck = async (exitOnInterrupt: boolean) => {
      await rm(log, { force: true });
      const run = await provision(
        [],
        undefined,
        {},
        {
          executable: stub,
          options: {
            timeoutMs: 800,
            killGraceMs: 600,
            cwd: work,
            env: { ...process.env, STUB_LOG: log, STUB_EXIT_ON_INT: exitOnInterrupt ? "1" : "0" },
          },
        },
      );
      const signals = (await readFile(log, "utf8").catch(() => "")).trim().split("\n");
      return { ...run, signals, apply: run.result.phases.at(-1) as Phase };
    };
    const killed = await stuck(false);
    expect(killed.outcome).toMatch(
      /^OpenTofu provision apply stopped: no result within 1 s; interrupted with SIGINT, then killed after the grace; the state lock may be held; sensitive command output withheld$/u,
    );
    expect(killed.signals).toEqual(["SIGINT"]);
    expect(killed.apply).toMatchObject({
      status: "unknown",
      reason: "timeout",
      errorCode: "ETIMEDOUT",
      signal: "SIGKILL",
      exitCode: null,
    });
    expect(killed.sleeps).toEqual([]);
    expect(killed.retries).toEqual([]);
    expect(steps(killed.result.phases)).toEqual([
      "OpenTofu provision plan 1 passed",
      "OpenTofu provision review 1 passed",
      "OpenTofu provision apply 1 unknown",
    ]);
    expect(failedDeploymentStatus(killed.result.phases, true)).toBe("unknown");
    expect(() =>
      assertDeploymentOutcome({ status: "unknown", phases: killed.result.phases }),
    ).not.toThrow();
    // With providers that honour its stop, OpenTofu saves state, releases the lock and exits.
    const graceful = await stuck(true);
    expect(graceful.outcome).toMatch(/interrupted with SIGINT, exited within the grace;/u);
    expect(graceful.signals).toEqual(["SIGINT"]);
    expect(graceful.apply).toMatchObject({
      status: "unknown",
      reason: "timeout",
      errorCode: "ETIMEDOUT",
      signal: null,
      exitCode: 1,
    });
    expect(graceful.retries).toEqual([]);
  });

  it("bounds each tofu call inside the deploy's budget and starts no apply it would cut short", () => {
    const { applySeconds, callSeconds, floorSeconds, budgetSeconds, graceSeconds } = tofuLimits;
    expect(tofuBounds(["apply", "plan.tfplan"], 0)).toEqual({
      timeoutMs: applySeconds * 1000,
      killGraceMs: graceSeconds * 1000,
    });
    expect(tofuBounds(["plan"], 0).timeoutMs).toBe(callSeconds * 1000);
    // An apply needs its whole limit; any other call is cut to what is left, down to the floor.
    const at = (left: number) => (budgetSeconds - left) * 1000;
    expect(tofuBounds(["apply"], at(applySeconds)).timeoutMs).toBe(applySeconds * 1000);
    expect(tofuBounds(["apply"], at(applySeconds) + 1)).toEqual({
      refused: `its ${applySeconds} s limit does not fit the ${applySeconds - 1} s left of the deploy's ${budgetSeconds} s OpenTofu budget`,
    });
    expect(tofuBounds(["plan"], at(100)).timeoutMs).toBe(100_000);
    expect(tofuBounds(["show"], at(floorSeconds - 1)).refused).toMatch(/^the minimum /u);
    expect(tofuBounds(["show"], at(-5)).refused).toMatch(/does not fit the 0 s left/u);
    // The last call stops by the budget plus the grace, inside the 45-minute job with room for
    // the job's setup steps and the evidence upload.
    expect(budgetSeconds + graceSeconds).toBeLessThanOrEqual(35 * 60);
  });

  it("bounds grants, migrations and Worker publication with the shared budget and preserves timeout uncertainty", async () => {
    // Local payloads stand in for psql, the migration CLI and Wrangler; cancellation and evidence
    // use the real subprocess path. No hosted database or Cloudflare outcome is claimed.
    const commands = [
      ["reviewed database-role grants", "psql", ["--file=-"]],
      ["database migrations", "node", ["migrate.mjs"]],
      ["Wrangler Worker publication", "wrangler", ["deploy"]],
    ] as const;
    for (const [name, executable, args] of commands) {
      expect(deploymentBounds(executable, args, 0)).toEqual({
        timeoutMs: 300_000,
        killGraceMs: 120_000,
      });
      expect(deploymentBounds(executable, args, 1_700_000)).toEqual({
        timeoutMs: 100_000,
        killGraceMs: 120_000,
      });
      const refused = deploymentBounds(executable, args, 1_741_000);
      expect(refused).toEqual({
        refused:
          "the minimum 60 s limit does not fit the 59 s left of the deploy's 1800 s deploy budget",
      });
      const result = { phases: [] as Phase[] };
      await expect(
        boundedDeploymentPhase(
          result,
          { commit: "a".repeat(40), tree: "b".repeat(40) },
          name,
          process.execPath,
          ["-e", 'process.on("SIGINT", () => process.exit(0)); setInterval(() => {}, 1000)'],
          0,
          { retryable: () => true },
          // The child must start Node and trap SIGINT before the limit, then exit within the grace,
          // even when the whole suite loads the host; tighter limits SIGKILL it there.
          { ...tofuLimits, callSeconds: 2.5, graceSeconds: 2 },
        ),
      ).rejects.toMatchObject({ retryable: false });
      expect(result.phases).toHaveLength(1);
      expect(result.phases[0]).toMatchObject({
        command: [name],
        status: "unknown",
        reason: "timeout",
        errorCode: "ETIMEDOUT",
        exitCode: 0,
        signal: null,
      });
      expect(failedDeploymentStatus(result.phases, true)).toBe("unknown");
      expect(() =>
        assertDeploymentOutcome({ status: "unknown", phases: result.phases }),
      ).not.toThrow();
      expect(() => assertDeploymentOutcome({ status: "passed", phases: result.phases })).toThrow(
        "deployment effect uncertainty mismatch",
      );
      expect(() =>
        assertDeploymentOutcome({
          status: "unknown",
          phases: [...result.phases, { command: [name], status: "passed" }],
        }),
      ).toThrow("deployment continued after a time-limited phase");
      const blocked = { phases: [] as Phase[] };
      await expect(
        boundedDeploymentPhase(
          blocked,
          { commit: "a".repeat(40), tree: "b".repeat(40) },
          name,
          "must-not-exist",
          [],
          1_741_000,
        ),
      ).rejects.toThrow("not started");
      expect(blocked.phases[0]).toMatchObject({
        status: "failed",
        reason: "budget",
        exitCode: null,
        errorCode: null,
      });
    }
  });

  it("records failed migrations, which may have applied some files, as an unknown effect, and failed grants as failed", async () => {
    const result = { phases: [] as Phase[] };
    const candidate = { commit: "a".repeat(40), tree: "b".repeat(40) };
    for (const name of ["reviewed database-role grants", "database migrations"])
      await expect(
        recordDeploymentPhase(result, candidate, name, process.execPath, ["-e", "process.exit(1)"]),
      ).rejects.toThrow(`${name} failed`);
    expect(
      result.phases.map(({ command, status, exitCode }) => [command[0], status, exitCode]),
    ).toEqual([
      ["reviewed database-role grants", "failed", 1],
      ["database migrations", "unknown", 1],
    ]);
    expect(failedDeploymentStatus(result.phases.slice(0, 1), true)).toBe("failed");
    expect(failedDeploymentStatus(result.phases.slice(1), true)).toBe("unknown");
  });

  it("records a call the budget refuses as a failed phase that ends the deploy, retrying nothing", async () => {
    const { refused } = tofuBounds(["apply"], (tofuLimits.budgetSeconds - 100) * 1000);
    const run = await provision([], undefined, {}, { executable: "tofu", options: { refused } });
    expect(run.outcome).toBe(
      `OpenTofu provision apply not started: its ${tofuLimits.applySeconds} s limit does not fit the 100 s left of the deploy's ${tofuLimits.budgetSeconds} s OpenTofu budget`,
    );
    expect(run.result.phases.at(-1)).toMatchObject({
      status: "failed",
      reason: "budget",
      exitCode: null,
      signal: null,
      errorCode: null,
    });
    expect(steps(run.result.phases)).toEqual([
      "OpenTofu provision plan 1 passed",
      "OpenTofu provision review 1 passed",
      "OpenTofu provision apply 1 failed",
    ]);
    expect(run.retries).toEqual([]);
    expect(run.sleeps).toEqual([]);
    // Nothing ran, so the deploy failed with a known effect, and never passed.
    expect(failedDeploymentStatus(run.result.phases, true)).toBe("failed");
    expect(() =>
      assertDeploymentOutcome({ status: "failed", phases: run.result.phases }),
    ).not.toThrow();
    expect(() => assertDeploymentOutcome({ status: "passed", phases: run.result.phases })).toThrow(
      "deployment outcome mismatch",
    );
  });

  it("accepts only retry evidence the deploy produces", () => {
    const phase = (command: string, status: string, attempt?: number) => ({
      command: [command],
      status,
      ...(attempt ? { attempt } : {}),
    });
    const run = (attempt: number | undefined, applied: string) => [
      phase("read owned persisted resource identities", "passed", attempt),
      phase("OpenTofu provision plan", "passed", attempt),
      phase("OpenTofu provision review", "passed", attempt),
      phase("OpenTofu provision apply", applied, attempt),
    ];
    const deployment = (status: string, phases: object[]) => ({ status, phases });
    const outcome = (status: string, phases: object[]) => {
      try {
        assertDeploymentOutcome(deployment(status, phases));
        return "accepted";
      } catch (error) {
        return (error as Error).message.split("\n")[0];
      }
    };
    const retried = [...run(undefined, "unknown"), ...run(2, "passed")];
    const later = (name: string, status: string, attempt?: number) => [
      ...retried,
      phase(name, status, attempt),
    ];
    expect(outcome("passed", retried)).toBe("accepted");
    expect(outcome("failed", later("database migrations", "failed"))).toBe("accepted");
    const exhausted = [1, 2, 3, 4].flatMap((n) => run(n > 1 ? n : undefined, "unknown"));
    expect(outcome("unknown", exhausted)).toBe("accepted");
    expect(outcome("failed", exhausted)).toBe("deployment effect uncertainty mismatch");
    expect(outcome("passed", run(undefined, "unknown"))).toBe(
      "deployment effect uncertainty mismatch",
    );
    expect(
      outcome("passed", [
        ...run(undefined, "unknown"),
        phase("OpenTofu provision apply", "passed", 2),
      ]),
    ).toBe("deploy retry phases out of order");
    expect(
      outcome("passed", [
        ...run(undefined, "passed"),
        phase("Wrangler Worker publication", "unknown"),
        phase("Wrangler Worker publication", "passed", 2),
      ]),
    ).toBe("deploy retry of a phase that is never retried");
    expect(outcome("passed", later("OpenTofu bindings apply", "passed", 2))).toBe(
      "deploy retry of a phase that is never retried",
    );
    expect(outcome("passed", [...run(undefined, "passed"), ...run(2, "passed")])).toBe(
      "deploy retry without a failed provision apply before it",
    );
    const nine = [1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) =>
      run(n > 1 ? n : undefined, n < 9 ? "unknown" : "passed"),
    );
    expect(outcome("passed", nine)).toBe("deploy retry beyond its attempt limit");
    // A phase stopped at its time limit ends the deploy, unknown, with no retry after it.
    const timedOut = {
      ...phase("OpenTofu provision apply", "unknown"),
      reason: "timeout",
      errorCode: "ETIMEDOUT",
    };
    const stopped = [...run(undefined, "passed").slice(0, 3), timedOut];
    expect(outcome("unknown", stopped)).toBe("accepted");
    expect(outcome("failed", stopped)).toBe("deployment effect uncertainty mismatch");
    expect(outcome("unknown", [...stopped, ...run(2, "passed")])).toBe(
      "deployment continued after a time-limited phase",
    );
    expect(outcome("unknown", [...stopped.slice(0, 3), { ...timedOut, errorCode: null }])).toBe(
      "timed-out phase outcome mismatch",
    );
    // A call the budget refused never ran: failed, unobserved, and last.
    const refused = {
      ...phase("OpenTofu provision apply", "failed"),
      reason: "budget",
      exitCode: null,
      startedAt: "t",
      completedAt: "t",
    };
    const ended = [...stopped.slice(0, 3), refused];
    expect(outcome("failed", ended)).toBe("accepted");
    expect(outcome("failed", [...ended, phase("Hyperdrive identity", "passed")])).toBe(
      "deployment continued after a time-limited phase",
    );
    expect(outcome("unknown", [...stopped.slice(0, 3), { ...refused, status: "unknown" }])).toBe(
      "refused phase outcome mismatch",
    );
    expect(outcome("failed", [...stopped.slice(0, 3), { ...refused, exitCode: 1 }])).toBe(
      "refused phase outcome mismatch",
    );
  });
});
