// The local world behind `pnpm dev:world` (issue 666): one world from a pack, provisioned in a
// disposable PostgreSQL cluster and served by the production Worker, with the remote MCP installation
// operator and its local MCP server composed (issue 670, ./world-entry.ts), in workerd (Miniflare) on
// loopback. It imports no test code, so a client needs only the command, `@clockgrove/client` and
// the protocol. With a scenario (issue 674, ./scenario.ts) it brings the world into that named
// state through ordinary protocol requests before it reports ready. Its clock stays paused; the
// owner moves it forward on command through the local-only advance route (issue 679), which runs the
// alarm's own due work, so a client sees the scene patches. scripts/dev-world.mjs is the
// launcher: it parses the options, prints the ready line and turns a signal into `stop`.
import { randomBytes } from "node:crypto";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { provisionWorld } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { initializeNamedRandomStreams, sha256Hex } from "@clockgrove/kernel";
import { PostgreSqlWorldProvisioningStore } from "@clockgrove/persistence";
import { createSimulatorPackPorts, previewSeedProjection } from "@clockgrove/simulator";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { readPackDirectory, sdkSource } from "../../../packages/simulator/cli/pack-source.js";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { applyMigrations, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { ownedSubprocess } from "../../../scripts/lib/subprocess.mjs";
import { HyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { seedProvisioningBirth } from "../src/workflows.js";
import { mcpFixtureEndpoints } from "./mcp-fixture.js";
import { readScenario, runScenario } from "./scenario.js";
import { createTestIssuer } from "./test-issuer.js";

const require = createRequire(import.meta.url);
const wranglerPackage = require.resolve("wrangler/package.json");
const { Miniflare, convertV4MiniflareOptions } = createRequire(wranglerPackage)("miniflare");
/** The production entry with the MCP installation operator composed (./world-entry.ts). */
const ENTRY = path.resolve(import.meta.dirname, "world-entry.ts");
/** The compatibility date and flags of the deployed Worker (infra/wrangler/*.json). */
const COMPATIBILITY_DATE = "2026-10-01";
const COMPATIBILITY_FLAGS = ["nodejs_compat"];
/** The queue governed research publishes tool calls on. */
const EXTERNAL_EFFECTS_QUEUE = "local-external-effects";
/**
 * Decision: a call the consumer could not finish (a storage failure; the consumer never resends) is
 * retried this often before its dead-letter queue, as the engine's native research harness does.
 */
const EXTERNAL_EFFECTS_RETRIES = 30;
const hashPorts = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };

/**
 * The owner holds every grant but authoring (forks), with MCP installation, which world owners hold
 * by default (docs/protocols/mcp.md).
 */
const OWNER_GRANTS = [
  "runtime:world-observe",
  "runtime:world-inspect",
  "runtime:world-command",
  "runtime:world-clock",
  "runtime:world-operate",
  "runtime:world-repair",
  "runtime:world-purchase",
  "runtime:mcp-install",
];
const OWNER_CEILING = ["public_scene", "operator_evidence", "conversation"];
/** A player watches and acts in the world: observe and command, no operator evidence. */
const PLAYER_GRANTS = ["runtime:world-observe", "runtime:world-command"];
const PLAYER_CEILING = ["public_scene", "conversation"];

export interface LocalWorldOptions {
  /** The pack directory. */
  readonly pack: string;
  /** Reseeds every random stream the pack declares; the pack's own seeds when absent. */
  readonly seed?: string | undefined;
  /** The pack's local scenario (`local-scenarios/<name>.json`) run before the world is ready. */
  readonly scenario?: string | undefined;
  /** The loopback port the world listens on; 0 picks a free one. */
  readonly port: number;
  /** Browser origins whose pages may read the world's answers (`CLIENT_ORIGINS`); none when absent. */
  readonly clientOrigins?: readonly string[] | undefined;
  /** The safety rules the world enables (`SAFETY_RULES`); none when absent. */
  readonly safetyRules?: readonly string[] | undefined;
  /** How long the world and its credentials last. */
  readonly sessionMs: number;
}

/** What a client needs to connect, printed as the ready line. */
export interface LocalWorldReady {
  readonly event: "clockgrove.world.ready";
  readonly version: 1;
  readonly origin: string;
  readonly scene: string;
  readonly scope: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly spaceId: string;
  };
  readonly spaces: readonly string[];
  readonly pack: { readonly id: string; readonly version: string; readonly contentHash: string };
  readonly seed: string | null;
  /** The scenario the world was brought into; null without one. */
  readonly scenario: string | null;
  /**
   * The clock is paused; POST the advance URL with the owner credential, the scope and `spanMs` to
   * move it forward by that span (issue 679).
   */
  readonly clock: { readonly running: false; readonly advance: string };
  readonly owner: { readonly principalId: string; readonly credential: string };
  readonly player: { readonly principalId: string; readonly credential: string };
  /** The deterministic MCP server the world can install (./mcp-fixture.ts). */
  readonly mcp: ReturnType<typeof mcpFixtureEndpoints>;
}

interface PackSource {
  readonly manifest: Record<string, unknown>;
  readonly resources: Readonly<Record<string, Uint8Array>>;
  readonly dependencyArtifacts: readonly unknown[];
}

interface RandomStreamDeclaration {
  readonly name: string;
  readonly seed: string;
  readonly state: readonly number[];
  readonly draws: number;
}

/**
 * The pack's source, with every declared random stream reseeded from `seed` (the kernel's
 * installation seeding) and the seed projection hash that seeding gives, when a seed is given.
 */
export async function localWorldSource(pack: string, seed?: string): Promise<PackSource> {
  const source = sdkSource(await readPackDirectory(pack)) as PackSource;
  if (seed === undefined) return source;
  if (seed.length === 0) throw new Error("--seed must not be empty");
  const streams = (source.manifest.randomStreams ?? []) as readonly RandomStreamDeclaration[];
  const seeded = initializeNamedRandomStreams(
    { version: 1, seed },
    streams.map((stream) => stream.name),
  );
  const manifest = {
    ...source.manifest,
    randomStreams: streams.map((stream) => ({
      ...stream,
      seed,
      state: (seeded[stream.name]?.state ?? []).map(Number),
      draws: 0,
    })),
  };
  const preview = await previewSeedProjection({ ...source, manifest }, hashPorts);
  if (!preview.ok) throw new Error(`the pack cannot be seeded: ${preview.error.code}`);
  return { ...source, manifest: { ...manifest, expectedSeedProjectionHash: preview.value.actual } };
}

/** The world a pack source seeds: its built artifact and genesis birth. */
export async function localWorldBirth(source: PackSource) {
  const built = await buildWorldPack(source, createSimulatorPackPorts(hashPorts));
  if (!built.ok) throw new Error(`the pack does not build: ${built.error.code}`);
  const { artifact } = built.value;
  const seeded = await seedProvisioningBirth(artifact, source);
  if (!seeded.ok) throw new Error(`the pack cannot be seeded: ${seeded.refusal.code}`);
  return { artifact, birth: seeded.birth };
}

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** The identity link and memberships of one local principal, as SQL. */
function principalRows(
  name: string,
  principalId: string,
  issuer: string,
  scope: { readonly tenantId: string; readonly worldId: string; readonly timelineId: string },
  spaces: readonly string[],
  grants: readonly string[],
  ceiling: readonly string[],
): string {
  const subject = `local-${name}`;
  const privacy = JSON.stringify({ version: 1, allowedCategories: ceiling });
  return [
    `INSERT INTO clockgrove_management.principals VALUES (${literal(principalId)}, NULL) ON CONFLICT DO NOTHING;`,
    `INSERT INTO clockgrove_management.identity_links VALUES (${literal(issuer)}, ${literal(subject)}, ${literal(`identity-${name}`)}, ${literal(principalId)}, NULL);`,
    `INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (${literal(scope.tenantId)}, ${literal(principalId)}) ON CONFLICT DO NOTHING;`,
    ...spaces.map(
      (spaceId, index) =>
        `INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at) VALUES (${[scope.tenantId, scope.worldId, scope.timelineId, spaceId, principalId, `membership-${name}-${index}`, `persona-${name}`].map(literal).join(", ")}, ARRAY['world-member'], ARRAY[${grants.map(literal).join(",")}], ${literal(privacy)}, now());`,
    ),
  ].join("\n");
}

/** A runtime role's connection to the cluster on the loopback `port`. */
function connection(environment: Readonly<Record<string, string>>, port: number, role: string) {
  const url = new URL(`postgres://${role}@127.0.0.1:${port}/clockgrove`);
  url.password = environment.PGPASSWORD ?? ["local", "fixture"].join("-");
  return url.toString();
}

/**
 * The MCP credential provider's direct connection: the admin login under the isolated
 * `clockgrove_mcp_secrets` role, as the engine's MCP installation contract test composes it.
 */
function mcpSecretConnection(environment: Readonly<Record<string, string>>, port: number) {
  const url = new URL(connection(environment, port, "clockgrove_admin"));
  url.searchParams.set("options", "-c role=clockgrove_mcp_secrets");
  return url.toString();
}

/** The admin connection the provisioning store writes through (scripts/database/lib.mjs modes). */
function adminConnection(environment: Readonly<Record<string, string>>): string {
  if (environment.PGPASSWORD !== undefined) {
    const url = new URL(`postgres://clockgrove_runtime@127.0.0.1:${environment.PGPORT}/clockgrove`);
    url.password = environment.PGPASSWORD;
    url.searchParams.set("sslmode", "disable");
    return url.toString();
  }
  const url = new URL("postgres://clockgrove_runtime@localhost/clockgrove");
  url.searchParams.set("host", `\0${environment.PGHOST?.slice(1)}/.s.PGSQL.${environment.PGPORT}`);
  return url.toString();
}

/** Bundles the production Worker into `output` and names its one entry file. */
async function bundleWorker(owner: string, output: string): Promise<string> {
  const config = path.join(owner, "wrangler.json");
  await writeFile(
    config,
    JSON.stringify({
      name: "clockgrove-world",
      main: ENTRY,
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: COMPATIBILITY_FLAGS,
    }),
  );
  const bundled = await ownedSubprocess(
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
        TMPDIR: owner,
        WRANGLER_SEND_METRICS: "false",
        CI: "true",
      },
    },
  );
  if (bundled.error !== undefined || bundled.status !== 0)
    throw new Error(`the Worker did not bundle:\n${bundled.stderr}`);
  const entries = (await readdir(output)).filter((name) => name.endsWith(".js"));
  if (entries.length !== 1 || entries[0] === undefined)
    throw new Error(`the Worker bundle has ${entries.length} entries`);
  return entries[0];
}

/** The pack's `runtime.json` (model and approver), when it has one. */
async function runtimeBindings(pack: string): Promise<Record<string, string>> {
  const text = await readFile(path.join(pack, "runtime.json"), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "{}";
      throw error;
    },
  );
  const runtime = JSON.parse(text) as { model?: unknown; approver?: unknown };
  return {
    ...(runtime.approver == null ? {} : { WORLD_APPROVER: JSON.stringify(runtime.approver) }),
    ...(runtime.model === undefined ? {} : { WORLD_MODEL_CONFIG: JSON.stringify(runtime.model) }),
  };
}

/**
 * Runs one local world until `stop` resolves or the session bound passes, calling `ready` once it
 * accepts connections. Every temporary directory, the cluster and workerd are gone when it returns.
 */
export async function runLocalWorld(
  options: LocalWorldOptions,
  ready: (line: LocalWorldReady) => void,
  stop: Promise<void>,
): Promise<void> {
  const owner = await mkdtemp(path.join(tmpdir(), "clockgrove-world-"));
  const output = path.join(owner, "bundle");
  // The Worker bundles while the cluster starts; a failed bundle is reported where it is awaited.
  const bundling = bundleWorker(owner, output);
  bundling.catch(() => undefined);
  try {
    const source = await localWorldSource(options.pack, options.seed);
    const { artifact, birth } = await localWorldBirth(source);
    const scope = birth.world;
    const spaces = birth.spaces.map((space) => space.spaceId);
    const firstSpace = spaces[0];
    if (firstSpace === undefined) throw new Error("the pack declares no space");
    const scenario =
      options.scenario === undefined
        ? undefined
        : await readScenario(options.pack, options.scenario);
    // The world trusts a test issuer of its own; each principal's token lasts as long as the world.
    const issuer = await createTestIssuer();
    const lifetime = { expiresIn: Math.ceil(options.sessionMs / 1000) };
    // The owner's token carries a verified age and the player's does not, so a world started with
    // `--safety-rule adults-only-free-text-chat` shows both sides of the rule.
    const credentials = {
      owner: await issuer.mint("local-owner", { ...lifetime, claims: { age_verified: true } }),
      player: await issuer.mint("local-player", lifetime),
    };
    await withDisposableDatabase(
      async (fixture: {
        tools: { psql: string };
        environment: Record<string, string>;
        withLoopbackTransport<T>(operation: (port: number) => Promise<T>): Promise<T>;
      }) => {
        const sql = (text: string) => psqlQuery(fixture.tools, fixture.environment, text);
        await applyMigrations(fixture.tools, fixture.environment);
        await sql(
          `INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES (${literal(scope.tenantId)}, 'local');
           INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (${literal(scope.tenantId)}, 'principal-runtime')`,
        );
        const authorization = {
          tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
          principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
          privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
        };
        const client = new HyperdrivePostgreSqlClient(adminConnection(fixture.environment));
        try {
          await provisionWorld(
            { authorization, caseId: `case-${scope.worldId}`, artifact, source },
            {
              store: new PostgreSqlWorldProvisioningStore(client),
              genesis: { seed: async () => ({ ok: true, birth }) },
              decodeResource,
            },
          );
        } finally {
          await client.close();
        }
        await sql(
          [
            "UPDATE clockgrove.timeline_partitions SET routing_epoch=1;",
            principalRows(
              "owner",
              "principal-runtime",
              issuer.issuer,
              scope,
              spaces,
              OWNER_GRANTS,
              OWNER_CEILING,
            ),
            principalRows(
              "player",
              "principal-player",
              issuer.issuer,
              scope,
              spaces,
              PLAYER_GRANTS,
              PLAYER_CEILING,
            ),
          ].join("\n"),
        );
        const entry = await bundling;
        const bindings = await runtimeBindings(options.pack);
        await fixture.withLoopbackTransport(async (port) => {
          const runtime = new Miniflare(
            convertV4MiniflareOptions({
              name: "clockgrove-world",
              host: "127.0.0.1",
              port: options.port,
              rootPath: owner,
              modulesRoot: output,
              modules: true,
              scriptPath: path.join(output, entry),
              compatibilityDate: COMPATIBILITY_DATE,
              compatibilityFlags: COMPATIBILITY_FLAGS,
              resourcePersistencePath: path.join(owner, "storage"),
              cf: false,
              durableObjects: {
                MCP_OPERATOR_DO: { className: "McpOperatorDO", useSQLite: true },
                WORLD_DO: { className: "WorldDO", useSQLite: true },
                SPACE_DO: { className: "SpaceDO", useSQLite: true },
                ACTOR_AGENT_DO: { className: "ActorAgentDO", useSQLite: true },
              },
              serviceBindings: {
                PROVISIONING_ENTRY: {
                  name: "clockgrove-world",
                  entrypoint: "WorldProvisioningEntrypoint",
                },
              },
              workflows: {
                WORLD_CATCH_UP_WORKFLOW: {
                  name: "world-catch-up",
                  className: "WorldCatchUpWorkflow",
                },
                WORLD_PROVISIONING_WORKFLOW: {
                  name: "world-provisioning",
                  className: "WorldProvisioningWorkflow",
                },
                WORLD_READINESS_WORKFLOW: {
                  name: "world-readiness",
                  className: "WorldReadinessWorkflow",
                },
              },
              hyperdrives: {
                HYPERDRIVE: connection(fixture.environment, port, "clockgrove_runtime"),
              },
              r2Buckets: { ARTIFACTS_BUCKET: "local-artifacts" },
              // Governed research publishes each tool call here (./world-entry.ts). The world
              // consumes it unless its scenario holds external effects, so a call stays queued.
              queueProducers: {
                EXTERNAL_EFFECTS_QUEUE: EXTERNAL_EFFECTS_QUEUE,
                EXTERNAL_EFFECTS_DLQ: `${EXTERNAL_EFFECTS_QUEUE}-dlq`,
              },
              queueConsumers:
                scenario?.externalEffects === "held"
                  ? {}
                  : {
                      [EXTERNAL_EFFECTS_QUEUE]: {
                        maxBatchTimeout: 0,
                        maxRetries: EXTERNAL_EFFECTS_RETRIES,
                        deadLetterQueue: `${EXTERNAL_EFFECTS_QUEUE}-dlq`,
                      },
                    },
              bindings: {
                ...bindings,
                MANAGEMENT_DATABASE_URL: connection(
                  fixture.environment,
                  port,
                  "clockgrove_management_reader",
                ),
                WORLD_AUTHORIZATION_DATABASE_URL: connection(
                  fixture.environment,
                  port,
                  "clockgrove_world_reader",
                ),
                MCP_SECRET_DATABASE_URL: mcpSecretConnection(fixture.environment, port),
                TRUSTED_ISSUERS: JSON.stringify([
                  { ...issuer.setting, claims: { ageVerified: "age_verified" } },
                ]),
                CLIENT_ORIGINS: JSON.stringify(options.clientOrigins ?? []),
                SAFETY_RULES: JSON.stringify(options.safetyRules ?? []),
                RESEARCH_DATABASE_URL: connection(fixture.environment, port, "clockgrove_admin"),
                // Per-run secrets: nothing they protect outlives the run. RUNTIME_SIGNING_SECRET
                // signs scene joins and connection tickets.
                MCP_CREDENTIAL_KEY: randomBytes(32).toString("base64url"),
                RUNTIME_SIGNING_SECRET: randomBytes(32).toString("hex"),
                USAGE_WEBHOOK_SECRET: randomBytes(32).toString("hex"),
                ARTIFACT_KEYRING: JSON.stringify({
                  version: 1,
                  current: "local-kek-1",
                  keys: { "local-kek-1": randomBytes(32).toString("base64url") },
                }),
                PROVIDER_ENVIRONMENT: "local",
                WORLD_REACTIONS_QUEUE_NAME: "local-world-reactions",
                COGNITIVE_INDEXING_QUEUE_NAME: "local-cognitive-indexing",
                EXTERNAL_EFFECTS_QUEUE_NAME: EXTERNAL_EFFECTS_QUEUE,
              },
            }),
          );
          try {
            const origin = new URL((await runtime.ready) as URL).origin;
            const scene = new URL("/v1/projection", origin);
            scene.protocol = "ws:";
            const worldScope = {
              tenantId: scope.tenantId,
              worldId: scope.worldId,
              timelineId: scope.timelineId,
              spaceId: firstSpace,
            };
            if (scenario !== undefined) {
              const stopping = new AbortController();
              void stop.then(
                () => stopping.abort(),
                () => undefined,
              );
              await runScenario(
                scenario,
                { origin, scope: worldScope, credentials },
                stopping.signal,
              );
              // Stopped before the scenario's state was reached: no ready line.
              if (stopping.signal.aborted) return;
            }
            ready({
              event: "clockgrove.world.ready",
              version: 1,
              origin,
              scene: scene.toString(),
              scope: worldScope,
              spaces,
              pack: {
                id: artifact.packId,
                version: artifact.version,
                contentHash: artifact.contentHash,
              },
              seed: options.seed ?? null,
              scenario: options.scenario ?? null,
              clock: {
                running: false,
                advance: new URL("/v1/runtime/clock/advance", origin).toString(),
              },
              owner: { principalId: "principal-runtime", credential: credentials.owner },
              player: { principalId: "principal-player", credential: credentials.player },
              mcp: mcpFixtureEndpoints(),
            });
            let bound: NodeJS.Timeout | undefined;
            await Promise.race([
              stop,
              new Promise<void>((resolve) => {
                bound = setTimeout(resolve, options.sessionMs);
              }),
            ]);
            clearTimeout(bound);
          } finally {
            await runtime.dispose();
          }
        });
      },
      { deadlineMs: options.sessionMs + 5 * 60_000 },
    );
  } finally {
    // wrangler writes into the directory until it exits.
    await bundling.catch(() => undefined);
    await rm(owner, { recursive: true, force: true });
    await access(owner).then(
      () => {
        throw new Error(`could not remove ${owner}`);
      },
      () => undefined,
    );
  }
}
