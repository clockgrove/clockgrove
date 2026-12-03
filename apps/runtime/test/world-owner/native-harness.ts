import { randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type CanonicalNode,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/application";
import { type CommandEnvelope } from "@clockgrove/contracts";
import type { HydratedWorldOwner, PostgreSqlClient } from "@clockgrove/persistence";
import { Agent, fetch, type Response, type WebSocket } from "undici";
import { expect } from "vitest";
import { REPO_ROOT } from "../../../../packages/simulator/cli/repo.js";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { applyMigrations, psql, withDisposableDatabase } from "../../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { ownedSubprocess, withSubprocessDeadline } from "../../../../scripts/lib/subprocess.mjs";
import { TEST_ISSUER } from "../../local/test-issuer.js";
import type { LifecycleWorkflowInstance } from "../../src/cloudflare-entry.js";
import type { RuntimeInitializationResult } from "../../src/types.js";
import { FIXTURE_SUBJECTS, fixtureIssuer, fixtureToken } from "../living-hall-fixture.js";
import {
  type DatabaseFixture,
  packDirectory,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "../world-fixture.js";
import { recordWave5Observability } from "./wave5-observability.js";

const require = createRequire(import.meta.url);
const wranglerPackage = require.resolve("wrangler/package.json");
const { Miniflare, convertV4MiniflareOptions } = createRequire(wranglerPackage)("miniflare");
const fixtureVariable = "CLOCKGROVE_WORLD_OWNER_FIXTURE";
// One connection per request. workerd closes an idle keep-alive connection after 5 s; a request
// that reuses it after the test's event loop was blocked longer (an in-process kernel step) races
// that close and fails with "other side closed".
const freshConnections = new Agent({ pipelining: 0 });

interface NativeFixture extends DatabaseFixture {
  readonly owner: string;
  readonly output: string;
  readonly entry: string;
  readonly port: number;
  readonly packName: string;
  readonly queues: boolean;
}
interface BridgedFixture extends DatabaseFixture {
  withLoopbackTransport<T>(
    operation: (port: number) => Promise<T>,
    bridgeConnections?: number,
  ): Promise<T>;
}
interface NativeRuntime {
  readonly ready: Promise<URL>;
  dispose(): Promise<void>;
  dispatchFetch(
    url: string,
    init: {
      readonly headers: Readonly<Record<string, string>>;
      readonly method?: string;
      readonly body?: string;
    },
  ): Promise<NativeUpgradeResponse>;
  getWorker(): Promise<{ scheduled(options: { readonly cron: string }): Promise<unknown> }>;
}
/** The canonical PostgreSQL state `durable()` compares: one text value, unchanged by a refused effect. */
export const DURABLE_SNAPSHOT =
  "SELECT jsonb_build_object('states',(SELECT jsonb_agg(to_jsonb(s) ORDER BY partition_id) FROM clockgrove.partition_states s),'schedules',(SELECT jsonb_agg(to_jsonb(s) ORDER BY schedule_id,idempotency_key) FROM clockgrove.partition_schedules s),'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY command_id) FROM clockgrove.command_receipts r),'decisions',(SELECT jsonb_agg(to_jsonb(d) ORDER BY authority_decision_id) FROM clockgrove.authority_decisions d),'events',(SELECT jsonb_agg(to_jsonb(e) ORDER BY partition_sequence) FROM clockgrove.events e),'dispatches',(SELECT jsonb_agg(to_jsonb(d) ORDER BY dispatch_id) FROM clockgrove.event_dispatches d),'partitionHeads',(SELECT jsonb_agg(jsonb_build_array(tenant_id,timeline_id,partition_id,head_sequence) ORDER BY tenant_id,timeline_id,partition_id) FROM clockgrove.timeline_partitions),'streamHeads',(SELECT jsonb_agg(jsonb_build_array(tenant_id,stream_id,current_sequence) ORDER BY tenant_id,stream_id) FROM clockgrove.streams))::text";
/** The deployment secret the native worker keys usage webhook signing secrets with. */
export const NATIVE_USAGE_WEBHOOK_SECRET = "native-usage-webhook-secret";

export interface NativeResponse {
  readonly status: number;
  readonly body: unknown;
}
export interface NativeSocket extends Pick<WebSocket, "send" | "close" | "addEventListener"> {
  accept(): void;
}
export interface NativeUpgradeResponse
  extends Pick<Response, "status" | "headers" | "json" | "text"> {
  readonly webSocket: NativeSocket | null;
}
export interface NativeWorldOwner {
  readonly fixture: DatabaseFixture;
  origin(): Promise<string>;
  fetch(request: Request): Promise<globalThis.Response>;
  readonly world: Awaited<ReturnType<typeof testWorld>>;
  readonly packName: string;
  readonly scope: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly spaceId: string;
  };
  readonly sql: (sql: string) => Promise<string>;
  /**
   * A fresh token from the owner's trusted test issuer, issued at the owner's clock, for a named
   * fixture credential (`local-reader-session`, `outsider-session-token`); any other credential is
   * returned unchanged. `request`, `submit` and `upgrade` resolve these names themselves; `fetch`
   * sends its request as it is (the world MCP server's Better Auth routes take the seeded sessions).
   */
  token(credential?: string): Promise<string>;
  withSqlClient<T>(operation: (client: PostgreSqlClient) => Promise<T>): Promise<T>;
  submit(
    command: CommandEnvelope<string, unknown>,
    overrides?: Readonly<Record<string, unknown>>,
    credential?: string,
  ): Promise<NativeResponse>;
  request(
    path: string,
    body: unknown,
    credential?: string,
    signal?: AbortSignal,
  ): Promise<NativeResponse>;
  upgrade(path: string, headers?: Readonly<Record<string, string>>): Promise<NativeUpgradeResponse>;
  replace(
    loseLocalStorage?: boolean,
    disableProvisioningFaults?: boolean,
    disableProvisioningLaunch?: boolean,
  ): Promise<void>;
  /** Restores the database to its provisioned state and starts a runtime with empty local storage. */
  reset(): Promise<void>;
  durable(): Promise<string>;
  enqueue(body: unknown): Promise<void>;
  logs(): readonly string[];
  /** Fires one Cron Trigger: the recoveries by default. */
  reconcileDispatches(cron?: string): Promise<unknown>;
  /** The runtime's wall clock (issue 625), kept across `replace` and `reset`. */
  readonly clock: NativeClock;
}

/**
 * The test's control of the native owner's wall clock. It runs ahead of the platform's time by an
 * offset that only grows; an advance moves every armed Durable Object alarm earlier by the same
 * amount, so an alarm the clock passes is delivered by workerd at once, without a real wait.
 */
export interface NativeClock {
  /** The owner's current wall-clock time in epoch milliseconds. */
  now(): number;
  /** Advances the clock by `ms` (at least 0). */
  advance(ms: number): Promise<void>;
  /** Advances the clock to `at`, which may not be earlier than `now()`. */
  set(at: number): Promise<void>;
}

/** A parent owns the database/bridge/storage; its bounded child owns workerd and all descendants. */
export async function runNativeWorldOwnerProcess(
  testFile: string,
  packName = "fixture",
  {
    vitestConfig = "apps/runtime/vitest.runtime.config.ts",
    timeoutMs = 120_000,
    inheritOutput = false,
    queues = false,
    provision = true,
    /** Runs on the provisioned database before it becomes the pristine copy `reset` restores. */
    prepare = async (_fixture: DatabaseFixture): Promise<void> => undefined,
    /** Concurrent loopback connections to PostgreSQL (16 by default); the server allows 16 more. */
    connections = undefined as number | undefined,
    /** Runs only the child's tests whose names match (Vitest's `-t`); every test by default. */
    testNamePattern = undefined as string | undefined,
  } = {},
): Promise<void> {
  await withSubprocessDeadline(async () => {
    const owner = await mkdtemp(path.join(tmpdir(), "clockgrove-world-owner-"));
    let bundling: ReturnType<typeof ownedSubprocess> | undefined;
    try {
      const config = path.join(owner, "wrangler.json");
      const output = path.join(owner, "bundle");
      await writeFile(
        config,
        JSON.stringify({
          name: "world-owner",
          main: path.join(import.meta.dirname, "native.worker.ts"),
          compatibility_date: "2026-10-01",
          compatibility_flags: ["nodejs_compat"],
        }),
      );
      // The Worker bundles while the disposable cluster starts and migrates (issue 580); the
      // bundle is awaited before the child needs it and before the directory is removed.
      bundling = ownedSubprocess(
        process.execPath,
        [
          path.join(path.dirname(wranglerPackage), "bin/wrangler.js"),
          "deploy",
          "--dry-run",
          "--config",
          config,
          "--outdir",
          output,
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: owner,
            XDG_CONFIG_HOME: owner,
            WRANGLER_SEND_METRICS: "false",
            CI: "true",
          },
        },
      );
      const bundle = bundling;
      const bundledEntry = async () => {
        const bundled = await bundle;
        expect(bundled.error, bundled.stderr).toBeUndefined();
        expect(bundled.status, bundled.stderr).toBe(0);
        const entries = (await readdir(output)).filter((name) => name.endsWith(".js"));
        expect(entries.length).toBe(1);
        const entry = entries[0];
        if (entry === undefined) throw new Error("native bundle entry missing");
        return entry;
      };
      await withDisposableDatabase(
        async (fixture: BridgedFixture) => {
          await applyMigrations(fixture.tools, fixture.environment);
          const world = await testWorld(packName);
          if (provision) await provisionTestWorld(fixture, world, "principal-runtime");
          else
            await truthOf(fixture)(
              `INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('${world.birth.world.tenantId}', 'test');
             INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('${world.birth.world.tenantId}', 'principal-runtime')`,
            );
          await truthOf(fixture)("UPDATE clockgrove.timeline_partitions SET routing_epoch=1");
          const scope = world.birth.world;
          const space = world.birth.spaces[0];
          if (space === undefined) throw new Error("native pack requires a space");
          const authentication = (
            await readFile(
              new URL("../../../../db/fixtures/authentication-readers.sql", import.meta.url),
              "utf8",
            )
          )
            .replaceAll("tenant-runtime", scope.tenantId)
            .replaceAll("world-runtime", scope.worldId)
            .replaceAll("timeline-runtime", scope.timelineId)
            .replaceAll("space-runtime", space.spaceId)
            .replace(
              "ARRAY['runtime:no-op']",
              "ARRAY['runtime:no-op','runtime:world-command','runtime:world-clock']",
            )
            .replace('["operator_evidence"]', '["public_scene","operator_evidence"]');
          await psql(
            fixture.tools,
            fixture.environment,
            provision
              ? authentication
              : authentication.split("INSERT INTO clockgrove.world_memberships")[0],
          );
          const identityRows = authentication.split("INSERT INTO clockgrove.world_memberships")[0];
          if (identityRows === undefined)
            throw new Error("authentication identity fixture missing");
          await psql(
            fixture.tools,
            fixture.environment,
            identityRows
              .replaceAll("local-subject", "outsider-subject")
              .replaceAll("local-reader-session", "outsider-session-token")
              .replaceAll("local-session", "outsider-session")
              .replaceAll("reader@example.test", "outsider@example.test")
              .replaceAll("principal-runtime", "principal-outsider")
              .replaceAll("identity-runtime", "identity-outsider"),
          );
          // Runtime requests carry the test issuer's tokens; the world MCP server's Better Auth
          // users stay linked under the provider environment, with identities of their own.
          await truthOf(fixture)(
            `UPDATE clockgrove_management.identity_links SET issuer='${TEST_ISSUER}' WHERE issuer='local';
             INSERT INTO clockgrove_management.identity_links
               SELECT 'local', subject, external_identity_id || '-mcp', principal_id, NULL
               FROM clockgrove_management.identity_links WHERE issuer='${TEST_ISSUER}'`,
          );
          await prepare(fixture);
          // The provisioned database, for reset between scenario runs (no connection is open here).
          await truthOf(
            fixture,
            "postgres",
          )("CREATE DATABASE clockgrove_pristine TEMPLATE clockgrove");
          const entry = await bundledEntry();
          // The child must not write the parent's Qualification evidence.
          const { CLOCKGROVE_WAVE2_EVIDENCE: _evidence, ...inherited } = process.env;
          await fixture.withLoopbackTransport(async (port) => {
            const result = await ownedSubprocess(
              process.execPath,
              [
                path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs"),
                "run",
                "--config",
                vitestConfig,
                testFile,
                ...(testNamePattern === undefined ? [] : ["-t", testNamePattern]),
                ...(process.env.CLOCKGROVE_WAVE4_CHILD_RESULTS
                  ? [
                      "--reporter=default",
                      "--reporter=json",
                      `--outputFile.json=${path.join(process.env.CLOCKGROVE_WAVE4_CHILD_RESULTS, `${testFile.replaceAll("/", "-")}-${randomUUID()}.results.json`)}`,
                    ]
                  : []),
              ],
              {
                cwd: REPO_ROOT,
                timeoutMs,
                // Issue 457: echoed live rather than inherited, so the child's stderr (its failed
                // assertion) is in the message below when it exits non-zero.
                echo: inheritOutput,
                env: {
                  ...inherited,
                  [fixtureVariable]: JSON.stringify({
                    tools: fixture.tools,
                    environment: fixture.environment,
                    owner,
                    output,
                    entry,
                    port,
                    packName,
                    queues,
                  }),
                },
              },
            );
            if (!inheritOutput) process.stdout.write(result.stdout + result.stderr);
            // An echoed child's output is already in the log in full; `ownedSubprocess` returns
            // only its last 16 KiB, where Vitest reports the failed test.
            expect(result.error, result.stderr).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
          }, connections);
          expect(
            await truthOf(fixture)(
              "SELECT count(*) FROM pg_stat_activity WHERE usename IN ('clockgrove_runtime','clockgrove_auth_verifier','clockgrove_management_reader','clockgrove_world_reader')",
            ),
          ).toBe("0");
        },
        {
          deadlineMs: timeoutMs + 30_000,
          ...(connections === undefined ? {} : { maxConnections: connections + 16 }),
        },
      );
    } finally {
      await bundling;
      await rm(owner, { recursive: true, force: true });
      await expect(access(owner)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, timeoutMs + 60_000);
}

/** Each Durable Object with local storage, by binding, from the runtime's persistence directory. */
async function durableObjects(
  persistence: string,
): Promise<Record<"WORLD_DO" | "SPACE_DO" | "ACTOR_AGENT_DO", string[]>> {
  const objects = { WORLD_DO: [], SPACE_DO: [], ACTOR_AGENT_DO: [] } as Record<
    "WORLD_DO" | "SPACE_DO" | "ACTOR_AGENT_DO",
    string[]
  >;
  const classes = { WorldDO: "WORLD_DO", SpaceDO: "SPACE_DO", ActorAgentDO: "ACTOR_AGENT_DO" };
  const files = await readdir(persistence, { recursive: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const file of files) {
    const match = /([\w-]+)[\\/]([0-9a-f]{64})\.sqlite$/u.exec(file);
    const binding = Object.entries(classes).find(([name]) => match?.[1]?.endsWith(`-${name}`));
    if (match?.[2] !== undefined && binding !== undefined)
      objects[binding[1] as keyof typeof objects].push(match[2]);
  }
  return objects;
}

export function isNativeWorldOwnerChild(): boolean {
  return process.env[fixtureVariable] !== undefined;
}

/** Finite real-provider surface reused by owner safety and downstream scenario parity. */
export async function withNativeWorldOwner(
  operation: (owner: NativeWorldOwner) => Promise<void>,
  {
    mcp = false,
    /** The world's context settings (`WORLD_MODEL_CONFIG`'s `context`), over the pack's model. */
    context = undefined as object | undefined,
    /** The world's approver (`WORLD_APPROVER`) over its `runtime.json`; `null` configures none. */
    approver = undefined as object | null | undefined,
  } = {},
): Promise<void> {
  const inherited = process.env[fixtureVariable];
  if (inherited === undefined)
    throw new Error("run this journey through runNativeWorldOwnerProcess");
  const fixture = JSON.parse(inherited) as NativeFixture;
  const runtimeSource = JSON.parse(
    await readFile(
      path.resolve(REPO_ROOT, "worlds", packDirectory(fixture.packName), "runtime.json"),
      "utf8",
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "{}";
      throw error;
    }),
  );
  const worldApprover = approver === undefined ? runtimeSource.approver : approver;
  const worldBindings = {
    ...(worldApprover == null ? {} : { WORLD_APPROVER: JSON.stringify(worldApprover) }),
    ...(runtimeSource.model === undefined
      ? {}
      : {
          WORLD_MODEL_CONFIG: JSON.stringify({
            ...runtimeSource.model,
            ...(context === undefined ? {} : { context }),
          }),
        }),
  };
  const world = await testWorld(fixture.packName);
  const space = world.birth.spaces[0];
  if (space === undefined) throw new Error("native pack requires a space");
  const scope = {
    tenantId: world.birth.world.tenantId,
    worldId: world.birth.world.worldId,
    timelineId: world.birth.world.timelineId,
    spaceId: space.spaceId,
  };
  const sql = truthOf(fixture);
  const cluster = truthOf(fixture, "postgres");
  const persistence = path.join(fixture.owner, "storage");
  const fixtureSecret = "local-reader-verification".repeat(2);
  const issuer = await fixtureIssuer();
  let runtime: NativeRuntime | undefined;
  let provisioningFaultsDisabled = false;
  let provisioningLaunchDisabled = false;
  let clockOffsetMs = 0;
  // The test SpaceDO restores its perception fault only within this session (issue 616).
  const ownerSession = randomUUID();
  const connection = (role: string) => {
    const url = new URL(`postgres://${role}@127.0.0.1:${fixture.port}/clockgrove`);
    url.password = fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-");
    return url.toString();
  };
  const logs: string[] = [];
  const start = () => {
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        name: "world-owner",
        host: "127.0.0.1",
        rootPath: fixture.owner,
        modulesRoot: fixture.output,
        modules: true,
        scriptPath: path.join(fixture.output, fixture.entry),
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["nodejs_compat"],
        resourcePersistencePath: persistence,
        cf: false,
        handleStructuredLogs: (log: { readonly message: string }) => logs.push(log.message),
        durableObjects: {
          WORLD_DO: { className: "WorldDO", useSQLite: true },
          SPACE_DO: { className: "SpaceDO", useSQLite: true },
          ACTOR_AGENT_DO: { className: "ActorAgentDO", useSQLite: true },
        },
        ...(fixture.queues
          ? {
              queueProducers: {
                WORLD_REACTIONS_QUEUE: "rw-production-world-reactions",
                WORLD_REACTIONS_DLQ: "rw-production-world-reactions-dlq",
                ...(process.env.NATIVE_RESEARCH_ORIGIN
                  ? {
                      EXTERNAL_EFFECTS_QUEUE: "rw-production-external-effects",
                      EXTERNAL_EFFECTS_DLQ: "rw-production-external-effects-dlq",
                    }
                  : {}),
              },
              queueConsumers: {
                "rw-production-world-reactions": {
                  maxBatchTimeout: 0,
                  maxRetries: 30,
                  deadLetterQueue: "rw-production-world-reactions-dlq",
                },
                "rw-production-world-reactions-dlq": { maxBatchTimeout: 0 },
                ...(process.env.NATIVE_RESEARCH_ORIGIN
                  ? {
                      "rw-production-external-effects": {
                        maxBatchTimeout: 0,
                        maxRetries: 30,
                        deadLetterQueue: "rw-production-external-effects-dlq",
                      },
                      "rw-production-external-effects-dlq": { maxBatchTimeout: 0 },
                    }
                  : {}),
              },
            }
          : {}),
        serviceBindings: {
          PROVISIONING_ENTRY: { name: "world-owner", entrypoint: "WorldProvisioningEntrypoint" },
        },
        workflows: {
          WORLD_CATCH_UP_WORKFLOW: {
            name: "native-world-catch-up",
            className: "WorldCatchUpWorkflow",
          },
          ...(!provisioningLaunchDisabled
            ? {
                WORLD_PROVISIONING_WORKFLOW: {
                  name: "native-world-provisioning",
                  className: "WorldProvisioningWorkflow",
                },
              }
            : {}),
          WORLD_READINESS_WORKFLOW: {
            name: "native-world-readiness",
            className: "WorldReadinessWorkflow",
          },
        },
        hyperdrives: { HYPERDRIVE: connection("clockgrove_runtime") },
        r2Buckets: { ARTIFACTS_BUCKET: "rw-local-artifacts" },
        bindings: {
          ...worldBindings,
          ...(process.env.NATIVE_WAKE_TRIAGE_FULL_TURN_COST_MICROUSD === undefined
            ? {}
            : {
                NATIVE_WAKE_TRIAGE_FULL_TURN_COST_MICROUSD:
                  process.env.NATIVE_WAKE_TRIAGE_FULL_TURN_COST_MICROUSD,
              }),
          ...(process.env.NATIVE_MODERATION_SHADOW_SCRIPTED_TURNS === undefined
            ? {}
            : {
                NATIVE_MODERATION_SHADOW_SCRIPTED_TURNS:
                  process.env.NATIVE_MODERATION_SHADOW_SCRIPTED_TURNS,
              }),
          ...(process.env.MODERATION_SHADOW_CONFIG === undefined
            ? {}
            : { MODERATION_SHADOW_CONFIG: process.env.MODERATION_SHADOW_CONFIG }),
          ...(process.env.NATIVE_MODERATION_SHADOW_SCRIPT === undefined
            ? {}
            : { NATIVE_MODERATION_SHADOW_SCRIPT: process.env.NATIVE_MODERATION_SHADOW_SCRIPT }),
          ...Object.fromEntries(
            [
              "ACTOR_REPLY_SHADOW_CONFIG",
              "NATIVE_ACTOR_REPLY_SHADOW_SCRIPT",
              "CONVERSATION_MESSAGE_LIMIT",
              "ACTIVATION_EVENT_PAGE",
            ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
          ),
          ...(process.env.WAKE_TRIAGE_CONFIG === undefined
            ? {}
            : { WAKE_TRIAGE_CONFIG: process.env.WAKE_TRIAGE_CONFIG }),
          ...(process.env.NATIVE_WAKE_TRIAGE_SCRIPT === undefined
            ? {}
            : { NATIVE_WAKE_TRIAGE_SCRIPT: process.env.NATIVE_WAKE_TRIAGE_SCRIPT }),
          ...((process.env.CLOCKGROVE_WAKE_TRIAGE_LIVE !== "1" &&
            process.env.CLOCKGROVE_MODERATION_SHADOW_LIVE !== "1") ||
          process.env.AI_GATEWAY_API_KEY === undefined
            ? {}
            : { AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY }),
          ...(process.env.NATIVE_RESEARCH_ORIGIN
            ? {
                NATIVE_RESEARCH_ORIGIN: process.env.NATIVE_RESEARCH_ORIGIN,
                NATIVE_RESEARCH_DATABASE_URL: connection("clockgrove_admin"),
              }
            : {}),
          ...(process.env.NATIVE_USAGE_ADMISSION_ORIGIN
            ? { NATIVE_USAGE_ADMISSION_ORIGIN: process.env.NATIVE_USAGE_ADMISSION_ORIGIN }
            : {}),
          NATIVE_PROVISIONING_FAULTS_DISABLED: provisioningFaultsDisabled,
          NATIVE_OWNER_SESSION: ownerSession,
          NATIVE_CLOCK_OFFSET_MS: String(clockOffsetMs),
          ...(mcp ? { MCP_AUTH_DATABASE_URL: connection("clockgrove_mcp_auth_writer") } : {}),
          MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader"),
          WORLD_AUTHORIZATION_DATABASE_URL: connection("clockgrove_world_reader"),
          BETTER_AUTH_SECRET: fixtureSecret,
          TRUSTED_ISSUERS: JSON.stringify([issuer.setting]),
          USAGE_WEBHOOK_SECRET: NATIVE_USAGE_WEBHOOK_SECRET,
          ARTIFACT_KEYRING: JSON.stringify({
            version: 1,
            current: "native-kek-1",
            keys: { "native-kek-1": Buffer.alloc(32, 7).toString("base64url") },
          }),
          AUTH_ORIGIN: "https://auth.example.test",
          PROVIDER_ENVIRONMENT: "local",
          WORLD_REACTIONS_QUEUE_NAME: "rw-production-world-reactions",
          COGNITIVE_INDEXING_QUEUE_NAME: "rw-production-cognitive-indexing",
          EXTERNAL_EFFECTS_QUEUE_NAME: "rw-production-external-effects",
        },
      }),
    );
  };
  const stop = async () => {
    const previous = runtime;
    runtime = undefined;
    await previous?.dispose();
  };
  const token = (credential = "local-reader-session") =>
    fixtureToken(credential, { issuedAt: Math.floor((Date.now() + clockOffsetMs) / 1000) });
  /** Header values with each named fixture credential replaced by a fresh token. */
  const withTokens = async (headers: Readonly<Record<string, string>>) => {
    const resolved: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      let next = value;
      for (const named of Object.keys(FIXTURE_SUBJECTS))
        if (next.includes(named)) next = next.replaceAll(named, await token(named));
      resolved[name] = next;
    }
    return resolved;
  };
  const request: NativeWorldOwner["request"] = async (
    pathname,
    body,
    credential = "local-reader-session",
    // Longer than one kernel call may hold its transaction (30 s), so the owner's bound decides.
    signal = AbortSignal.timeout(45_000),
  ) => {
    if (runtime === undefined) throw new Error("native runtime stopped");
    const response = await fetch(new URL(pathname, await runtime.ready), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await token(credential)}`,
        "x-correlation-id": "native-world-owner",
      },
      body: JSON.stringify(body),
      signal,
      dispatcher: freshConnections,
    });
    if (!response.headers.get("content-type")?.includes("application/json"))
      throw new Error(await response.text());
    return { status: response.status, body: await response.json() };
  };
  const advance = async (ms: number) => {
    if (!(ms >= 0)) throw new RangeError(`the native clock only advances: ${ms} ms`);
    clockOffsetMs += ms;
    const response = await request("/test/clock", {
      offsetMs: clockOffsetMs,
      shiftMs: ms,
      objects: await durableObjects(persistence),
    });
    expect(response.status).toBe(200);
  };
  /**
   * Hands a restarted runtime the test clock's offset at once, so an entry that is not a `fetch`
   * (a resumed Workflow) reads the test's clock too; each Durable Object also boots it before its
   * production constructor runs (issue 625).
   */
  const restart = async () => {
    start();
    if (clockOffsetMs === 0) return;
    const response = await request("/test/clock", {
      offsetMs: clockOffsetMs,
      shiftMs: 0,
      objects: { WORLD_DO: [], SPACE_DO: [], ACTOR_AGENT_DO: [] },
    });
    expect(response.status).toBe(200);
  };
  start();
  try {
    await operation({
      clock: {
        now: () => Date.now() + clockOffsetMs,
        advance,
        set: (at) => advance(at - (Date.now() + clockOffsetMs)),
      },
      fixture,
      fetch: async (request) => {
        if (runtime === undefined) throw new Error("native runtime stopped");
        const response = await runtime.dispatchFetch(request.url, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          ...(request.body === null ? {} : { body: await request.text() }),
        });
        return new globalThis.Response(
          [204, 205, 304].includes(response.status) ? null : await response.text(),
          {
            status: response.status,
            headers: response.headers,
          },
        );
      },
      origin: async () => {
        if (runtime === undefined) throw new Error("native runtime stopped");
        return (await runtime.ready).origin;
      },
      world,
      packName: fixture.packName,
      scope,
      sql,
      token,
      request,
      upgrade: async (pathname, headers = {}) => {
        if (runtime === undefined) throw new Error("native runtime stopped");
        return runtime.dispatchFetch(new URL(pathname, await runtime.ready).toString(), {
          headers: { upgrade: "websocket", ...(await withTokens(headers)) },
        });
      },
      logs: () => logs,
      enqueue: async (body) => {
        if (runtime === undefined || !fixture.queues) throw new Error("native Queue unavailable");
        const response = await request("/dispatches/enqueue", body);
        expect(response).toEqual({ status: 200, body: { disposition: "enqueued" } });
      },
      reconcileDispatches: async (cron = "*/5 * * * *") => {
        if (runtime === undefined) throw new Error("native runtime stopped");
        return (await runtime.getWorker()).scheduled({ cron });
      },
      withSqlClient: (operation) =>
        withClient(fixture.environment, operation, "clockgrove", "clockgrove_admin"),
      submit: (command, overrides = {}, credential) =>
        request(
          "/v1/runtime/commands",
          {
            schemaVersion: 1,
            ...scope,
            routingEpoch: "1",
            authorityEpoch: "1",
            command: encodeCanonicalNode(command),
            ...overrides,
          },
          credential,
        ),
      replace: async (
        loseLocalStorage = false,
        disableProvisioningFaults = false,
        disableProvisioningLaunch = false,
      ) => {
        await stop();
        provisioningFaultsDisabled = disableProvisioningFaults;
        provisioningLaunchDisabled = disableProvisioningLaunch;
        if (loseLocalStorage) await rm(persistence, { recursive: true, force: true });
        await restart();
      },
      reset: async () => {
        await recordWave5Observability(sql);
        await stop();
        provisioningFaultsDisabled = false;
        provisioningLaunchDisabled = false;
        await rm(persistence, { recursive: true, force: true });
        // workerd boots while the database is restored: a Worker opens no connection until its
        // first request, which waits for this reset (issue 580).
        await restart();
        await cluster("DROP DATABASE clockgrove WITH (FORCE)");
        await cluster("CREATE DATABASE clockgrove TEMPLATE clockgrove_pristine");
      },
      durable: () => sql(DURABLE_SNAPSHOT),
    });
  } finally {
    await recordWave5Observability(sql).finally(stop);
  }
}

export function canonicalResponse(body: unknown): CanonicalNode {
  if (!Array.isArray(body)) throw new Error("expected a canonical-node response");
  return body;
}

export async function waitForOwnerSql(
  sql: NativeWorldOwner["sql"],
  query: string,
  expected: string,
  attempts = 100,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if ((await sql(query)) === expected) return;
    await delay(10);
  }
  expect(await sql(query)).toBe(expected);
}

/** Observe real provider completion under the same finite polling budget as owner recovery tests. */
export async function waitForNativeWorkflow(
  owner: NativeWorldOwner,
  id: string,
  expected: "complete" | "errored",
  workflow?: "readiness" | "catch-up",
): Promise<Awaited<ReturnType<LifecycleWorkflowInstance["status"]>>> {
  let status: Awaited<ReturnType<LifecycleWorkflowInstance["status"]>> = { status: "running" };
  for (let attempt = 0; attempt < 1000 && status.status !== expected; attempt++) {
    const response = await owner.request("/provisioning/status", { id, workflow });
    expect(response.status).toBe(200);
    status = response.body as typeof status;
    if (status.status !== expected) await delay(10);
  }
  expect(status.status).toBe(expected);
  return status;
}

export interface NativeWorldInspection {
  readonly worldId: string;
  readonly spaceId: string;
  readonly worldName: string;
  readonly spaceName: string;
  readonly local: RuntimeInitializationResult;
  readonly partition: HydratedWorldOwner;
}

export async function inspectNativeWorldOwner(
  owner: NativeWorldOwner,
): Promise<NativeWorldInspection> {
  const response = await owner.request("/inspect", { ...owner.scope, commandId: "inspection" });
  expect(response.status).toBe(200);
  return decodeCanonicalNode(canonicalResponse(response.body)) as NativeWorldInspection;
}
