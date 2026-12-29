import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type CanonicalNode,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/application";
import { type CommandEnvelope, decodeBrowserScope } from "@clockgrove/contracts";
import type { HydratedWorldOwner, PostgreSqlClient } from "@clockgrove/persistence";
import { Agent, fetch, type Response, type WebSocket } from "undici";
import {
  expect,
  onTestFinished,
  type RunnerTestCase,
  type RunnerTestSuite,
  TestRunner,
} from "vitest";
import { REPO_ROOT } from "../../../../packages/simulator/cli/repo.js";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { abandonSharedRuntime, bundleWorker, createWorldClock, createWorldDatabase, removeWorldStorage, retireWorldStorage, runtimeBundleVariable, withRuntimeWorld, worldStoragePath } from "../../../../packages/testkit/src/runtime.mjs";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { applyMigrations, psql, withDisposableDatabase } from "../../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { ownedSubprocess, withSubprocessDeadline } from "../../../../scripts/lib/subprocess.mjs";
import { TEST_ISSUER } from "../../local/test-issuer.js";
import type { LifecycleWorkflowInstance } from "../../src/cloudflare-entry.js";
import { runtimeRouteName } from "../../src/routing.js";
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
import { distantDatabase } from "./database-distance.js";
import { nativeQualificationContext } from "./native-qualification-context.js";
import { recordWave5Observability } from "./wave5-observability.js";
import { recordWave7Evidence } from "./wave7-evidence.js";
import { worldOwnerWorker } from "./worker-bundle.js";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  require.resolve("wrangler/package.json"),
)("miniflare");
export const NATIVE_ARTIFACT_KEYRING = JSON.stringify({
  version: 1,
  current: "native-kek-1",
  keys: { "native-kek-1": Buffer.alloc(32, 7).toString("base64url") },
});
const fixtureVariable = "CLOCKGROVE_WORLD_OWNER_FIXTURE";
/** The fixture of the child tests a parent runs in its own process; a child run's is in the env. */
const inProcess = new AsyncLocalStorage<{
  readonly fixture: NativeFixture;
  readonly test: RunnerTestCase;
}>();
export function currentNativeTestIdentity() {
  const qualification = nativeQualificationContext.getStore();
  if (qualification) return { file: qualification.file, test: qualification.run };
  const test =
    inProcess.getStore()?.test ?? TestRunner.getCurrentTest<RunnerTestCase | undefined>();
  if (!test) throw new Error("native test identity requires a running test");
  return {
    file: path.relative(REPO_ROOT, test.file.filepath).split(path.sep).join("/"),
    test: test.fullTestName,
  };
}
const defaultVitestConfig = "apps/runtime/vitest.runtime.config.ts";
/**
 * Files whose child tests still run in a child Vitest run. perceptions.journey chooses its tests by
 * pack when the file is collected and holds one world across its tests from a `beforeAll`.
 */
const CHILD_RUN = new Set(["apps/runtime/test/perceptions.journey.postgres.test.ts"]);
const LOSES_STORAGE = "restarts the runtime with its local storage lost, as on a new host";
const RESTARTS = "restarts the runtime on its storage, as after a crash";
const BOTH = "restarts the runtime both on its storage and with it lost (crash recovery)";
/**
 * Test files that restart the runtime (`replace`), each with its reason (issue 723). Each of their
 * worlds gets a runtime of its own instead of the test process's shared one; `replace` on a world of
 * the shared runtime refuses and names this list.
 */
const OWN_RUNTIME: Readonly<Record<string, string>> = {
  "apps/runtime/test/soak-outage.journey.postgres.test.ts":
    "stops the native owner at quiescent storage cuts around a scripted-provider outage",
  "apps/runtime/test/soak-recovery.journey.postgres.test.ts":
    "restarts the owner mid-soak and stops it at quiescent PostgreSQL storage cuts",
  "apps/runtime/test/soak-measurements.journey.postgres.test.ts":
    "stops the native owner while measuring quiescent PostgreSQL relation sizes",
  "apps/runtime/test/north-star-learning.journey.postgres.test.ts":
    "reconstructs the keeper owner with captured research after learning, preserving storage",
  "apps/runtime/test/authoring-workflow-recovery.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/authoring-workflow-cancellation.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/policy-shadow-retirement.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/policy-wake-recovery.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/approved-write.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/autonomous-cap.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/autonomous-parity.long-run.test.ts": BOTH,
  "apps/runtime/test/autonomous-parity.postgres.test.ts": BOTH,
  "apps/runtime/test/autonomous-recovery.postgres.test.ts": RESTARTS,
  "apps/runtime/test/branch-conversations.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/conversations.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/decision-evidence/belief-check.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/decision-evidence/moderation-shadow.postgres.test.ts": RESTARTS,
  "apps/runtime/test/decision-evidence/retention.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/decision-evidence/shadow.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/decision-evidence/wake-triage.postgres.test.ts": BOTH,
  "apps/runtime/test/delayed-delivery.journey.postgres.test.ts": RESTARTS,
  "apps/runtime/test/durable-catch-up.postgres.test.ts": BOTH,
  "apps/runtime/test/durable-provisioning.postgres.test.ts": BOTH,
  "apps/runtime/test/native-parity.long-run.test.ts": LOSES_STORAGE,
  "apps/runtime/test/scenario-client-branch.long-run.test.ts": LOSES_STORAGE,
  "apps/runtime/test/native-parity.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/owner-metrics.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/proactive-write.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/queue-lifecycle.postgres.test.ts": BOTH,
  "apps/runtime/test/reply-governance.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/research.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/resident-dialogue.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/resident-handling.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/resident-media.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/resident-passages.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/resident-tools.journey.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/rule-controls.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/rule-firings.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/scene-delivery.postgres.test.ts": RESTARTS,
  "apps/runtime/test/sealed-rounds.journey.postgres.test.ts": RESTARTS,
  "apps/runtime/test/timeline-clock.postgres.test.ts": LOSES_STORAGE,
  "apps/runtime/test/turn-fibers.journey.postgres.test.ts": BOTH,
  "apps/runtime/test/world-owner.postgres.test.ts": BOTH,
  "scripts/moderation-shadow-report.session.mjs": RESTARTS,
};
/**
 * Test files that are one journey written as steps, named next to `OWN_RUNTIME` as the owner's
 * accepted exception (issue 723, decision 2026-12-06): the steps share one world by design, because
 * each step reads what the step before it left, which is the claim the journey makes. The file is one
 * test in the sense of "no test sees another test's world"; every world of one parent run keeps the
 * provisioned database and one storage directory.
 */
const ONE_JOURNEY: Readonly<Record<string, string>> = {
  "apps/runtime/test/decision-cognition.journey.postgres.test.ts":
    "one journey written as steps: later steps read the beliefs, history and step counter the first step recorded",
  "apps/runtime/test/timeline-forks.journey.postgres.test.ts":
    "one journey written as steps: the cut it records forks the cognitive events the walks before it wrote",
};
/** Test files that restore their database from `<database>_pristine` by name, with their reason. */
const PRISTINE_BY_NAME: Readonly<Record<string, string>> = {
  "apps/runtime/test/durable-provisioning.postgres.test.ts":
    "its restore() recreates the database from `<database>_pristine` itself",
};
/**
 * Test files whose runtime gets a new PostgreSQL session for every connection, with their reason.
 * The bridge hands every other file's runtime a session another of its connections ended, reset
 * with `DISCARD ALL`, as Hyperdrive pools them in production; idle ones then show in
 * pg_stat_activity, and a login change reaches only new sessions.
 */
const FRESH_SESSIONS: Readonly<Record<string, string>> = {
  "apps/runtime/test/world-owner.postgres.test.ts":
    "it counts every clockgrove_runtime session in pg_stat_activity, idle ones included",
  "apps/runtime/test/canonical-outage.postgres.test.ts":
    "its outage refuses new runtime logins (CONNECTION LIMIT 0) and terminates the open sessions",
  "apps/runtime/test/place-owner-outage.postgres.test.ts":
    "its outage refuses new runtime logins (CONNECTION LIMIT 0) and terminates the open sessions",
  "apps/runtime/test/durable-catch-up.postgres.test.ts":
    "its outage turns the clockgrove_runtime role's login off",
  "apps/runtime/test/load-curves.long-run.test.ts":
    "its curves measure the runtime with a session per connection up to the bridge's limit",
  "apps/runtime/test/caller-authority.journey.postgres.test.ts":
    "it counts each reader role's logins per act and turns the world reader's login off",
};
// One connection per request. workerd closes an idle keep-alive connection after 5 s; a request
// that reuses it after the test's event loop was blocked longer (an in-process kernel step) races
// that close and fails with "other side closed".
const freshConnections = new Agent({ pipelining: 0 });

interface NativeFixture extends DatabaseFixture {
  /** The database's name on its server, which `environment.PGDATABASE` also names. */
  readonly database: string;
  readonly owner: string;
  readonly output: string;
  readonly entry: string;
  readonly port: number;
  readonly packName: string;
  readonly queues: boolean;
}
interface RuntimeBundle {
  readonly output: string;
  readonly entry: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    /** The Worker the run's global setup bundles once (@clockgrove/testkit/runtime). */
    runtimeWorker: typeof worldOwnerWorker;
  }
}
/** A world of @clockgrove/testkit/runtime: its storage, its clock and its runtime while started. */
interface RuntimeWorld {
  readonly storage: string;
  readonly clock: NativeClock & { readonly offsetMs: number };
  runtime(): NativeRuntime | undefined;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Empties `storage` while the world is stopped. */
  wipe(): Promise<void>;
}
interface BridgedFixture extends DatabaseFixture {
  withLoopbackTransport<T>(
    operation: (port: number) => Promise<T>,
    options?: { readonly connections?: number | undefined; readonly reuseSessions?: boolean },
  ): Promise<T>;
}
interface NativeRuntime {
  readonly ready: Promise<URL>;
  unsafeEvictDurableObject(
    scriptName: string,
    className: string,
    options: { name: string; webSockets: "hibernate" },
  ): Promise<void>;
  dispatchFetch(
    url: string,
    init: {
      readonly headers: Readonly<Record<string, string>>;
      readonly method?: string;
      readonly body?: string;
    },
  ): Promise<NativeUpgradeResponse & { readonly body: globalThis.Response["body"] }>;
  getWorker(): Promise<{ scheduled(options: { readonly cron: string }): Promise<unknown> }>;
}
/** The canonical PostgreSQL state `durable()` compares: one text value, unchanged by a refused effect. */
export const DURABLE_SNAPSHOT =
  "SELECT jsonb_build_object('states',(SELECT jsonb_agg(to_jsonb(s) ORDER BY partition_id) FROM clockgrove.partition_states s),'schedules',(SELECT jsonb_agg(to_jsonb(s) ORDER BY schedule_id,idempotency_key) FROM clockgrove.partition_schedules s),'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY command_id) FROM clockgrove.command_receipts r),'decisions',(SELECT jsonb_agg(to_jsonb(d) ORDER BY authority_decision_id) FROM clockgrove.authority_decisions d),'events',(SELECT jsonb_agg(to_jsonb(e) ORDER BY partition_sequence) FROM clockgrove.events e),'dispatches',(SELECT jsonb_agg(to_jsonb(d) ORDER BY dispatch_id) FROM clockgrove.event_dispatches d),'partitionHeads',(SELECT jsonb_agg(jsonb_build_array(tenant_id,timeline_id,partition_id,head_sequence) ORDER BY tenant_id,timeline_id,partition_id) FROM clockgrove.timeline_partitions),'streamHeads',(SELECT jsonb_agg(jsonb_build_array(tenant_id,stream_id,current_sequence) ORDER BY tenant_id,stream_id) FROM clockgrove.streams))::text";
/** The deployment secret the native worker keys usage webhook signing secrets with. */
export const NATIVE_USAGE_WEBHOOK_SECRET = "native-usage-webhook-secret";

export interface NativeResponse {
  readonly traceresponse?: string | null;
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
  fetchStream(request: Request): Promise<globalThis.Response>;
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
   * sends its request as it is.
   */
  token(credential?: string): Promise<string>;
  withSqlClient<T>(operation: (client: PostgreSqlClient) => Promise<T>): Promise<T>;
  submit(
    command: CommandEnvelope<string, unknown>,
    overrides?: Readonly<Record<string, unknown>>,
    credential?: string,
    trace?: { traceparent?: string },
  ): Promise<NativeResponse>;
  request(
    path: string,
    body: unknown,
    credential?: string,
    signal?: AbortSignal,
    trace?: { traceparent?: string },
  ): Promise<NativeResponse>;
  upgrade(path: string, headers?: Readonly<Record<string, string>>): Promise<NativeUpgradeResponse>;
  hibernateSpace(): Promise<void>;
  readonly scriptedConsolidation?: boolean;
  /** Disposes this world's private runtime; durable SQL remains available. */
  stop(): Promise<void>;
  /** Starts this world's stopped private runtime on its preserved storage. */
  start(): Promise<void>;
  replace(
    storageOrOptions?: boolean | { consolidation: true | "scripted" },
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
    /** Concurrent launchers must use their callback task, not the shared current test. */
    launcher = undefined as string | undefined,
    /** Standalone qualification runs the same real fixture without creating a test-runner task. */
    qualification = undefined as (() => Promise<void>) | undefined,
    vitestConfig = defaultVitestConfig,
    timeoutMs = 120_000,
    inheritOutput = false as boolean | "bounded",
    queues = false,
    provision = true,
    /** Runs on the provisioned database before it becomes the pristine copy `reset` restores. */
    prepare = async (_fixture: DatabaseFixture): Promise<void> => undefined,
    /** Concurrent loopback connections to PostgreSQL (16 by default); the server allows 16 more. */
    connections = undefined as number | undefined,
    /** Runs only the child's tests whose names match (Vitest's `-t`); every test by default. */
    testNamePattern = undefined as string | undefined,
    /** Server settings (`name=value`), on a server of the file's own. */
    settings = [] as string[],
  } = {},
): Promise<void> {
  // Read before the first await: concurrent tests share the runner's current test.
  const parent = TestRunner.getCurrentTest<RunnerTestCase | undefined>();
  const shared = process.env[runtimeBundleVariable];
  // The run's one runtime per test process serves the child tests here, a world per test.
  const runsHere =
    parent !== undefined &&
    shared !== undefined &&
    vitestConfig === defaultVitestConfig &&
    !CHILD_RUN.has(testFile) &&
    !process.env.CLOCKGROVE_WAVE4_CHILD_RESULTS;
  await withSubprocessDeadline(async () => {
    const owner = await mkdtemp(path.join(tmpdir(), "clockgrove-world-owner-"));
    let bundling: Promise<RuntimeBundle> | undefined;
    try {
      // A run without the shared bundle builds its own while preparing the database.
      const bundle: Promise<RuntimeBundle> =
        shared === undefined
          ? bundleWorker({ ...worldOwnerWorker, outdir: owner })
          : Promise.resolve(JSON.parse(shared) as RuntimeBundle);
      bundle.catch(() => {});
      bundling = bundle;
      // The migrated, provisioned world is a template the run builds once per pack and copies.
      const build = async (fixture: BridgedFixture) => {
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
        if (identityRows === undefined) throw new Error("authentication identity fixture missing");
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
        // Runtime requests carry the test issuer's tokens.
        await truthOf(fixture)(
          `UPDATE clockgrove_management.identity_links SET issuer='${TEST_ISSUER}' WHERE issuer='local'`,
        );
      };
      await withDisposableDatabase(
        async (fixture: BridgedFixture & { readonly database: string }) => {
          await prepare(fixture);
          // For reset where a world runs on the provisioned database itself: a journey's steps, a
          // child run, a qualification. Every other world is a copy of it, and nothing else opens it.
          if (!runsHere || Object.hasOwn(ONE_JOURNEY, testFile))
            await truthOf(
              fixture,
              "postgres",
            )(`CREATE DATABASE ${fixture.database}_pristine TEMPLATE ${fixture.database}`);
          const { output, entry } = await bundle;
          // The child must not write the parent's Qualification evidence, nor its test timings: the
          // parent's file duration already holds the child's, which the artifact would add again.
          const {
            CLOCKGROVE_WAVE2_EVIDENCE: _evidence,
            CLOCKGROVE_TEST_TIMINGS_DIR: _timings,
            ...inherited
          } = process.env;
          const bridge = { connections, reuseSessions: !Object.hasOwn(FRESH_SESSIONS, testFile) };
          await fixture.withLoopbackTransport(async (port) => {
            const native: NativeFixture = {
              tools: fixture.tools,
              environment: fixture.environment,
              database: fixture.database,
              owner,
              output,
              entry,
              port,
              packName,
              queues,
            };
            if (qualification !== undefined) {
              const context = nativeQualificationContext.getStore();
              if (!context)
                throw new Error("Standalone qualification requires its explicit lifecycle");
              await nativeQualificationContext.run({ ...context, fixture: native }, qualification);
              return;
            }
            if (runsHere && parent !== undefined) {
              await runChildTests(parent, native, testNamePattern, timeoutMs, testFile);
              return;
            }
            const scenarioReports = process.env.CLOCKGROVE_SCENARIO_RESULTS;
            const nativeReports =
              scenarioReports ??
              process.env.CLOCKGROVE_WAVE4_CHILD_RESULTS ??
              process.env.CLOCKGROVE_WAVE6_NATIVE_CASE_RESULTS;
            const report = nativeReports
              ? path.join(
                  nativeReports,
                  `${testFile.replaceAll("/", "-")}-${randomUUID()}.results.json`,
                )
              : undefined;
            if (scenarioReports && report) {
              if (!launcher) throw new Error("Missing scenario launcher identity");
              // Concurrent launchers can run identically named tests against different packs.
              await writeFile(`${report}.launcher`, launcher, { mode: 0o600 });
            }
            const result = await ownedSubprocess(
              process.execPath,
              [
                path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs"),
                "run",
                "--config",
                vitestConfig,
                testFile,
                ...(testNamePattern === undefined ? [] : ["-t", testNamePattern]),
                ...(report
                  ? ["--reporter=default", "--reporter=json", `--outputFile.json=${report}`]
                  : []),
              ],
              {
                cwd: REPO_ROOT,
                timeoutMs,
                // Issue 457: echoed live rather than inherited, so the child's stderr (its failed
                // assertion) is in the message below when it exits non-zero.
                echo: inheritOutput === true,
                tee: inheritOutput === "bounded",
                env: { ...inherited, [fixtureVariable]: JSON.stringify(native) },
              },
            );
            if (!inheritOutput) process.stdout.write(result.stdout + result.stderr);
            // Forwarded output is already in the log. The bounded mode retains the original
            // output cap and full captured stderr for a failed native comparison.
            expect(result.error, result.stderr).toBeUndefined();
            expect(result.status, result.stderr).toBe(0);
          }, bridge);
          // None is stranded: a place's write connection and a hint's close a second after their last use.
          await waitForOwnerSql(
            truthOf(fixture),
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND usename IN ('clockgrove_runtime','clockgrove_management_reader','clockgrove_world_reader')",
            "0",
            10_000,
          );
        },
        {
          deadlineMs: timeoutMs + 30_000,
          template: { name: `world-${packName}-${provision ? "provisioned" : "seeded"}`, build },
          settings,
          ...(connections === undefined ? {} : { maxConnections: connections + 16 }),
        },
      );
    } finally {
      await bundling?.catch(() => {});
      // The test process's runtime may still run on a world's storage under it.
      await removeWorldStorage(owner);
      await expect(access(owner)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, timeoutMs + 60_000);
}

/**
 * Runs the parent's file's child tests (registered skipped in this, the parent's, collection) in
 * file order, each in a world of its own on this process's runtime; consecutive concurrent tests
 * run together. Each prints one line; the first failure, named by its test, fails the parent.
 */
async function runChildTests(
  parent: RunnerTestCase,
  fixture: NativeFixture,
  testNamePattern: string | undefined,
  timeoutMs: number,
  testFile: string,
): Promise<void> {
  const pattern = testNamePattern === undefined ? undefined : new RegExp(testNamePattern);
  const children: RunnerTestCase[] = [];
  const collect = (suite: RunnerTestSuite) => {
    for (const task of suite.tasks)
      if (task.type === "suite") collect(task);
      else if (
        task.type === "test" &&
        task !== parent &&
        task.mode === "skip" &&
        TestRunner.getTestFn(task) !== undefined &&
        (pattern === undefined || pattern.test(task.fullTestName))
      )
        children.push(task);
  };
  collect(parent.file);
  // A file of one test branches on isNativeWorldOwnerChild() inside it: it runs again, as the child.
  if (children.length === 0) children.push(parent);
  const errors = new Map<RunnerTestCase, unknown>();
  const run = async (task: RunnerTestCase) => {
    const started = performance.now();
    const test = TestRunner.getTestFn(task) as unknown as (context: unknown) => Promise<unknown>;
    let failed = false;
    const running = { fixture, test: task };
    const fail = (error: unknown) => {
      failed = true;
      if (!errors.has(task)) errors.set(task, error);
    };
    await inProcess.run(running, () => test(task.context)).catch(fail);
    // A world that fails to end (its database copy not dropped, say) fails its test.
    await endTestWorld(running).catch(fail);
    const ms = Math.round(performance.now() - started);
    process.stdout.write(`   ${failed ? "×" : "✓"} ${task.fullTestName} ${ms}ms\n`);
  };
  // A child run had its own copy of the environment, which its tests may change.
  let environment = { ...process.env };
  const restoreEnvironment = () => {
    for (const name of Object.keys(process.env))
      if (!(name in environment)) delete process.env[name];
    Object.assign(process.env, environment);
  };
  let timedOut = false;
  const all = async () => {
    for (let index = 0; index < children.length && !timedOut; ) {
      const group = [children[index] as RunnerTestCase];
      while (group[0]?.concurrent && children[index + group.length]?.concurrent)
        group.push(children[index + group.length] as RunnerTestCase);
      index += group.length;
      environment = { ...process.env };
      await Promise.allSettled(group.map(run));
      // Past the deadline the environment is the next file's: the timeout restored this one's.
      if (!timedOut) restoreEnvironment();
    }
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    all(),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        // As the child run's deadline killed its process: stop every runtime the tests still run
        // on, free the shared one for the next file and drop the overrunning tests' worlds.
        timedOut = true;
        restoreEnvironment();
        const stopped = (async () => {
          await abandonSharedRuntime();
          await Promise.allSettled(children.map((task) => endTestWorld({ fixture, test: task })));
        })();
        stopped.finally(() =>
          reject(new Error(`${parent.file.name}'s child tests ran past ${timeoutMs} ms`)),
        );
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  const evidenceDir = process.env.CLOCKGROVE_WAVE6_NATIVE_CASE_RESULTS;
  if (evidenceDir)
    await writeFile(
      path.join(evidenceDir, `${testFile.replaceAll("/", "-")}-${randomUUID()}.native-cases.json`),
      JSON.stringify({
        file: testFile,
        launcher: parent.fullTestName,
        cases: children.map((task) => ({
          fullName: task.fullTestName,
          status: errors.has(task) ? "failed" : "passed",
        })),
      }),
      { mode: 0o600 },
    );
  const [first, ...others] = children.flatMap((task) =>
    errors.has(task) ? [{ name: task.fullTestName, error: errors.get(task) }] : [],
  );
  if (first === undefined) return;
  for (const other of others)
    process.stderr.write(
      `× ${other.name}: ${String((other.error as Error)?.message ?? other.error)}\n`,
    );
  if (first.error instanceof Error) {
    first.error.message = `${first.name}: ${first.error.message}`;
    throw first.error;
  }
  throw new Error(`${first.name}: ${String(first.error)}`);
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
  return inProcess.getStore() !== undefined || process.env[fixtureVariable] !== undefined;
}

/**
 * Each repository pack's compiled world, compiled once per test process: every world of a pack
 * starts from the same birth and source, which no test changes. A pack a test wrote to a directory
 * of its own (an absolute path) is compiled again each time.
 */
const compiledWorlds = new Map<string, ReturnType<typeof testWorld>>();
function compiledWorld(packName: string): ReturnType<typeof testWorld> {
  if (path.isAbsolute(packName)) return testWorld(packName);
  let world = compiledWorlds.get(packName);
  if (world === undefined) {
    world = testWorld(packName);
    compiledWorlds.set(packName, world);
    world.catch(() => compiledWorlds.delete(packName));
  }
  return world;
}

/** A test's world: its copy of the provisioned database and its storage, made on first use. */
interface WorldOfTest {
  readonly database: string;
  readonly storage: string;
  readonly made: Promise<void>;
  end(): Promise<void>;
}
/** By the test, or in the parent's process by the run of the test (packs run one test each). */
const testWorlds = new Map<object, WorldOfTest>();

function worldOfTest(test: object, parent: NativeFixture, file: string): WorldOfTest {
  const existing = testWorlds.get(test);
  if (existing !== undefined) return existing;
  const id = randomUUID().slice(0, 8);
  const database = `${parent.database}_w${id}`;
  const cluster = truthOf(parent, "postgres");
  const copies = Object.hasOwn(PRISTINE_BY_NAME, file)
    ? [database, `${database}_pristine`]
    : [database];
  const made = (async () => {
    for (const copy of copies) await cluster(`CREATE DATABASE ${copy} TEMPLATE ${parent.database}`);
  })();
  made.catch(() => {});
  const world: WorldOfTest = {
    database,
    // Outside the run's directory, so that neither this world's end nor the run's moves the shared
    // runtime off it: the next world's start does (retireWorldStorage).
    storage: worldStoragePath(`world-${id}`),
    made,
    async end() {
      testWorlds.delete(test);
      await made.catch(() => {});
      await retireWorldStorage(world.storage);
      for (const copy of copies) await cluster(`DROP DATABASE IF EXISTS ${copy} WITH (FORCE)`);
    },
  };
  testWorlds.set(test, world);
  return world;
}

async function endTestWorld(test: object): Promise<void> {
  await testWorlds.get(test)?.end();
}

export async function runNativeWorldOwnerJourney(
  pack: string,
  operation: Parameters<typeof withNativeWorldOwner>[0],
  options?: Parameters<typeof withNativeWorldOwner>[1],
) {
  if (!isNativeWorldOwnerChild()) {
    const file = path
      .relative(REPO_ROOT, expect.getState().testPath ?? "")
      .replaceAll(path.sep, "/");
    return runNativeWorldOwnerProcess(file, pack);
  }
  return withNativeWorldOwner(operation, options);
}

/** A world whose runtime never starts (`runtime: false`): every runtime call refuses. */
function unstartedWorld(
  storage: string,
  applyClock: (offsetMs: number, shiftMs: number) => Promise<void>,
): RuntimeWorld {
  const refuse = async () => {
    throw new Error("this journey runs with runtime: false; it has no runtime to start");
  };
  return {
    storage,
    clock: createWorldClock(applyClock),
    runtime: () => undefined,
    start: refuse,
    stop: async () => undefined,
    wipe: refuse,
  };
}

/** Finite real-provider surface reused by owner safety and downstream scenario parity. */
/** Run one side of a paired comparison in its own world and native runtime. */
export async function withIndependentNativeWorld(
  operation: Parameters<typeof withNativeWorldOwner>[0],
  options: Parameters<typeof withNativeWorldOwner>[1],
) {
  const running = inProcess.getStore();
  if (running === undefined) throw new Error("paired worlds require the in-process native harness");
  const key = {};
  const fixture = worldOfTest(key, running.fixture, "");
  try {
    await withNativeWorldOwner(operation, { ...options, independentFixture: fixture });
  } finally {
    await endTestWorld(key);
  }
}

export async function withNativeWorldOwner(
  operation: (owner: NativeWorldOwner) => Promise<void>,
  {
    /** The world's context settings (`WORLD_MODEL_CONFIG`'s `context`), over the pack's model. */
    context = undefined as object | undefined,
    /** Supply the reference model configuration for a pack without runtime.json. */
    referenceModel = false,
    /** Project the nearby people and residents addressed by play tools, as in a local world. */
    memberPlay = false,
    /** The world's approver (`WORLD_APPROVER`) over its `runtime.json`; `null` configures none. */
    approver = undefined as object | null | undefined,
    /** Journeys that do not exercise rules skip the native worker's rule pass. */
    ruleExecution = process.env.NATIVE_RULE_EXECUTION ?? "skip",
    /** Scenario parity follows production job discovery with the model route absent. */
    consolidation = false as boolean | "scripted",
    independentFixture = undefined as WorldOfTest | undefined,
    /** A synthetic gateway credential and a fully intercepted transport for an offline native turn. */
    embeddingGateway = undefined as ((request: { url: string }) => Response) | undefined,
    /** Synthetic provider keys and a fully intercepted transport for the real actor model route. */
    modelTransport = undefined as ((request: Request) => Promise<Response>) | undefined,
    eventWebhook = undefined as
      | { url: string; receive(request: Request): Promise<Response> }
      | undefined,
    pilotTransport = undefined as ((request: Request) => Promise<Response>) | undefined,
    mediaOwner = undefined as string | undefined,
    /** Turns the media desk on: `MEDIA_DESK` and the world's signing key. */
    mediaDesk = undefined as { desk: object; signingKey: object; cap?: object } | undefined,
    /** Disable provider transport for every route through the real gateway. */
    modelRoutes = true,
    /** Route fixture turns through the real prepared gateway with the scripted breaker adapter. */
    scriptedBreaker = false,
    researchDeferred = false,
    /**
     * Journeys that send the runtime nothing (no request, command, socket or Queue message) run on
     * the world's database and storage alone: no workerd is configured for them, or parked after.
     */
    runtime = true,
    /**
     * The owner's database connection (`HYPERDRIVE`) through a loopback proxy that holds every chunk
     * `delayMs` each way (`distantDatabase`), which the test may change as it runs; none connects
     * directly.
     */
    databaseDelay = undefined as Parameters<typeof distantDatabase>[1] | undefined,
  } = {},
): Promise<void> {
  if (!modelRoutes && scriptedBreaker)
    throw new Error("scriptedBreaker requires modelRoutes to be enabled");
  const inherited = process.env[fixtureVariable];
  const running = inProcess.getStore();
  const qualification = nativeQualificationContext.getStore();
  const parent =
    (qualification?.fixture as NativeFixture | undefined) ??
    running?.fixture ??
    (inherited === undefined ? undefined : (JSON.parse(inherited) as NativeFixture));
  if (parent === undefined) throw new Error("run this journey through runNativeWorldOwnerProcess");
  const testFile =
    qualification?.file ??
    path.relative(REPO_ROOT, expect.getState().testPath ?? "").replaceAll(path.sep, "/");
  const ownRuntime =
    qualification !== undefined ||
    independentFixture !== undefined ||
    Object.hasOwn(OWN_RUNTIME, testFile);
  // Each test's world: its own copy of the provisioned database and its own storage, kept across
  // the test's calls. A file whose tests are one journey's steps keeps the provisioned database and
  // one storage, so each step starts where the last stopped.
  const test = running ?? TestRunner.getCurrentTest<RunnerTestCase | undefined>();
  const fresh = test !== undefined && !testWorlds.has(test);
  const ownWorld =
    test === undefined || Object.hasOwn(ONE_JOURNEY, testFile)
      ? undefined
      : (independentFixture ?? worldOfTest(test, parent, testFile));
  // A child run's test ends its world itself; runChildTests ends an in-process test's.
  if (ownWorld !== undefined && fresh && running === undefined)
    onTestFinished(() => endTestWorld(test as object));
  const database = ownWorld?.database ?? parent.database;
  const pristine = ownWorld ? parent.database : `${parent.database}_pristine`;
  const fixture: NativeFixture = {
    ...parent,
    database,
    environment: { ...parent.environment, PGDATABASE: database },
  };
  const runtimeSource = JSON.parse(
    await readFile(
      path.resolve(
        REPO_ROOT,
        "worlds",
        referenceModel ? "fixture/reference" : packDirectory(fixture.packName),
        "runtime.json",
      ),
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
  const world = await compiledWorld(fixture.packName);
  const space = world.birth.spaces[0];
  if (space === undefined) throw new Error("native pack requires a space");
  const scope = {
    tenantId: world.birth.world.tenantId,
    worldId: world.birth.world.worldId,
    timelineId: world.birth.world.timelineId,
    spaceId: space.spaceId,
  };
  const qualificationGenesis = {
    artifact: world.birth.artifact,
    randomState: world.birth.randomState,
    randomStreams: (world.source.manifest as { randomStreams: unknown }).randomStreams,
  };
  const sql = truthOf(fixture);
  const cluster = truthOf(fixture, "postgres");
  const fixtureSecret = "local-reader-verification".repeat(2);
  const issuer = await fixtureIssuer();
  let runtimeWorld: RuntimeWorld | undefined;
  const current = () => runtimeWorld?.runtime();
  let provisioningFaultsDisabled = false;
  let provisioningLaunchDisabled = false;
  // The test SpaceDO restores its perception fault only within this session (issue 616).
  const ownerSession = randomUUID();
  const distant = databaseDelay && (await distantDatabase(Number(fixture.port), databaseDelay));
  const connection = (role: string, port: number | string = fixture.port) => {
    const url = new URL(`postgres://${role}@127.0.0.1:${port}/${fixture.database}`);
    url.password = fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-");
    return url.toString();
  };
  const logs: string[] = [];
  const options = (persistence: string, started: RuntimeWorld) =>
    convertV4MiniflareOptions({
      name: "world-owner",
      host: "127.0.0.1",
      rootPath: fixture.owner,
      modulesRoot: fixture.output,
      ...(embeddingGateway ? { outboundService: embeddingGateway } : {}),
      ...(modelTransport ? { outboundService: modelTransport } : {}),
      ...(pilotTransport ? { outboundService: pilotTransport } : {}),
      ...(eventWebhook && { outboundService: eventWebhook.receive }),
      modules: true,
      scriptPath: path.join(fixture.output, fixture.entry),
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      resourcePersistencePath: persistence,
      cf: false,
      handleStructuredLogs: (log: { readonly message: string }) => logs.push(log.message),
      durableObjects: {
        ...(eventWebhook && { MCP_OPERATOR_DO: { className: "McpOperatorDO", useSQLite: true } }),
        WORLD_DO: { className: "WorldDO", useSQLite: true },
        SPACE_DO: { className: "SpaceDO", useSQLite: true },
        ACTOR_AGENT_DO: { className: "ActorAgentDO", useSQLite: true },
      },
      ...(fixture.queues
        ? {
            queueProducers: {
              COGNITIVE_INDEXING_QUEUE: "clockgrove-production-cognitive-indexing",
              WORLD_REACTIONS_QUEUE: "clockgrove-production-world-reactions",
              WORLD_REACTIONS_DLQ: "clockgrove-production-world-reactions-dlq",
              ...(process.env.NATIVE_RESEARCH_ORIGIN
                ? {
                    EXTERNAL_EFFECTS_QUEUE: "clockgrove-production-external-effects",
                    EXTERNAL_EFFECTS_DLQ: "clockgrove-production-external-effects-dlq",
                  }
                : {}),
            },
            queueConsumers: {
              "clockgrove-production-cognitive-indexing": { maxBatchTimeout: 0 },
              "clockgrove-production-world-reactions": {
                maxBatchTimeout: 0,
                maxRetries: 30,
                deadLetterQueue: "clockgrove-production-world-reactions-dlq",
              },
              "clockgrove-production-world-reactions-dlq": { maxBatchTimeout: 0 },
              ...(process.env.NATIVE_RESEARCH_ORIGIN
                ? {
                    "clockgrove-production-external-effects": {
                      maxBatchTimeout: 0,
                      maxRetries: 30,
                      deadLetterQueue: "clockgrove-production-external-effects-dlq",
                    },
                    "clockgrove-production-external-effects-dlq": { maxBatchTimeout: 0 },
                  }
                : {}),
            },
          }
        : {}),
      serviceBindings: {
        PROVISIONING_ENTRY: { name: "world-owner", entrypoint: "WorldProvisioningEntrypoint" },
      },
      workflows: {
        TRANSFER_RECOVERY_WORKFLOW: {
          name: "native-transfer-recovery",
          className: "TransferRecoveryWorkflow",
        },
        AUTHORING_WORKFLOW: { name: "native-authoring", className: "AuthoringWorkflow" },
        INGESTION_WORKFLOW: { name: "native-ingestion", className: "IngestionWorkflow" },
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
        ...(consolidation === true || process.env.NATIVE_CONSOLIDATION_FAILURE === "1"
          ? {
              CONSOLIDATION_WORKFLOW: {
                name: "native-consolidation",
                className: "ConsolidationWorkflow",
              },
            }
          : {}),
      },
      hyperdrives: { HYPERDRIVE: connection("clockgrove_runtime", distant?.port) },
      r2Buckets: { ARTIFACTS_BUCKET: "clockgrove-local-artifacts" },
      bindings: {
        ...worldBindings,
        ...(memberPlay && { LOCAL_MEMBER_PLAY: "1" }),
        ...(eventWebhook && {
          MCP_EVENT_WEBHOOK_URL: eventWebhook.url,
          CLIENT_ORIGINS: JSON.stringify([new URL(eventWebhook.url).origin]),
        }),
        ...(mediaOwner && {
          PLAYER_MEDIA_OWNER: JSON.stringify({
            tenantId: scope.tenantId,
            worldId: scope.worldId,
            token: mediaOwner,
          }),
        }),
        ...(mediaDesk && {
          MEDIA_DESK: JSON.stringify(mediaDesk.desk),
          MEDIA_DESK_SIGNING_JWK: JSON.stringify(mediaDesk.signingKey),
          ...(mediaDesk.cap && { BRING_MEDIA: JSON.stringify(mediaDesk.cap) }),
        }),
        NATIVE_MODEL_ROUTES_DISABLED: !modelRoutes,
        NATIVE_SCRIPTED_BREAKER: scriptedBreaker,
        NATIVE_RESEARCH_DEFERRED: researchDeferred,
        ...(process.env.NATIVE_CONSOLIDATION_FAILURE === "1"
          ? { CONSOLIDATION_MODEL: "scripted/consolidation" }
          : {}),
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
            "MODERATION_CASE_CONFIG",
            "NATIVE_ACTOR_REPLY_SHADOW_SCRIPT",
            "TELEMETRY_OTLP_ENDPOINT",
            "TELEMETRY_OTLP_HEADERS",
            "TELEMETRY_PSEUDONYM_KEY",
            "BELIEF_CHECK_SHADOW_CONFIG",
            "NATIVE_BELIEF_CHECK_SHADOW_SCRIPT",
            "CONVERSATION_MESSAGE_LIMIT",
            "ACTIVATION_EVENT_PAGE",
            "CRISIS_REFERRAL_CONFIG",
            "NATIVE_CRISIS_REFERRAL_SCRIPT",
          ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
        ),
        ...(process.env.WAKE_TRIAGE_CONFIG === undefined
          ? {}
          : { WAKE_TRIAGE_CONFIG: process.env.WAKE_TRIAGE_CONFIG }),
        ...(process.env.NATIVE_POLICY_SHADOW_SCRIPT === undefined
          ? {}
          : { NATIVE_POLICY_SHADOW_SCRIPT: process.env.NATIVE_POLICY_SHADOW_SCRIPT }),
        ...(process.env.NATIVE_WAKE_TRIAGE_SCRIPT === undefined
          ? {}
          : { NATIVE_WAKE_TRIAGE_SCRIPT: process.env.NATIVE_WAKE_TRIAGE_SCRIPT }),
        ...((process.env.CLOCKGROVE_WAKE_TRIAGE_LIVE !== "1" &&
          process.env.CLOCKGROVE_MODERATION_SHADOW_LIVE !== "1") ||
        process.env.VERCEL_AI_GATEWAY_API_KEY === undefined
          ? {}
          : { VERCEL_AI_GATEWAY_API_KEY: process.env.VERCEL_AI_GATEWAY_API_KEY }),
        ...(embeddingGateway
          ? { VERCEL_AI_GATEWAY_API_KEY: randomUUID(), NATIVE_EMBEDDING_GATEWAY: "1" }
          : {}),
        ...(pilotTransport ? { RUBRIC_PILOT_GATEWAY_KEY: randomUUID() } : {}),
        ...(modelTransport
          ? { VERCEL_AI_GATEWAY_API_KEY: randomUUID(), ANTHROPIC_API_KEY: randomUUID() }
          : {}),
        ...(process.env.NATIVE_RESEARCH_ORIGIN
          ? {
              NATIVE_RESEARCH_ORIGIN: process.env.NATIVE_RESEARCH_ORIGIN,
              NATIVE_RESEARCH_DATABASE_URL: connection("clockgrove_admin"),
            }
          : {}),
        ...(process.env.NATIVE_USAGE_ADMISSION_ORIGIN
          ? { NATIVE_USAGE_ADMISSION_ORIGIN: process.env.NATIVE_USAGE_ADMISSION_ORIGIN }
          : {}),
        ...(process.env.NATIVE_OWNER_DISTANCES
          ? { NATIVE_OWNER_DISTANCES: process.env.NATIVE_OWNER_DISTANCES }
          : {}),
        RULE_EXECUTION: ruleExecution === "skip" ? "on" : ruleExecution,
        NATIVE_SKIP_RULE_PASS: ruleExecution === "skip",
        NATIVE_PROVISIONING_FAULTS_DISABLED: provisioningFaultsDisabled,
        NATIVE_OWNER_SESSION: ownerSession,
        NATIVE_CLOCK_OFFSET_MS: String(started.clock.offsetMs),
        MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader"),
        WORLD_AUTHORIZATION_DATABASE_URL: connection("clockgrove_world_reader"),
        RUNTIME_SIGNING_SECRET: fixtureSecret,
        // A token may claim a role, as a game's own issuer's can.
        TRUSTED_ISSUERS: JSON.stringify([{ ...issuer.setting, claims: { role: "role" } }]),
        USAGE_WEBHOOK_SECRET: NATIVE_USAGE_WEBHOOK_SECRET,
        ARTIFACT_KEYRING: NATIVE_ARTIFACT_KEYRING,
        RUNTIME_ORIGIN: "https://runtime.example.test",
        PROVIDER_ENVIRONMENT: "local",
        DURABLE_OBJECT_LOCATION_HINT: "wnam",
        WORLD_REACTIONS_QUEUE_NAME: "clockgrove-production-world-reactions",
        COGNITIVE_INDEXING_QUEUE_NAME: "clockgrove-production-cognitive-indexing",
        EXTERNAL_EFFECTS_QUEUE_NAME: "clockgrove-production-external-effects",
      },
    });
  const token = (credential = "local-reader-session") =>
    fixtureToken(credential, {
      issuedAt: Math.floor((Date.now() + (runtimeWorld?.clock.offsetMs ?? 0)) / 1000),
    });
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
    trace,
  ) => {
    const runtime = current();
    if (runtime === undefined) throw new Error("native runtime stopped");
    const response = await fetch(new URL(pathname, await runtime.ready), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await token(credential)}`,
        "x-correlation-id": "native-world-owner",
        ...trace,
      },
      body: JSON.stringify(body),
      signal,
      dispatcher: freshConnections,
    });
    if (!response.headers.get("content-type")?.includes("application/json"))
      throw new Error(await response.text());
    return {
      status: response.status,
      body: await response.json(),
      ...(trace && { traceresponse: response.headers.get("traceresponse") }),
    };
  };
  /** An advance of the world's clock (`world.clock`) moves armed alarms earlier by `shiftMs`. */
  const applyClock = async (offsetMs: number, shiftMs: number) => {
    const response = await request("/test/clock", {
      offsetMs,
      shiftMs,
      objects: await durableObjects((runtimeWorld as RuntimeWorld).storage),
    });
    expect(response.status).toBe(200);
  };
  /**
   * Hands a restarted runtime the test clock's offset at once, so an entry that is not a `fetch`
   * (a resumed Workflow) reads the test's clock too; each Durable Object also boots it before its
   * production constructor runs (issue 625).
   */
  const restart = async (started: RuntimeWorld, restoring?: Promise<void>) => {
    await Promise.all([started.start(), restoring]);
    if (started.clock.offsetMs === 0) return;
    const response = await request("/test/clock", {
      offsetMs: started.clock.offsetMs,
      shiftMs: 0,
      objects: { WORLD_DO: [], SPACE_DO: [], ACTOR_AGENT_DO: [] },
    });
    expect(response.status).toBe(200);
  };
  const storage = ownWorld?.storage ?? path.join(parent.owner, "storage");
  const operate = async (started: RuntimeWorld) => {
    // workerd boots while the database is copied: a Worker opens no connection until its first
    // request (issue 580).
    await ownWorld?.made;
    runtimeWorld = started;
    let completed = false;
    try {
      await operation(owner(started));
      completed = true;
    } finally {
      try {
        await recordWave7Evidence(
          sql,
          testFile,
          running?.test.fullTestName ?? expect.getState().currentTestName ?? "unknown",
          completed,
          qualificationGenesis,
        );
        await recordWave5Observability(sql);
      } finally {
        await started.stop();
      }
    }
  };
  try {
    if (runtime)
      await withRuntimeWorld(
        { Miniflare, options, applyClock, ownRuntime, beside: true, storage },
        operate,
      );
    else await operate(unstartedWorld(storage, applyClock));
  } finally {
    await distant?.close();
  }
  function owner(started: RuntimeWorld): NativeWorldOwner {
    return {
      clock: started.clock,
      fixture,
      fetchStream: async (request) => {
        const runtime = current();
        if (runtime === undefined) throw new Error("native runtime stopped");
        const response = await runtime.dispatchFetch(request.url, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          ...(request.body === null ? {} : { body: await request.text() }),
        });
        return new globalThis.Response(response.body, {
          status: response.status,
          headers: response.headers,
        });
      },
      fetch: async (request) => {
        const runtime = current();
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
        const runtime = current();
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
        const runtime = current();
        if (runtime === undefined) throw new Error("native runtime stopped");
        return runtime.dispatchFetch(new URL(pathname, await runtime.ready).toString(), {
          headers: { upgrade: "websocket", ...(await withTokens(headers)) },
        });
      },
      hibernateSpace: async () => {
        const runtime = current();
        if (runtime === undefined) throw new Error("native runtime stopped");
        await runtime.unsafeEvictDurableObject("world-owner", "SpaceDO", {
          name: await runtimeRouteName("space", decodeBrowserScope(scope)),
          webSockets: "hibernate",
        });
      },
      logs: () => logs,
      enqueue: async (body) => {
        if (current() === undefined || !fixture.queues) throw new Error("native Queue unavailable");
        const response = await request("/dispatches/enqueue", body);
        expect(response).toEqual({ status: 200, body: { disposition: "enqueued" } });
      },
      reconcileDispatches: async (cron = "*/5 * * * *") => {
        const runtime = current();
        if (runtime === undefined) throw new Error("native runtime stopped");
        return (await runtime.getWorker()).scheduled({ cron });
      },
      withSqlClient: (operation) =>
        withClient(fixture.environment, operation, fixture.database, "clockgrove_admin"),
      submit: (command, overrides = {}, credential, trace) =>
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
          undefined,
          trace,
        ),
      get scriptedConsolidation() {
        return consolidation === "scripted";
      },
      stop: async () => {
        if (!ownRuntime)
          throw new Error(
            `${testFile} stops the runtime: name it in OWN_RUNTIME (native-harness.ts)`,
          );
        await started.stop();
      },
      start: async () => {
        if (!ownRuntime)
          throw new Error(
            `${testFile} starts the runtime: name it in OWN_RUNTIME (native-harness.ts)`,
          );
        await restart(started);
      },
      replace: async (
        storageOrOptions = false,
        disableProvisioningFaults = false,
        disableProvisioningLaunch = false,
      ) => {
        if (!ownRuntime)
          throw new Error(
            `${testFile} restarts the runtime: name it in OWN_RUNTIME (native-harness.ts) with its reason`,
          );
        await started.stop();
        provisioningFaultsDisabled = disableProvisioningFaults;
        provisioningLaunchDisabled = disableProvisioningLaunch;
        if (typeof storageOrOptions === "object") consolidation = storageOrOptions.consolidation;
        else if (storageOrOptions) await started.wipe();
        await restart(started);
      },
      reset: async () => {
        await recordWave7Evidence(
          sql,
          testFile,
          running?.test.fullTestName ?? expect.getState().currentTestName ?? "unknown",
          true,
          qualificationGenesis,
        );
        await recordWave5Observability(sql);
        await started.stop();
        provisioningFaultsDisabled = false;
        provisioningLaunchDisabled = false;
        await started.wipe();
        // workerd boots while the database is restored: a Worker opens no connection until its
        // first request, which waits for this reset (issue 580).
        await restart(
          started,
          (async () => {
            await cluster(`DROP DATABASE ${database} WITH (FORCE)`);
            await cluster(`CREATE DATABASE ${database} TEMPLATE ${pristine}`);
          })(),
        );
      },
      durable: () => sql(DURABLE_SNAPSHOT),
    };
  }
}

export function canonicalResponse(body: unknown): CanonicalNode {
  if (!Array.isArray(body)) throw new Error("expected a canonical-node response");
  return body;
}

/**
 * Checks `fact` every `intervalMs` until it holds or `backstopMs` of real time has passed; the
 * caller then asserts the fact. The wait ends on the fact. The backstop only stops a wait whose
 * fact never comes, and it is at least the real time the wait had when it counted attempts at
 * psql's speed on the CI runner (issue 1191). Faster checks no longer shorten a wait.
 */
export async function untilFact(
  fact: () => boolean | Promise<boolean>,
  backstopMs: number,
  intervalMs = 10,
): Promise<void> {
  const deadline = performance.now() + backstopMs;
  while (!(await fact()) && performance.now() < deadline) await delay(intervalMs);
}

export async function waitForOwnerSql(
  sql: NativeWorldOwner["sql"],
  query: string,
  expected: string,
  backstopMs = 30_000,
): Promise<void> {
  await untilFact(async () => (await sql(query)) === expected, backstopMs);
  expect(await sql(query)).toBe(expected);
}

/** SQL that holds the runtime's next place write (a revision change) open for `seconds`, once. */
export const holdNextPlaceWrite = (name: string, seconds: number) =>
  `CREATE SEQUENCE public.${name}; GRANT USAGE ON SEQUENCE public.${name} TO clockgrove_runtime;
   CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
     IF NEW.revision <> OLD.revision THEN
       IF nextval('public.${name}') = 1 THEN PERFORM pg_sleep(${seconds}); END IF;
     END IF;
     RETURN NEW;
   END $$;
   CREATE TRIGGER ${name} BEFORE UPDATE ON clockgrove.partition_states FOR EACH ROW EXECUTE FUNCTION public.${name}()`;
/** Concurrent worlds share the cluster, so count held writes only in this test’s database. */
export const HELD_PLACE_WRITES =
  "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND usename='clockgrove_runtime' AND wait_event='PgSleep'";

/** Observe real provider completion; the backstop only stops a workflow that never gets there. */
export async function waitForNativeWorkflow(
  owner: NativeWorldOwner,
  id: string,
  expected: "complete" | "errored",
  workflow?: "readiness" | "catch-up",
): Promise<Awaited<ReturnType<LifecycleWorkflowInstance["status"]>>> {
  let status: Awaited<ReturnType<LifecycleWorkflowInstance["status"]>> = { status: "running" };
  await untilFact(async () => {
    const response = await owner.request("/provisioning/status", { id, workflow });
    if (response.status === 404) {
      expect(response.body).toEqual({ error: "instance.not_found" });
      return false;
    }
    expect(response.status).toBe(200);
    status = response.body as typeof status;
    return status.status === expected;
  }, 180_000);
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
