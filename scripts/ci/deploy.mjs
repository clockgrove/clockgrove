import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hkdfSync } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { otlpHeaders } from "../../apps/runtime/src/otlp-headers.ts";
import { modelGatewayCredentials } from "../../infra/environment-schema.ts";
import { maskedOutput } from "../check-secrets.mjs";
import { deploymentRolesInput, roleCheckFailures } from "../database/deployment-roles.mjs";
import {
  databaseIsolationQuery,
  fixtureDatabaseIsolationQuery,
  runtimeRoleIsolationQuery,
} from "../database/isolation.mjs";
import {
  recordedUpgrades,
  resolveSchemaRelease,
  schemaBaseline,
  unclaimedBaseline,
} from "../database/lib.mjs";
import { recreatedNotice } from "../database/migrate.mjs";
import { ownedSubprocess, withSubprocessDeadline } from "../lib/subprocess.mjs";
import { withProviderIpc } from "../provider-ipc.mjs";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import {
  ActivationUnknownError,
  databaseConnections,
  prepareDatabase,
  withReleaseLock,
} from "./database-release.mjs";
import {
  assertNoUnrecordedDuplicates,
  assertWorkersDevSubdomain,
  awaitNeonOperations,
  deployScope,
  hasAlternate,
  hostedTofuEnv,
  ownedInventory,
  priorDatabaseCredentials,
  requestLimits,
  resourceAddresses,
  restrictedRolePasswords,
  retainedZoneRulesetArgs,
  retainRetiredResources,
  roleConnections,
  scopeVars,
  servingWorker,
  slotConfig,
  stateSecrets,
  stateStoreFor,
  stateWorkspace,
  verifyPlan,
  verifyPriorActivation,
  workersDevSubdomainRequired,
} from "./deployment-authority.mjs";
import {
  digest,
  fileInventory,
  mayChangeState,
  outstandingPhases,
  provisionRetry,
  root,
  subprocessEvidence,
  validateEvidence,
} from "./evidence.mjs";
import { mcpAppsReport, mcpAppVariables, publishMcpApps, readMcpApps } from "./mcp-apps-deploy.mjs";
import {
  bindFactory,
  bindPlayerMedia,
  planFactory,
  playerDeployment,
  publishFactoryAssets,
} from "./media-factory-deploy.mjs";
import {
  assertContainerAccess,
  needsMediaRetirement,
  retireMediaService,
} from "./media-retirement.mjs";
import { assertRoutingMetadata } from "./routing-metadata.mjs";
import { assertUnlocked, backupState, describeLock, readLock } from "./state-store.mjs";
import { assertQualifiedCandidate, deploymentRecord } from "./world-release.mjs";

const env = process.env;
// Every line the deploy prints goes through the one masked exit point (scripts/check-secrets.mjs).
const output = maskedOutput(env);
const require = createRequire(path.join(root, "apps/runtime/package.json"));
const { Client } = require("pg");
const consumedSecrets = [
  "CLOUDFLARE_API_TOKEN",
  "NEON_API_KEY",
  "RUNTIME_SIGNING_SECRET",
  ...stateSecrets,
];
const required = (name) => {
  assert(env[name]?.trim(), `missing ${name}`);
  return env[name];
};
export async function verifyDatabaseIsolation(connectionString, fixtureStaging = false) {
  const client = new Client({ connectionString });
  // Do not leak URLs, provider errors or parameters to release logs.
  client.on("error", () => {});
  try {
    await client.connect();
    const result = await client.query(
      fixtureStaging ? fixtureDatabaseIsolationQuery : databaseIsolationQuery,
    );
    const row = result.rows[0];
    for (const [name, passed] of Object.entries(row))
      assert.equal(passed, true, `database role isolation failed: ${name}`);
    const reports = await client.query(`
      SELECT current_user = 'clockgrove_migrator' AND has_function_privilege(
        current_user, to_regprocedure('clockgrove.operator_reports(text,bigint,boolean)'), 'EXECUTE'
      ) AS accessible`);
    assert(
      reports.rows[0]?.accessible,
      "database role isolation failed: the world operator (clockgrove_migrator) cannot read player reports",
    );
  } catch (error) {
    if (error.message.startsWith("database role isolation failed:")) throw error;
    throw new Error(
      "database role isolation failed: MIGRATION_DATABASE_URL connection or catalog query",
    );
  } finally {
    await client.end().catch(() => {});
  }
}
// OpenTofu's error diagnostics from `-json` output, reduced to what is safe for release logs:
// summary, resource address, provider error codes and the provider's redacted message. The rest
// of a detail can echo attribute values, so it never prints.
// The provider's own words from a diagnostic detail, for release logs: the API's error message,
// with anything shaped like a credential redacted and the text capped.
/**
 * The `TRUSTED_ISSUER_KEYS` secret a deployment publishes: present, and naming a key for every
 * `shared-key` issuer the environment trusts. A missing key would deploy a world that refuses every
 * player as `unknown-issuer`, so the deploy stops instead. Names the issuer, never the key.
 * @param {readonly { kind: string, issuer: string }[]} trustedIssuers
 * @param {string | undefined} keys
 * @returns {string | undefined} the secret to publish, or none when no shared key is trusted
 */
export function trustedIssuerKeys(trustedIssuers, keys) {
  const shared = trustedIssuers.filter(({ kind }) => kind === "shared-key").map((t) => t.issuer);
  if (shared.length === 0) return keys === undefined || keys.trim() === "" ? undefined : keys;
  assert(
    keys !== undefined && keys.trim() !== "",
    "TRUSTED_ISSUER_KEYS is required for a shared-key issuer",
  );
  let parsed;
  try {
    parsed = JSON.parse(keys);
  } catch {
    throw new assert.AssertionError({ message: "TRUSTED_ISSUER_KEYS is not a JSON object" });
  }
  assert(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    "TRUSTED_ISSUER_KEYS is not a JSON object",
  );
  for (const issuer of shared) {
    const key = parsed[issuer];
    assert(
      typeof key === "string" && key !== "",
      `TRUSTED_ISSUER_KEYS has no key for the shared-key issuer ${issuer}`,
    );
    // The runtime's own rule (`sharedKeyIssuer`): unpadded base64url of at least 32 bytes. One
    // invalid key leaves the world trusting no issuer at all, so the deploy stops here instead.
    assert(
      /^[\w-]+$/u.test(key) && Buffer.from(key, "base64url").byteLength >= 32,
      `TRUSTED_ISSUER_KEYS has a key for ${issuer} that is not base64url of at least 32 bytes`,
    );
  }
  return keys;
}

/**
 * The `ARTIFACT_KEYRING` secret a deployment publishes, checked by the runtime's own rules
 * (`WebCryptoKeyring.fromJson`). Without one that works, nobody can talk to anyone in the world, so
 * the deploy stops instead. Messages name the broken rule, never a key or key ID.
 * @param {string | undefined} value
 * @returns {string} the secret to publish
 */
export function artifactKeyring(value) {
  assert(
    value !== undefined && value.trim() !== "",
    "missing ARTIFACT_KEYRING: without it nobody can talk to a character (docs/runbooks/infrastructure.md)",
  );
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new assert.AssertionError({ message: "ARTIFACT_KEYRING is not JSON" });
  }
  const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  assert(
    isRecord(parsed) && Object.keys(parsed).sort().join() === "current,keys,version",
    "ARTIFACT_KEYRING must have exactly version, current and keys",
  );
  assert(parsed.version === 1, "ARTIFACT_KEYRING version must be 1");
  assert(isRecord(parsed.keys), "ARTIFACT_KEYRING keys must be an object");
  for (const [id, key] of Object.entries(parsed.keys)) {
    assert(
      /^[a-z0-9-]{1,64}$/u.test(id),
      "ARTIFACT_KEYRING has a key ID that does not match ^[a-z0-9-]{1,64}$",
    );
    assert(
      typeof key === "string" && /^[A-Za-z0-9_-]{43}$/u.test(key),
      "ARTIFACT_KEYRING has a key that is not 32 bytes of unpadded base64url",
    );
  }
  assert(
    typeof parsed.current === "string" && Object.hasOwn(parsed.keys, parsed.current),
    "ARTIFACT_KEYRING current does not name a key in keys",
  );
  return value;
}

// Only the fixture in this checkout owns this host. A downstream world can share its slug.
async function mcpFixtureConfig(directory, target) {
  if (directory !== path.join(root, "worlds/fixture") || target !== "staging") return undefined;
  return JSON.parse(await readFile(path.join(root, "infra/wrangler/mcp-fixture.json"), "utf8"));
}

/** The MCP fixture Worker's name where this world's target publishes one, for retire. */
export async function mcpFixtureWorkerName(directory, target) {
  return (await mcpFixtureConfig(directory, target))?.name;
}

export async function mcpFixtureWorker(directory, target, evidenceDirectory, accountId) {
  const config = await mcpFixtureConfig(directory, target);
  if (!config) return undefined;
  return {
    ...config,
    account_id: accountId,
    main: path.join(evidenceDirectory, "build/mcp-fixture/mcp-fixture-entry.js"),
  };
}

/**
 * The secret bindings published with the Worker. The deploy passes only the input file's path to
 * Wrangler.
 * @param {string} signingSecret
 * @param {{ MANAGEMENT_DATABASE_URL: string, MCP_SECRETS_DATABASE_URL?: string, RESEARCH_EXECUTOR_DATABASE_URL?: string }} connections
 * @param {string | undefined} issuerKeys from `trustedIssuerKeys`
 * @param {string | undefined} keyring from `artifactKeyring`
 * @param {boolean} [fixtureStaging] whether this deploy publishes the separate MCP fixture
 * @param {string} [gatewayKey] optional deploy input for the demo and rubric pilot
 */
export function workerSecrets(
  signingSecret,
  connections,
  issuerKeys,
  keyring,
  fixtureStaging = false,
  gatewayKey,
) {
  if (fixtureStaging) {
    assert(connections.MCP_SECRETS_DATABASE_URL, "missing MCP provider connection");
    assert(connections.RESEARCH_EXECUTOR_DATABASE_URL, "missing research executor connection");
  }
  // Match the local provider's 256-bit AES-GCM key (apps/runtime/local/world.ts).
  const mcpKey = fixtureStaging
    ? hkdfSync("sha256", signingSecret, "", "clockgrove/fixture/staging/mcp-credential/v1", 32)
    : undefined;
  return {
    RUNTIME_SIGNING_SECRET: signingSecret,
    // A Worker-wide provider binding would route the scripted probe actors to the model too.
    ...(fixtureStaging && gatewayKey?.trim()
      ? { QUALIFICATION_DEMO_GATEWAY_KEY: gatewayKey, RUBRIC_PILOT_GATEWAY_KEY: gatewayKey }
      : {}),
    ...(mcpKey === undefined
      ? {}
      : {
          MCP_CREDENTIAL_KEY: Buffer.from(mcpKey).toString("base64url"),
          MCP_SECRETS_DATABASE_URL: connections.MCP_SECRETS_DATABASE_URL,
          RESEARCH_EXECUTOR_DATABASE_URL: connections.RESEARCH_EXECUTOR_DATABASE_URL,
        }),
    MANAGEMENT_DATABASE_URL: connections.MANAGEMENT_DATABASE_URL,
    // Only a world trusting a game backend's shared key has one.
    ...(issuerKeys === undefined ? {} : { TRUSTED_ISSUER_KEYS: issuerKeys }),
    ...(keyring === undefined ? {} : { ARTIFACT_KEYRING: keyring }),
  };
}

/**
 * The key the fixture's demo and rubric pilot are published with. Both call the Vercel AI Gateway
 * directly, so a world naming another gateway publishes neither and every model call goes through
 * its own gateway.
 * @param {{ modelGateway?: keyof typeof modelGatewayCredentials }} config
 * @param {Record<string, string | undefined>} env
 */
export function demoGatewayKey(config, env) {
  return (config.modelGateway ?? "vercel") === "vercel" ? env.VERCEL_AI_GATEWAY_API_KEY : undefined;
}

/**
 * The model gateway a world names in its environment manifest, as the Worker variable
 * `MODEL_GATEWAY` and its key as a Worker secret. A world that names none publishes neither and
 * keeps the Vercel AI Gateway. Refuses, never showing the key, a key the environment's secret
 * declaration does not name or the deploy environment does not hold.
 * @param {{ modelGateway?: keyof typeof modelGatewayCredentials }} config
 * @param {{ environment: string, secrets: { name: string }[] }} declarations
 * @param {Record<string, string | undefined>} env
 */
export function modelGatewaySecrets(config, declarations, env) {
  const name = config.modelGateway;
  if (name === undefined) return { vars: {}, secrets: {} };
  const credential = modelGatewayCredentials[name];
  assert(
    declarations.secrets.some((secret) => secret.name === credential),
    `modelGateway ${name} needs ${credential} declared in ${declarations.environment}.secrets.json`,
  );
  assert(
    env[credential]?.trim(),
    `modelGateway ${name} needs ${credential} in the deploy environment`,
  );
  return { vars: { MODEL_GATEWAY: name }, secrets: { [credential]: env[credential] } };
}

/**
 * @param {{ mediaSearch?: string }} config
 * @param {{ environment: string, secrets: { name: string }[] }} declarations
 * @param {Record<string, string | undefined>} env
 * @param {{ tenantId: string, worldId: string }} world
 */
export function mediaSearchBindings(config, declarations, env, { tenantId, worldId }) {
  if (!config.mediaSearch) return { vars: {}, secrets: {} };
  assert(
    declarations.secrets.some((secret) => secret.name === "MEDIA_SEARCH_KEY"),
    `mediaSearch needs MEDIA_SEARCH_KEY declared in ${declarations.environment}.secrets.json`,
  );
  assert(
    env.MEDIA_SEARCH_KEY?.trim(),
    "mediaSearch needs MEDIA_SEARCH_KEY in the deploy environment",
  );
  return {
    vars: { MEDIA_SEARCH: JSON.stringify({ url: config.mediaSearch, tenantId, worldId }) },
    secrets: { MEDIA_SEARCH_KEY: env.MEDIA_SEARCH_KEY },
  };
}

export function reportRecipient(policy) {
  if (policy?.sharedGuests || policy?.privateGuests)
    return "The world operator (clockgrove_migrator) receives player reports. Grafana alerts require TELEMETRY_OTLP_ENDPOINT.";
}

/**
 * The OTLP telemetry secrets a deployment publishes: the backend's base URL and its
 * headers in `OTEL_EXPORTER_OTLP_HEADERS` form. An unset GitHub secret arrives empty, so empty is
 * absent. Without them the runtime exports no telemetry and the services qualification fails.
 * @param {string | undefined} endpoint `TELEMETRY_OTLP_ENDPOINT`
 * @param {string | undefined} headers `TELEMETRY_OTLP_HEADERS`
 * @param {string | undefined} recipient Report delivery requirement for a multiplayer pack.
 */
export function telemetrySecrets(endpoint, headers, recipient = undefined) {
  if (recipient) assert(endpoint?.trim(), recipient);
  if (!endpoint?.trim()) {
    assert(!headers?.trim(), "TELEMETRY_OTLP_HEADERS needs TELEMETRY_OTLP_ENDPOINT");
    return {};
  }
  assert(
    /^https:\/\/[^/\s]/iu.test(endpoint) &&
      !/[?#\\\s]/u.test(endpoint) &&
      URL.canParse(endpoint) &&
      !new URL(endpoint).username &&
      !new URL(endpoint).password,
    "TELEMETRY_OTLP_ENDPOINT must be an https URL without credentials, query or fragment",
  );
  if (headers?.trim()) {
    try {
      otlpHeaders(headers);
    } catch {
      assert.fail("invalid TELEMETRY_OTLP_HEADERS: expected comma-separated name=value pairs");
    }
  }
  return {
    TELEMETRY_OTLP_ENDPOINT: endpoint,
    ...(headers?.trim() ? { TELEMETRY_OTLP_HEADERS: headers } : {}),
  };
}

/**
 * The plain variables published with the Worker: the Wrangler file's own, with the runtime origin
 * and authentication settings taken from the environment configuration. `PERSONAL_DETAILS`,
 * `MODERATION_SHADOW_CONFIG` and `BRING_MEDIA` are always written, the judge and the bringing cap
 * as the empty string when the world names none, so a Wrangler file keeping earlier vars cannot keep
 * an old opt-out, a removed judge or an old cap. Clear retired settings even with keep_vars.
 * @param {{ domains: { runtime: string }, authentication: { providerEnvironment: string, trustedIssuers: unknown, clientOrigins: unknown, safetyRules: unknown }, personalDetails?: "on" | "opt-out", allowSwearing?: boolean, moderationJudge?: Record<string, unknown>, crisisJudge?: Record<string, unknown>, bringing?: Record<string, unknown> }} config
 * @param {Record<string, string> | undefined} vars the Wrangler file's `vars`
 * @param {boolean} [keepVars] the Wrangler file's `keep_vars`
 * @returns {Record<string, string>}
 */
export function workerVariables(config, vars, keepVars = false) {
  const { MEDIA_DESK: _earlier, MEDIA_SEARCH: _search, ...own } = vars ?? {};
  return {
    ...own,
    RUNTIME_ORIGIN: `https://${config.domains.runtime}`,
    PROVIDER_ENVIRONMENT: config.authentication.providerEnvironment,
    TRUSTED_ISSUERS: JSON.stringify(config.authentication.trustedIssuers),
    CLIENT_ORIGINS: JSON.stringify(config.authentication.clientOrigins),
    SAFETY_RULES: JSON.stringify(config.authentication.safetyRules),
    PERSONAL_DETAILS: config.personalDetails ?? "on",
    ALLOW_SWEARING: config.allowSwearing === true ? "true" : "false",
    MODERATION_SHADOW_CONFIG: config.moderationJudge ? JSON.stringify(config.moderationJudge) : "",
    CRISIS_REFERRAL_CONFIG: config.crisisJudge ? JSON.stringify(config.crisisJudge) : "",
    BRING_MEDIA: config.bringing ? JSON.stringify(config.bringing) : "",
    ...(keepVars ? { MEDIA_DESK: "", MEDIA_SEARCH: "" } : {}),
  };
}

// The guest definition the Worker's Durable Object serves from its assets bucket, keyed by
// its sha256 so a published object never changes. The Worker version names the one it serves in
// `GUEST_DEFINITION`, so its guest policy activates with that version and a rollback restores the
// earlier version's policy; nothing is ever deleted, so a failed Worker publication leaves the live
// version serving what it served.
export const guestDefinitionKey = (digest) => `guests/${digest}.json`;

// The Worker's `GUEST_DEFINITION`: the published digest, or the empty string the Worker
// refuses with `guests-not-served` when the pack declares no visitor policy. It is always
// written, never left out, so a world file with `keep_vars: true` cannot keep an earlier digest
// admitting guests after the policy is removed.
export function guestVariables(vars, definition) {
  return { ...vars, GUEST_DEFINITION: definition ?? "" };
}

export function guestDefinitionArguments(bucket, digest, file) {
  return [
    "r2",
    "object",
    "put",
    `${bucket}/${guestDefinitionKey(digest)}`,
    "--file",
    file,
    "--content-type",
    "application/json",
    "--remote",
  ];
}

// A pack that lets guests into its shared space needs the Worker's `GUEST_DO`: its guest
// issuer lives there, and without it every shared call would answer the opt-out refusal.
export function assertSharedGuestsServed(sharedGuests, wrangler) {
  const bound = (wrangler.durable_objects?.bindings ?? []).some(({ name }) => name === "GUEST_DO");
  assert(
    !sharedGuests || bound,
    "the world pack sets sharedGuests or privateGuests but the Worker binds no GUEST_DO",
  );
}

// Publishes the world pack's guest definition when it declares a visitor policy and answers
// its digest, the Worker's `GUEST_DEFINITION`; undefined, and nothing published, when none.
// A definition that lets guests in with no `GUEST_DO` in `wrangler` is refused first.
export async function publishGuestDefinition(phase, executable, directory, bucket, work, wrangler) {
  let published;
  try {
    await import("../../packages/simulator/cli/typescript-hooks.mjs");
    const { hostedGuestDefinition } = await import("../../apps/runtime/local/hosted-fixture.ts");
    published = await hostedGuestDefinition(directory);
  } catch (error) {
    throw new assert.AssertionError({
      message: `guest definition failed; ${worldFailureReason(error)}; other sensitive details withheld`,
    });
  }
  if (!published) return undefined;
  assertSharedGuestsServed(published.sharedGuests || published.privateGuests, wrangler);
  const file = path.join(work, "guest-definition.json");
  await writeFile(file, published.bytes);
  await phase(
    "Wrangler guest publication",
    executable,
    guestDefinitionArguments(bucket, published.digest, file),
    { explain: (stdout, stderr) => wranglerDiagnostics(`${stdout ?? ""}\n${stderr ?? ""}`) },
  );
  return published.digest;
}

export async function publishWorker(
  phase,
  executable,
  configFile,
  secrets,
  name = "Wrangler Worker publication",
) {
  const secretsFile = path.join(path.dirname(configFile), "worker-secrets.json");
  // Wrangler uploads these bindings with this exact Worker version. A separate secret update
  // edits the previously deployed version and leaves the new upload relying on inheritance.
  await writeFile(secretsFile, JSON.stringify(secrets), { flag: "wx", mode: 0o600 });
  try {
    await phase(
      name,
      executable,
      ["deploy", "--config", configFile, "--no-bundle", "--secrets-file", secretsFile],
      { explain: (stdout, stderr) => wranglerDiagnostics(`${stdout ?? ""}\n${stderr ?? ""}`) },
    );
  } finally {
    await rm(secretsFile, { force: true });
  }
}

export function providerMessage(detail) {
  const text = String(detail ?? "");
  const json = [...text.matchAll(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/gu)].map((match) => match[1]);
  const said = json.length ? json.join("; ") : (text.split(/got error:|error:/iu).pop() ?? "");
  return said
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s/@]*@[^\s]*/giu, "<url>")
    .replace(
      /\b(password|passwd|secret|token|key|authorization)\b\s*[=:]\s*\S+/giu,
      "$1=<redacted>",
    )
    .replace(/[A-Za-z0-9_+/=.-]{24,}/gu, "<redacted>")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 200);
}
// Names the world's Cloudflare account to every phase. Wrangler commands without a configuration
// file (the R2 object put) otherwise pick the account from the token, and refuse one that reaches
// more than one account.
export function cloudflareAccountEnv(config) {
  return config ? { CLOUDFLARE_ACCOUNT_ID: config.safeIds.cloudflareAccountId } : {};
}
// Wrangler's own error lines (`✘ [ERROR] ...` and the lines under it, which carry Cloudflare's
// message and `[code: N]`), redacted as providerMessage redacts, so a failed Wrangler step says why.
export function wranglerDiagnostics(output) {
  const lines = String(output ?? "").split(/\r?\n/u);
  const found = [];
  for (let i = 0; i < lines.length && found.length < 3; i += 1) {
    if (!lines[i].includes("[ERROR]")) continue;
    const said = [lines[i].replace(/^.*\[ERROR\]\s*/u, "")];
    for (let j = i + 1; j < lines.length && !/\[(ERROR|WARNING)\]/u.test(lines[j]); j += 1)
      if (lines[j].trim()) said.push(lines[j].trim());
    found.push(providerMessage(`error: ${said.join(" ")}`));
  }
  if (found.length) return found.filter(Boolean).join("; ");
  // No [ERROR] line: the last lines Wrangler wrote, redacted the same way.
  const tail = lines.filter((line) => line.trim()).slice(-3);
  return tail.length ? providerMessage(`error: ${tail.join(" ")}`) : "";
}
// The error diagnostics in OpenTofu's `-json` output.
export function tofuErrors(stdout) {
  const errors = [];
  for (const line of String(stdout ?? "").split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const diagnostic = event?.type === "diagnostic" ? event.diagnostic : null;
    if (diagnostic?.severity === "error") errors.push(diagnostic);
  }
  return errors;
}
// The HTTP statuses and provider error codes a diagnostic's detail names.
export function diagnosticCodes(diagnostic) {
  const codes = new Set();
  for (const match of String(diagnostic.detail ?? "").matchAll(
    /"code"\s*:\s*(\d{3,6})|\((\d{4,6})\)|status(?: code)?:?\s*(\d{3})\b|\b([45]\d\d) (?:Bad Request|Unauthorized|Forbidden|Not Found|Conflict|Too Many Requests)/gu,
  ))
    codes.add(match[1] ?? match[2] ?? match[3] ?? match[4]);
  return codes;
}
export function tofuDiagnostics(stdout) {
  const found = [];
  for (const diagnostic of tofuErrors(stdout)) {
    const detail = String(diagnostic.detail ?? "");
    const codes = diagnosticCodes(diagnostic);
    const summary = String(diagnostic.summary ?? "error")
      .replace(/\s+/gu, " ")
      .slice(0, 160);
    const said = providerMessage(detail);
    found.push(
      `${summary}${diagnostic.address ? ` at ${diagnostic.address}` : ""}${codes.size ? ` (codes ${[...codes].join(", ")})` : ""}${said ? `: ${said}` : ""}`,
    );
  }
  return found.slice(0, 3).join("; ");
}
// Whether a failed apply may be planned and applied again. OpenTofu must have exited on its own
// (no signal or spawn error), so it saved state and released its lock, and every error it reported
// must be at a Neon resource. Neon runs one operation per project at a time and refuses another
// with 423 Locked meanwhile, which its docs call safe to retry. The Neon provider waits for the
// project's latest operation before each create but drops the HTTP status from its errors, so a
// 423 is told apart from other Neon refusals only by message text; any Neon resource error is
// retried instead, a bounded number of times. Errors without a resource address, such as a state
// that failed to save, are never retried. Nor is a failed create of the Neon project that the
// reviewed `plan` proposed: Neon may have made the project anyway, and if its name search has not
// caught up, a retry would make a second one that state then hides. A project create cannot meet
// the per-project lock that the retry is for.
export function retryableApply(phase, stdout, plan) {
  const errors = tofuErrors(stdout);
  const created = new Set(
    (plan?.resource_changes ?? [])
      .filter((change) => change.change?.actions?.includes("create"))
      .map((change) => change.address),
  );
  return (
    Number.isInteger(phase.exitCode) &&
    phase.exitCode !== 0 &&
    !phase.signal &&
    !phase.errorCode &&
    errors.length > 0 &&
    errors.every((error) => /^neon_/u.test(String(error.address ?? ""))) &&
    !errors.some(({ address }) => /^neon_project\./u.test(address) && created.has(address))
  );
}
// OpenTofu's wall-clock limits. A provider that never returns, such as the Neon provider polling
// a failed operation forever, would otherwise hold the deploy until the job's 45-minute timeout
// kills it mid-apply, leaving the state lock held and the evidence unuploaded. An apply gets
// `applySeconds` and starts only if all of it fits in what is left of `budgetSeconds` since the
// deploy started; any other call (init, plan, show, output) gets `callSeconds`, cut to what is
// left, and starts only with at least `floorSeconds` left. So the deploy ends inside the job
// however many calls it makes, and no apply starts only to be interrupted. At the limit OpenTofu
// gets SIGINT and `graceSeconds` to exit before its process group is killed. On SIGINT OpenTofu
// asks its providers to stop and waits for their calls in flight, then saves state and releases
// the lock; a provider that ignores the stop, as the Neon provider 0.1.15 does (its operation
// wait has no context), never returns, so OpenTofu is killed and the lock stays held. The job's
// setup steps before the deploy and the evidence upload after it fit in what the budget and grace
// leave. The provision retries (four runs of state read, plan, review and apply, 105 s of backoff)
// normally take minutes, and the budget bounds them even when every call nears its limit.
export const tofuLimits = {
  applySeconds: 600,
  callSeconds: 300,
  floorSeconds: 60,
  budgetSeconds: 1800,
  graceSeconds: 120,
};
export const mediaImagePhase = "Media container image build or upload";
export async function prepareMediaContainers(phase, wrangler, factory, player, wranglerBin) {
  let image;
  if (factory?.container || player) {
    image = (
      await phase(mediaImagePhase, process.execPath, [
        path.join(root, "scripts/ci/media-image.mjs"),
        wrangler.name,
        wranglerBin,
      ])
    ).trim();
    const prefix = `registry.cloudflare.com/${wrangler.account_id}/${wrangler.name}-media:`;
    assert(
      image.startsWith(prefix) && /^[a-f0-9]{64}$/u.test(image.slice(prefix.length)),
      "Invalid media container image result",
    );
  }
  wrangler.vars ??= {};
  bindFactory(wrangler, factory, image);
  bindPlayerMedia(wrangler, player, image);
}
// One tofu call's limit and grace, `elapsedMs` into the deploy, or `refused` with why it must not
// start.
export function tofuBounds(args, elapsedMs, limits = tofuLimits) {
  const left = limits.budgetSeconds * 1000 - elapsedMs;
  const apply = args[0] === "apply";
  const needed = (apply ? limits.applySeconds : limits.floorSeconds) * 1000;
  if (left < needed)
    return {
      refused: `${apply ? "its" : "the minimum"} ${needed / 1000} s limit does not fit the ${Math.max(0, Math.floor(left / 1000))} s left of the deploy's ${limits.budgetSeconds} s OpenTofu budget`,
    };
  return {
    timeoutMs: apply ? needed : Math.min(left, limits.callSeconds * 1000),
    killGraceMs: limits.graceSeconds * 1000,
  };
}
// Decision (#211): grants, migrations and publications reuse the non-apply cap, start floor
// and grace from #210, drawing from the same deploy budget rather than starting a new one.
export function deploymentBounds(executable, args, elapsedMs, limits = tofuLimits) {
  const bounds = tofuBounds(executable === "tofu" ? args : [], elapsedMs, limits);
  if (executable !== "tofu" && bounds.refused)
    return { refused: bounds.refused.replace("OpenTofu budget", "deploy budget") };
  return bounds;
}
export function boundedDeploymentPhase(
  result,
  candidate,
  name,
  executable,
  args,
  elapsedMs,
  options = {},
  limits = tofuLimits,
) {
  // #3568: the observed 820 s upload fits half the budget. Reserve the supervisor's
  // usual second of grace inside the deadline. No state lock to release on interruption.
  const image = name === mediaImagePhase;
  const bounds = deploymentBounds(
    executable,
    args,
    elapsedMs,
    image
      ? { ...limits, callSeconds: 900, budgetSeconds: limits.budgetSeconds - 1, graceSeconds: 1 }
      : limits,
  );
  const record = () =>
    recordDeploymentPhase(result, candidate, name, executable, args, {
      ...options,
      ...bounds,
    });
  // Forward owner cancellation too. The command's own timer records timeout evidence first.
  return image && !bounds.refused
    ? withSubprocessDeadline(record, bounds.timeoutMs + bounds.killGraceMs)
    : record();
}
// A bounded call stops gracefully: SIGINT to tofu's process group (as a terminal's Ctrl-C does;
// provider plugins ignore it, tofu asks them to stop), SIGKILL after the grace.
const stoppable = (executable, args, options) =>
  ownedSubprocess(executable, args, { ...options, stopSignal: "SIGINT" });
// Runs one phase and records it. With `timeoutMs` the call is bounded as above; a call stopped at
// its limit is `unknown` with reason `timeout`, never retried, and stops the deploy. With
// `refused` (from tofuBounds) nothing runs: the call is recorded `failed` with reason `budget` and
// stops the deploy, so the evidence names why it ended. A failed phase that may have changed state
// (`mayChangeState`) is `unknown`, not `failed`.
export async function recordDeploymentPhase(
  result,
  candidate,
  name,
  executable,
  args,
  options = {},
) {
  const {
    explain,
    retryable,
    attempt,
    timeoutMs = tofuLimits.callSeconds * 1000,
    refused,
    run = stoppable,
    ...spawnOptions
  } = options;
  const startedAt = new Date().toISOString();
  const label = attempt > 1 ? `${name} (attempt ${attempt})` : name;
  if (refused) {
    result.phases.push({
      commit: candidate.commit,
      tree: candidate.tree,
      command: [name],
      exitCode: null,
      status: "failed",
      signal: null,
      errorCode: null,
      reason: "budget",
      startedAt,
      completedAt: startedAt,
      outputDigest: digest(""),
      ...(attempt > 1 ? { attempt } : {}),
    });
    throw new assert.AssertionError({ message: `${label} not started: ${refused}` });
  }
  const command = await run(executable, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeoutMs,
    ...spawnOptions,
  });
  const observed = subprocessEvidence(command);
  const timedOut = command.timedOut === true;
  const phase = {
    commit: candidate.commit,
    tree: candidate.tree,
    command: [name],
    ...observed,
    status:
      timedOut || (observed.status === "failed" && mayChangeState(name))
        ? "unknown"
        : observed.status,
    ...(timedOut ? { reason: "timeout" } : {}),
    startedAt,
    completedAt: new Date().toISOString(),
    outputDigest: digest(`${command.stdout ?? ""}${command.stderr ?? ""}`),
    ...(attempt > 1 ? { attempt } : {}),
  };
  result.phases.push(phase);
  if (phase.status !== "passed") {
    const why = explain ? explain(command.stdout, command.stderr) : "";
    const stopped = timedOut
      ? `stopped: no result within ${Math.round(timeoutMs / 1000)} s; interrupted with SIGINT${
          command.signal === "SIGKILL"
            ? `, then killed after the grace${name.startsWith("OpenTofu") ? "; the state lock may be held" : ""}`
            : ", exited within the grace"
        }`
      : "failed";
    const error = new assert.AssertionError({
      message: `${label} ${stopped}; ${why ? `${why}; other ` : ""}sensitive command output withheld`,
    });
    // A timeout is never a Neon lock: the provider may still be waiting on its operation.
    error.retryable = !timedOut && retryable?.(phase, command.stdout) === true;
    throw error;
  }
  output.log(`${label}: passed`);
  return command.stdout;
}
// Plans one stage, reviews the saved plan and applies exactly that plan. A failed apply that
// `retryable` accepts is planned, reviewed and applied again, up to `attempts` runs in all, after
// `beforeRetry` (which re-checks the lock and lost state). Every run is recorded as its own phases;
// a stale plan is never applied, since each run writes and applies a new one.
export async function applyStage(stage, context) {
  if (stage === "provision" && context.existingDatabase)
    await checkProvisioningCase(context.existingDatabase);
  const {
    work,
    planArgs,
    phase,
    review,
    applyArgs = [],
    retry = { attempts: 1, backoffSeconds: [] },
    beforeRetry = async () => {},
    sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
  } = context;
  for (let attempt = 1; ; attempt++) {
    const plan = path.join(work, attempt > 1 ? `${stage}-${attempt}.tfplan` : `${stage}.tfplan`);
    await phase(
      `OpenTofu ${stage} plan`,
      "tofu",
      ["plan", "-input=false", ...planArgs, `-out=${plan}`],
      { attempt },
    );
    const proposed = JSON.parse(
      await phase(`OpenTofu ${stage} review`, "tofu", ["show", "-json", plan], { attempt }),
    );
    review(proposed);
    try {
      await phase(
        `OpenTofu ${stage} apply`,
        "tofu",
        ["apply", "-input=false", "-json", ...applyArgs, plan],
        {
          attempt,
          explain: tofuDiagnostics,
          retryable: (record, stdout) => retryableApply(record, stdout, proposed),
        },
      );
      return;
    } catch (error) {
      if (!error.retryable || attempt >= retry.attempts) throw error;
      const wait = retry.backoffSeconds[attempt - 1] ?? retry.backoffSeconds.at(-1) ?? 0;
      output.error(
        `${error.message}; retrying in ${wait} s (${attempt} of ${retry.attempts} tries used)`,
      );
      // Saved plans hold generated credentials; the failed one is never applied again.
      await rm(plan, { force: true });
      await sleep(wait);
      await beforeRetry(attempt + 1);
    }
  }
}
// The provision stage's apply options. One Neon request at a time: the provider waits for the
// project's latest operation before each create, so serial creates each start after the previous
// one finished, where parallel ones all start at once and all but one get 423 Locked. Retries cover
// what is left; each first refuses a held lock and re-reads state for a lost duplicable resource.
// The database step's command. Staging, whose data is test data, and an environment whose
// configuration marks it `disposableData` recreate a database that holds another clockgrove schema;
// other environments require a registered upgrade path (scripts/database/migrate.mjs).
export function migrationArguments(target, config) {
  return [
    path.join(root, "scripts/database/migrate.mjs"),
    `--environment=${target}`,
    ...(config?.disposableData === true ? ["--disposable"] : []),
  ];
}

// Keep the exact schema identifier even though generic diagnostics redact long tokens.
export function migrationFailure(stderr) {
  return (
    String(stderr).match(
      /^(?:Error: |ERROR: +)((?:the database already holds another clockgrove schema|clockgrove schema changed during deployment): clockgrove baseline sha256:[0-9a-f]{64})$/mu,
    )?.[1] ?? roleCheckFailures(stderr)
  );
}

export function provisionOptions(store, scope, readInventory) {
  return {
    applyArgs: ["-parallelism=1"],
    retry: provisionRetry,
    beforeRetry: async (attempt) => {
      await assertUnlocked(store, scope);
      await readInventory(attempt);
    },
  };
}
// Why world provisioning failed, without secrets: the provisioning module's own refusal
// (`WorldRefusal`, whose message names the pack's refusal code or the conflicting link), a
// PostgreSQL error's SQLSTATE and constraint, or else the error's class name.
export function worldFailureReason(error) {
  if (error?.name === "WorldRefusal") return error.message;
  if (typeof error?.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code))
    return `PostgreSQL SQLSTATE ${error.code}${
      typeof error.constraint === "string" && /^[a-z0-9_]+$/u.test(error.constraint)
        ? ` (${error.constraint})`
        : ""
    }`;
  return typeof error?.name === "string" && /^[A-Za-z]+$/u.test(error.name)
    ? error.name
    : "unknown error";
}
// Check the validated resources that provisioning installs. Visitors can speak even in a world
// without residents, and an actor can receive a conversation without a guest definition.
async function assertCrisisReferral(config, resources, visitors) {
  if (config?.crisisJudge) {
    const { crisisReferralPolicy, crisisReferralInputBytes, crisisReferralWorstCaseMicrousd } =
      await import("../../packages/application/src/crisis-referral.ts");
    const policy = crisisReferralPolicy(JSON.stringify(config.crisisJudge));
    assert(
      policy,
      "check crisisJudge against the crisis referral configuration in the runtime runbook",
    );
    assert(
      crisisReferralWorstCaseMicrousd(crisisReferralInputBytes("x"), policy) <=
        policy.maxCostMicrousd,
      "crisisJudge cannot judge even one character at the verified price: increase maxCostMicrousd or reduce maxOutputTokens",
    );
  }
  // Paid media also publishes the Worker-wide Vercel key (media-factory-deploy.mjs).
  const models = config?.modelGateway || config?.playerMedia || config?.mediaFactory?.paid;
  if (!models || !(visitors || resources.some(({ kind }) => kind === "actors"))) return;
  const { CRISIS_REFERRAL_POLICY_TYPE, decodeResource } = await import(
    "../../packages/world-pack-sdk/src/index.ts"
  );
  const wording = resources.some(
    ({ kind, bytes, path }) =>
      kind === "policies" && decodeResource(bytes, path)?.type === CRISIS_REFERRAL_POLICY_TYPE,
  );
  const missing = [];
  if (!wording)
    missing.push(
      "add a clockgrove.crisis-referral-policy with version, text, resource and steering to the pack's manifest policies",
    );
  if (!config.crisisJudge)
    missing.push(
      "set crisisJudge with modelAlias, model, priceUsdPerMTok and maxOutputTokens in the deployment environment",
    );
  assert(!missing.length, `models with talk or speech require crisis help: ${missing.join("; ")}`);
}

// The world's pack loads, builds, seeds and declares a space the deploy can provision: checked
// before any account changes, so a pack the provisioning step would refuse never gets that far.
export async function assertProvisionableWorld(directory, config) {
  let pack;
  let privateGuests;
  let resources;
  let visitors;
  try {
    await import("../../packages/simulator/cli/typescript-hooks.mjs");
    // The pack toolchain alone: the runtime's provisioning and Workflows load only to provision.
    const { packWorld, packMediaFiles, guestDefinition } = await import(
      "../../apps/runtime/local/world-pack.ts"
    );
    const { artifact, birth, source } = await packWorld(directory);
    pack = { artifact, world: birth.world, media: await packMediaFiles(directory) };
    const guests = await guestDefinition(source, birth);
    resources = birth.resources;
    visitors = guests !== undefined;
    // As the runtime reads it: an open town offers private worlds too unless the pack says not.
    const policy = guests?.definition.policy;
    pack.reportRecipient = reportRecipient(policy);
    privateGuests = (policy?.privateGuests ?? policy?.sharedGuests) === true;
  } catch (error) {
    throw new assert.AssertionError({
      message: `world pack cannot be provisioned; ${worldFailureReason(error)}; other sensitive details withheld`,
    });
  }
  await assertCrisisReferral(config, resources, visitors);
  // Only a signed-in owner can send the rule for private worlds. With no issuer to sign in through
  // and no rule here, every guest's start would be refused by a world that looks healthy.
  assert(
    !privateGuests ||
      !config ||
      config.privateWorlds ||
      config.authentication.trustedIssuers.length > 0,
    'the world pack lets guests start private worlds, but nobody could start one: set "privateWorlds": { "worldsPerPerson": … } in this environment, trust an issuer its owner signs in through, or set the pack\'s privateGuests to false',
  );
  return pack;
}

export async function checkProvisioningCase({ connectionString, pack, target, config }) {
  const { artifact, world } = pack;
  const client = new Client({ connectionString });
  client.on("error", () => {});
  try {
    await client.connect();
    // A database created by an interrupted deploy can still be empty. Only a schema
    // that migration will actually replace can discard a conflicting case.
    const {
      rows: [schema],
    } = await client.query(
      `SELECT to_regnamespace('clockgrove') IS NOT NULL AS present,
              obj_description(to_regnamespace('clockgrove'), 'pg_namespace') AS stamp,
              shobj_description(oid, 'pg_database') IS NOT DISTINCT FROM $1 AS unclaimed
         FROM pg_database WHERE datname = current_database()`,
      [unclaimedBaseline],
    );
    if (!schema.present) return;
    const disposable = target === "staging" || config.disposableData === true;
    const matches = schema.stamp === (await schemaBaseline()).stamp;
    if (disposable && !matches && !schema.unclaimed) return "recreate";
    // A data-only upgrade also needs a separate candidate, even with a matching stamp.
    const recorded = await recordedUpgrades(async (sql) => (await client.query(sql)).rows[0].value);
    const release = await resolveSchemaRelease(schema.stamp, recorded);
    if (release.refusal && !(disposable && matches))
      assert.fail(migrationFailure(`Error: ${release.refusal}`));
    const {
      rows: [stored],
    } = await client.query(
      `SELECT pack_id, pack_version, content_hash FROM clockgrove_birth.provisioning_cases
        WHERE tenant_id = $1 AND case_id = $2`,
      [world.tenantId, `case-${world.worldId}`],
    );
    if (
      stored &&
      (stored.pack_id !== artifact.packId ||
        stored.pack_version !== artifact.version ||
        stored.content_hash !== artifact.contentHash)
    ) {
      assert.fail(
        `Pack ${artifact.packId} version ${artifact.version} differs from the recorded provisioning case. Bump the pack version or recreate the environment's data only if marked disposable.`,
      );
    }
    if (!release.refusal && (release.named.length || !matches)) return "upgrade";
  } finally {
    await client.end().catch(() => {});
  }
}

// A failed deployment's status: `unknown` while a phase that may have changed state (an apply, a
// publication or the migrations; `mayChangeState`) with an open effect
// decides it (a provision apply that a later attempt passed does not), else `failed` once the
// workspace exists, else `held`.
export function failedDeploymentStatus(phases, started) {
  return outstandingPhases(phases).some((phase) => phase.status === "unknown")
    ? "unknown"
    : started
      ? "failed"
      : "held";
}
// The deploy's database step, exported so a test runs it against local PostgreSQL: role grants,
// migrations, isolation checks and the world's provisioning; returns "provisioned" or "present".
export async function deployDatabase({
  phase,
  log,
  config,
  target,
  world,
  fixture,
  connections,
  rolePasswords,
  migrationEnv,
}) {
  // Creates or updates the restricted roles with SQL. Their passwords reach psql only on
  // standard input; a failed role check is reported by role name, the rest of psql's output
  // is withheld.
  await phase(
    "reviewed database-role grants",
    "psql",
    ["--no-psqlrc", "--set=ON_ERROR_STOP=1", "--single-transaction", "--file=-"],
    {
      env: migrationEnv,
      input: await deploymentRolesInput(rolePasswords),
      explain: (_stdout, stderr) => roleCheckFailures(stderr),
    },
  );
  const migrated = await phase("database migrations", "node", migrationArguments(target, config), {
    env: migrationEnv,
    explain: (_stdout, stderr) => migrationFailure(stderr),
  });
  // The one migration line shown: a fixed text, never output the script did not write.
  const notice = recreatedNotice(target, config?.disposableData === true);
  if (migrated.split("\n").includes(notice)) log(notice);
  if (fixture)
    await phase(
      "research executor grants",
      "psql",
      [
        "--no-psqlrc",
        "--set=ON_ERROR_STOP=1",
        "--single-transaction",
        "--command",
        await readFile(path.join(root, "scripts/database/research-grants.sql"), "utf8"),
      ],
      {
        env: migrationEnv,
        explain: (_stdout, stderr) => `clockgrove_research_executor: ${roleCheckFailures(stderr)}`,
      },
    );
  await verifyDatabaseIsolation(connections.MIGRATION_DATABASE_URL, Boolean(fixture));
  const runtime = new Client({ connectionString: connections.DATABASE_URL });
  runtime.on("error", () => {});
  try {
    await runtime.connect();
    const result = await runtime.query(runtimeRoleIsolationQuery);
    assert.equal(
      result.rows[0]?.isolated,
      true,
      "DATABASE_URL effective runtime-role isolation failed",
    );
  } catch {
    throw new Error("DATABASE_URL effective runtime-role isolation failed");
  } finally {
    await runtime.end().catch(() => {});
  }
  // Authenticate each generated connection independently before protected publication.
  for (const [name, role] of [
    ["MANAGEMENT_DATABASE_URL", "clockgrove_management_reader"],
    ...(fixture
      ? [
          ["MCP_SECRETS_DATABASE_URL", "clockgrove_mcp_secrets"],
          ["RESEARCH_EXECUTOR_DATABASE_URL", "clockgrove_research_executor"],
        ]
      : []),
  ]) {
    const reader = new Client({ connectionString: connections[name] });
    let failed = false;
    reader.on("error", () => {
      failed = true;
    });
    try {
      await reader.connect();
      const identity = await reader.query(
        "SELECT current_user = $1 AND current_database() = $2 AS isolated",
        [role, config.resources.database.database],
      );
      if (identity.rows[0]?.isolated !== true) failed = true;
    } catch {
      failed = true;
    } finally {
      await reader.end().catch(() => {
        failed = true;
      });
    }
    assert(!failed, `${name} generated reader identity verification failed`);
  }
  // The world, from its repository's pack, and its test owner's access when the environment
  // declares one, created with the engine's own provisioning code
  // (apps/runtime/local/hosted-fixture.ts), including staging fixture author reconciliation.
  let outcome;
  try {
    await import("../../packages/simulator/cli/typescript-hooks.mjs");
    const { provisionHostedWorld, setHostedPlayerWords, setHostedWorldStarts } = await import(
      "../../apps/runtime/local/hosted-fixture.ts"
    );
    outcome = await provisionHostedWorld(
      world.directory,
      connections.MIGRATION_DATABASE_URL,
      config.authentication.testOwner,
      target,
    );
    if (config.privateWorlds)
      await setHostedWorldStarts(
        world.directory,
        connections.MIGRATION_DATABASE_URL,
        config.privateWorlds,
      );
    if (config.playerWords)
      await setHostedPlayerWords(
        world.directory,
        connections.MIGRATION_DATABASE_URL,
        config.playerWords,
      );
  } catch (error) {
    throw new assert.AssertionError({
      message: `world provisioning failed; ${worldFailureReason(error)}; other sensitive details withheld`,
    });
  }
  return outcome;
}
// Wrangler may have switched traffic even when its process exits unsuccessfully.
// Recovery has its own bounded call, including when the forward budget expired.
export async function activateRelease(previous, publish, restore, lock, destination) {
  const resume = async () => {
    try {
      await lock?.resumeSource();
    } catch (error) {
      // Keep the original deployment failure and report recovery separately.
      if (error instanceof assert.AssertionError) output.error(error.message);
      else output.error("write fence recovery failed; verify serving database");
    }
  };
  let candidateFence;
  try {
    if (destination) candidateFence = await lock.fenceCandidate(destination);
    await lock?.retireSource();
  } catch (error) {
    // No traffic has moved. Even an unacknowledged commit needs undoing.
    await resume();
    throw error;
  }
  try {
    await publish();
    await lock?.verify();
    await candidateFence?.verify();
    await lock?.markRetired();
  } catch (error) {
    // The restore below can fail for its own reason and end the deploy: say this one first.
    if (error instanceof assert.AssertionError) output.error(error.message);
    if (previous) {
      try {
        // A disconnected candidate may already have accepted writes.
        await candidateFence?.verify();
        await restore(previous.version);
      } catch (cause) {
        throw new ActivationUnknownError("Worker restore uncertain; verify serving binding", {
          cause,
        });
      }
      await resume();
      await candidateFence?.retire();
    }
    throw error;
  }
  if (candidateFence) {
    // A lost reply to DROP may mean the previous database is already empty.
    try {
      await lock.emptyRetiredSource(destination);
    } catch (cause) {
      throw new ActivationUnknownError(
        "Worker switched. Verify the retired database was emptied before any rollback.",
        { cause },
      );
    }
    await candidateFence.open();
  }
}

// The migration revokes privileges only on the candidate. LOGIN spans both slots.
export async function retireGuestLogin(phase, migrationEnv) {
  await phase(
    "retire previous guest login",
    "psql",
    ["--no-psqlrc", "--set=ON_ERROR_STOP=1", "--file=-"],
    {
      env: migrationEnv,
      input: `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clockgrove_guest_admission') THEN
    ALTER ROLE clockgrove_guest_admission NOLOGIN PASSWORD NULL;
  END IF;
END $$;`,
      explain: (_stdout, stderr) => roleCheckFailures(stderr),
    },
  );
}

/** Deploys DEPLOY_WORLD's DEPLOY_ENVIRONMENT; returns the deployment record and the environment. */
export async function runDeployment() {
  const target = required("DEPLOY_ENVIRONMENT");
  // The world repository whose environment this deploys (its directory).
  const world = await readWorld(required("DEPLOY_WORLD"));
  // Its state keys and resource names are the (world, environment) pair's own.
  const scope = deployScope(world, target);
  const candidate = required("DEPLOY_CANDIDATE");
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    candidate,
    "protected candidate mismatch",
  );
  const evidenceDirectory = required("CI_EVIDENCE_DIR");
  const manifest = await validateEvidence(
    JSON.parse(await readFile(path.join(evidenceDirectory, "evidence-manifest.json"), "utf8")),
    evidenceDirectory,
  );
  assertQualifiedCandidate(manifest, {
    candidate,
    tree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: root, encoding: "utf8" }).trim(),
    runId: required("QUALITY_RUN_ID"),
  });
  assert.equal(
    digest(JSON.stringify(await fileInventory(path.join(evidenceDirectory, "build")))),
    manifest.candidate.buildDigest,
    "qualified build digest mismatch",
  );
  const result = deploymentRecord(world, target, manifest);
  manifest.deployments.push(result);
  let temporary;
  let work;
  let store;
  let providerIpc;
  let connections;
  let config;
  const started = Date.now();
  const phase = (name, executable, args, options = {}) => {
    const tofu = executable === "tofu";
    return boundedDeploymentPhase(
      result,
      manifest.candidate,
      name,
      executable,
      args,
      Date.now() - started,
      {
        cwd: work,
        env: {
          ...env,
          ...cloudflareAccountEnv(config),
          ...(tofu ? hostedTofuEnv(env, providerIpc, work) : {}),
        },
        ...options,
      },
    );
  };
  try {
    for (const name of consumedSecrets) required(name);
    const environment = await readWorldEnvironment(world, target);
    config = environment.config;
    const fixture = await mcpFixtureWorker(
      world.directory,
      target,
      evidenceDirectory,
      config.safeIds.cloudflareAccountId,
    );
    assert.equal(
      Boolean(config.resources.database.roles.mcpSecrets),
      Boolean(fixture),
      "MCP provider login must be declared exactly for fixture staging",
    );
    const { secrets: declarations, wrangler } = environment;
    for (const name of consumedSecrets)
      assert(
        declarations.secrets.some((secret) => secret.name === name),
        `undeclared consumed secret ${name}`,
      );
    assertRoutingMetadata(config, target);
    // Facts that would otherwise stop the deploy only after provisioning and migrations, checked
    // while nothing has changed.
    assert(
      env.RUNTIME_SIGNING_SECRET.length >= 32 &&
        env.RUNTIME_SIGNING_SECRET.trim() === env.RUNTIME_SIGNING_SECRET,
      "invalid RUNTIME_SIGNING_SECRET",
    );
    const pack = await assertProvisionableWorld(world.directory, config);
    if (pack.reportRecipient) output.log(pack.reportRecipient);
    const telemetry = telemetrySecrets(
      env.TELEMETRY_OTLP_ENDPOINT,
      env.TELEMETRY_OTLP_HEADERS,
      pack.reportRecipient,
    );
    const keyring = artifactKeyring(env.ARTIFACT_KEYRING);
    const search = mediaSearchBindings(config, declarations, env, pack.world);
    const factory = await planFactory(config, declarations, env, root, world.directory);
    const gateway = modelGatewaySecrets(config, declarations, env);
    const player = playerDeployment(config, declarations, env, pack.world);
    const apps = await readMcpApps(config, world.directory, wrangler);
    if (player || factory?.container) await assertContainerAccess(config, env.CLOUDFLARE_API_TOKEN);
    const issuerKeys = trustedIssuerKeys(
      config.authentication.trustedIssuers,
      env.TRUSTED_ISSUER_KEYS,
    );
    if (workersDevSubdomainRequired(wrangler))
      await assertWorkersDevSubdomain(config, env.CLOUDFLARE_API_TOKEN);
    // A lock left by an interrupted run would fail the first plan with its output withheld, so it
    // is reported first by holder and age. It is never cleared here.
    store = stateStoreFor(scope, config, env);
    await assertUnlocked(store, scope);
    ({ temporary, work } = await stateWorkspace(scope, config, env));
    wrangler.account_id = config.safeIds.cloudflareAccountId;
    const wranglerBin = path.join(root, "node_modules/.bin/wrangler");
    await prepareMediaContainers(phase, wrangler, factory, player, wranglerBin);
    await withProviderIpc(work, async (ipc) => {
      providerIpc = ipc;
      await phase("OpenTofu initialization", "tofu", [
        "init",
        "-input=false",
        "-lockfile=readonly",
      ]);
      // Owned resources must be declared, and state must not have lost a duplicable one. Checked
      // before the first plan and again before a provision retry, since a failed apply can have
      // created a resource it did not record.
      const readInventory = async (attempt) => {
        const state = JSON.parse(
          await phase("read owned persisted resource identities", "tofu", ["show", "-json"], {
            attempt,
          }),
        );
        const owned = ownedInventory(state);
        const allowed = resourceAddresses(config);
        assert(
          owned.length <= allowed.size && owned.every((resource) => allowed.has(resource.address)),
          "persisted resource ownership bounds exceeded",
        );
        await assertNoUnrecordedDuplicates(config, env, owned, target);
        return {
          inventory: owned,
          credentials: priorDatabaseCredentials(state),
        };
      };
      const { inventory, credentials: priorCredentials } = await readInventory(1);
      const retiring = await needsMediaRetirement(
        config,
        world.slug,
        target,
        inventory,
        env.CLOUDFLARE_API_TOKEN,
      );
      const preserveBindings = inventory.some(
        (resource) => resource.address === "cloudflare_hyperdrive_config.world[0]",
      );
      const preservePublic = await verifyPriorActivation(
        config,
        env.CLOUDFLARE_API_TOKEN,
        inventory,
      );
      const baseOwner = inventory.some(({ address }) => address === "neon_database.world[0]")
        ? roleConnections(priorCredentials, config, { migrationsOnly: true }).MIGRATION_DATABASE_URL
        : undefined;
      assert(!preservePublic || baseOwner, "serving database missing from owned state");
      let undoRotation;
      const release = async (lock) => {
        const previous = preservePublic
          ? await servingWorker(config, env.CLOUDFLARE_API_TOKEN, inventory)
          : undefined;
        const live = previous?.slot ?? "world";
        const source = slotConfig(config, scope, live).resources.database.database;
        // Clean up leftover triggers from an interruption or rollback on
        // only the binding confirmed under the lock, even for a no-op release.
        if (previous) await lock.resumeSource(source);
        const change =
          baseOwner &&
          (await checkProvisioningCase({
            connectionString: databaseConnections({ owner: baseOwner }, source).owner,
            pack,
            target,
            config,
          }));
        const switchDatabase = previous && change;
        const slot = switchDatabase ? (live === "world" ? "alternate" : "world") : live;
        const candidateConfig = slotConfig(config, scope, slot);
        const destination = candidateConfig.resources.database.database;
        const alternate = hasAlternate(inventory) || slot === "alternate";
        const apply = async (stage, options = {}) => {
          await applyStage(stage, {
            work,
            phase,
            planArgs: [
              ...scopeVars(scope),
              `-var=alternate_database=${alternate}`,
              `-var=preserve_alternate_binding=${inventory.some(({ address }) => address === "cloudflare_hyperdrive_config.alternate[0]")}`,
              `-var=activation_stage=${stage}`,
              `-var=preserve_bindings=${preserveBindings}`,
              `-var=preserve_public_activation=${preservePublic}`,
              ...retainedZoneRulesetArgs(inventory, stage),
              ...retainRetiredResources(inventory, stage),
            ],
            review: (proposed) => verifyPlan(proposed, config, stage, preservePublic),
            ...options,
          });
          // Only a passed apply is backed up.
          const backup = await backupState(store, scope, `${stage}-${candidate.slice(0, 12)}`);
          output.log(`state backup: ${store.bucket}/${backup}`);
        };
        await apply("provision", provisionOptions(store, scope, readInventory));
        const credentials = JSON.parse(
          await phase("owned generated role credentials", "tofu", [
            "output",
            "-json",
            "database_credentials",
          ]),
        );
        connections = databaseConnections(roleConnections(credentials, config), destination);
        const rolePasswords = restrictedRolePasswords(credentials, config);
        await awaitNeonOperations(credentials.project_id, env.NEON_API_KEY, { since: started });
        const migrator = new URL(connections.MIGRATION_DATABASE_URL);
        const migrationEnv = {
          ...env,
          PGHOST: migrator.hostname,
          PGPORT: migrator.port || "5432",
          PGDATABASE: decodeURIComponent(migrator.pathname.slice(1)),
          PGUSER: decodeURIComponent(migrator.username),
          PGPASSWORD: decodeURIComponent(migrator.password),
          PGSSLMODE: "verify-full",
          // libpq's verify-full otherwise looks for ~/.postgresql/root.crt, which a hosted runner
          // lacks, so psql never connects. "system" (libpq 16+) trusts the OS certificate store,
          // as node-postgres already does for the deploy's other database checks.
          PGSSLROOTCERT: "system",
        };
        if (previous) {
          // Verify the serving credentials before players have to wait.
          const readers = databaseConnections(roleConnections(priorCredentials, config), source);
          await Promise.all(
            Object.entries(readers)
              .filter(([name]) => name !== "MIGRATION_DATABASE_URL")
              .map(async ([name, connectionString]) => {
                const client = new Client({ connectionString });
                client.on("error", () => {});
                try {
                  await client.connect();
                } catch {
                  assert.fail(
                    `serving ${name} credentials unavailable; check the pre-deploy state backup`,
                  );
                } finally {
                  await client.end().catch(() => {});
                }
              }),
          );
        }
        if (switchDatabase) {
          await prepareDatabase({
            source,
            destination,
            change,
            phase,
            work,
            migrationEnv,
            freeze: lock.freeze,
          });
        }
        if (previous) {
          // SQL logins are project-wide. Arm recovery just before rotating them.
          const prior = restrictedRolePasswords(priorCredentials, config);
          if (Object.keys(prior).some((key) => prior[key] !== rolePasswords[key])) {
            undoRotation = async () => {
              const restored = await stoppable(
                "psql",
                ["--no-psqlrc", "--set=ON_ERROR_STOP=1", "--single-transaction", "--file=-"],
                {
                  env: { ...migrationEnv, PGDATABASE: source },
                  input: await deploymentRolesInput(prior),
                  timeoutMs: tofuLimits.callSeconds * 1000,
                },
              );
              assert(restored.status === 0, "serving role restoration failed");
            };
          }
        }
        const outcome = await deployDatabase({
          phase,
          log: (line) => output.log(line),
          config: candidateConfig,
          target,
          world,
          fixture,
          connections,
          rolePasswords,
          migrationEnv,
        });
        if (switchDatabase && change === "recreate")
          output.log(`${target} database recreated in the inactive database (disposable data)`);
        output.log(`world: ${outcome}`);
        await apply("bindings");
        const hyperdrive = JSON.parse(
          await phase("Hyperdrive identity", "tofu", [
            "output",
            "-json",
            slot === "world" ? "hyperdrive_id" : "alternate_hyperdrive_id",
          ]),
        );
        wrangler.main = path.join(evidenceDirectory, "build/worker/cloudflare-entry.js");
        wrangler.hyperdrive = [{ binding: "HYPERDRIVE", id: hyperdrive }];
        const limits = requestLimits(config, scope);
        wrangler.ratelimits = limits.ratelimits;
        wrangler.vars = {
          ...workerVariables(config, wrangler.vars, wrangler.keep_vars === true),
          ...limits.vars,
          ...gateway.vars,
          ...search.vars,
        };
        output.log(`allowSwearing: ${wrangler.vars.ALLOW_SWEARING}`);
        assert.equal(
          config.authentication.providerEnvironment,
          target,
          "provider environment mismatch",
        );
        await publishFactoryAssets(
          factory,
          phase,
          wranglerBin,
          config.resources.buckets.assets,
          work,
          pack.media,
        );
        const definition = await publishGuestDefinition(
          phase,
          wranglerBin,
          world.directory,
          config.resources.buckets.assets,
          work,
          wrangler,
        );
        if (definition) output.log(`guest definition: ${definition}`);
        await publishMcpApps(
          phase,
          wranglerBin,
          config.resources.buckets.assets,
          work,
          apps,
          (stdout, stderr) => wranglerDiagnostics(`${stdout ?? ""}\n${stderr ?? ""}`),
        );
        for (const app of mcpAppsReport(apps)) output.log(`mcp app: ${JSON.stringify(app)}`);
        wrangler.vars = {
          ...guestVariables(wrangler.vars, definition),
          ...mcpAppVariables(apps),
        };
        const wranglerFile = path.join(work, "wrangler.json");
        await writeFile(wranglerFile, JSON.stringify(wrangler));
        if (fixture) {
          const file = path.join(work, "wrangler-mcp.json");
          await writeFile(file, JSON.stringify(fixture));
          await phase(
            "Wrangler MCP fixture publication",
            wranglerBin,
            ["deploy", "--config", file, "--no-bundle"],
            {
              explain: (stdout, stderr) => wranglerDiagnostics(`${stdout ?? ""}\n${stderr ?? ""}`),
            },
          );
        }
        if (switchDatabase && change === "recreate") await lock.freeze(source);
        await lock?.verify();
        await activateRelease(
          previous,
          async () => {
            await publishWorker(phase, wranglerBin, wranglerFile, {
              ...workerSecrets(
                env.RUNTIME_SIGNING_SECRET,
                connections,
                issuerKeys,
                keyring,
                Boolean(fixture),
                demoGatewayKey(config, env),
              ),
              ...gateway.secrets,
              ...factory?.secrets,
              ...search.secrets,
              ...player?.secrets,
              ...telemetry,
            });
            if (retiring) {
              const { removed, left } = await retireMediaService(
                config,
                world.slug,
                target,
                env.CLOUDFLARE_API_TOKEN,
              );
              for (const part of removed) output.log(`retired: ${part}`);
              for (const other of left) output.log(`left unrelated ${other}`);
            }
            await apply("routing");
            if (switchDatabase) {
              const serving = await servingWorker(config, env.CLOUDFLARE_API_TOKEN, [
                { address: `cloudflare_hyperdrive_config.${slot}[0]`, id: hyperdrive },
              ]);
              assert.equal(serving.slot, slot, "Worker did not switch databases");
            }
          },
          async (version) => {
            const restored = await stoppable(
              wranglerBin,
              ["versions", "deploy", `${version}@100%`, "--yes", "--config", wranglerFile],
              {
                cwd: work,
                env: { ...env, ...cloudflareAccountEnv(config) },
                timeoutMs: tofuLimits.callSeconds * 1000,
              },
            );
            assert(
              restored.status === 0,
              `Worker rollback failed; verify serving version ${version}`,
            );
            output.log(`restored Worker version ${version}`);
          },
          lock,
          switchDatabase ? destination : undefined,
        );
        // Traffic has committed. A cleanup failure must not undo the live credentials.
        undoRotation = undefined;
        await retireGuestLogin(phase, migrationEnv);
        result.status = "passed";
      };
      if (!baseOwner) return release();
      await withReleaseLock(
        baseOwner,
        async (lock) => {
          try {
            await release(lock);
          } catch (error) {
            if (!(error instanceof ActivationUnknownError)) await undoRotation?.();
            throw error;
          }
        },
        output.error,
        output.log,
      );
    });
  } catch (error) {
    // A lock still held after a failed OpenTofu phase, or one stopped at its time limit, is named,
    // since that phase's output is not.
    const last = result.phases.at(-1);
    if (
      store &&
      last &&
      last.status !== "passed" &&
      (last.command[0].startsWith("OpenTofu") || last.reason === "timeout")
    )
      await readLock(store, scope)
        .then((lock) => lock && output.error(describeLock(scope, store, lock)))
        .catch(() => {});
    result.status = failedDeploymentStatus(result.phases, Boolean(work));
    throw error;
  } finally {
    await validateEvidence(manifest, evidenceDirectory);
    await writeFile(
      path.join(evidenceDirectory, "evidence-manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
    // Saved plans hold generated credentials; state lives only in the R2 bucket.
    connections = undefined;
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
  return { result, config };
}
