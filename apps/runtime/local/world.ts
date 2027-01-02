// The local world behind `pnpm dev:world` (issue 666): one world from a pack, provisioned in a
// local PostgreSQL cluster and served by the production Worker, with the remote MCP installation
// operator and its local MCP server composed (issue 670, ./world-entry.ts), in workerd (Miniflare) on
// loopback. It imports no test code, so a client needs only the command, `@clockgrove/client` and
// the protocol. With a scenario (issue 674, ./scenario.ts) it brings the world into that named
// state through ordinary protocol requests before it reports ready. Its clock stays paused; the
// owner moves it forward on command through the local-only advance route (issue 679), which runs the
// alarm's own due work, so a client sees the scene patches. scripts/dev-world.mjs is the
// launcher: it parses the options, prints the ready line and turns a signal into `stop`.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { access, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { placesPolicyOf, provisionWorld } from "@clockgrove/application";
import {
  constructActorAddress,
  decodeActorTargetBinding,
  decodeOpaqueId,
  decodePrivacyCeiling,
} from "@clockgrove/contracts";
import { CONSOLIDATION_PAGE } from "@clockgrove/kernel";
import { MODEL_GATEWAYS } from "@clockgrove/model-gateway";
import {
  PostgreSqlWorldProvisioningStore,
  type R2BucketLike,
  type R2ObjectEraser,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { LocalEnvironment } from "../../../infra/local-environment.js";
import { pictureSettings, validateLocalAssets } from "../../../infra/media-factory.js";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { applyMigrations, psqlQuery, sharedServerVariable, withDisposableDatabase, withSavedDatabase } from "../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { runtimeLogs } from "../../../scripts/database/test-context.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { ownedSubprocess } from "../../../scripts/lib/subprocess.mjs";
import {
  HyperdrivePostgreSqlClient,
  withHyperdrivePostgreSqlClient,
} from "../src/hyperdrive-postgres.js";
import type { TrustedIssuerSetting } from "../src/trusted-issuers.js";
import type { WorldMedia } from "../src/world-media.js";
import { claimGuest, playerStay } from "../src/world-passes.js";
import {
  literal,
  localWorldPrincipalRows,
  OWNER_CEILING,
  OWNER_GRANTS,
  principalRows,
  TEST_OWNER_PRINCIPAL,
} from "./hosted-fixture.js";
import { LAUNCHER_HEADER } from "./launcher.js";
import { openLocalSave } from "./local-save.js";
import { mcpFixtureEndpoints } from "./mcp-fixture.js";
import { localCheck, localMedia } from "./media.js";
import type { RefereeScript } from "./referee-decisions.js";
import { readScenario, runScenario } from "./scenario.js";
import { localSpend, pricedJudge } from "./spend.js";
import { createTestIssuer } from "./test-issuer.js";
import {
  guestDefinition,
  isReferenceShowcase,
  localWorldBirth,
  localWorldSource,
  packMediaFiles,
  standalone,
} from "./world-pack.js";

const require = createRequire(import.meta.url);
const wranglerPackage = require.resolve("wrangler/package.json");
const { Miniflare, convertV4MiniflareOptions } = createRequire(wranglerPackage)("miniflare");
/** The production entry with the MCP installation operator composed (./world-entry.ts). */
const ENTRY = path.resolve(import.meta.dirname, "world-entry.ts");
export const HOSTED_ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
/** The compatibility date and flags of the deployed Worker (infra/wrangler/*.json). */
const COMPATIBILITY_DATE = "2026-10-01";
const COMPATIBILITY_FLAGS = ["nodejs_compat"];
const INDEXING_QUEUE = "local-cognitive-indexing";
const REACTIONS_QUEUE = "local-world-reactions";
/** The queue governed research publishes tool calls on. */
const EXTERNAL_EFFECTS_QUEUE = "local-external-effects";
/**
 * Decision: a call the consumer could not finish (a storage failure; the consumer never resends) is
 * retried this often before its dead-letter queue, as the engine's native research harness does.
 */
const EXTERNAL_EFFECTS_RETRIES = 30;

/**
 * Decision: four consolidation pages. A village whose residents all remember one event starts a whole
 * page of workflows at once, a connection each, and a bridge at its default of 16 cuts off the
 * requests beside them, which the world then refuses as unauthenticated. Below PostgreSQL's own 100.
 */
const WORLD_CONNECTIONS = 4 * CONSOLIDATION_PAGE;

export interface LocalDatabaseFixture {
  tools: { psql: string };
  environment: Record<string, string>;
  withLoopbackTransport<T>(
    operation: (port: number) => Promise<T>,
    options?: { readonly connections?: number; readonly reuseSessions?: boolean },
  ): Promise<T>;
}

// A restarted Worker must be able to read the same conversation artifacts and resolve the same guest citations.
const fixtureKeys = new WeakMap<
  LocalDatabaseFixture,
  { artifact: string; signing: string; storage?: string | undefined }
>();

export interface LocalWorldOptions {
  /** Only the launcher selects a save. Injected test databases stay caller-owned. */
  readonly storage?: "saved" | "ephemeral";
  /** Caller-owned disposable database with a schema already installed, for restart journeys. */
  readonly database?: {
    fixture: LocalDatabaseFixture;
    mode: "provision" | "resume";
    /** The journey delivers pending dispatches through the place owner itself. */
    manualReactions?: boolean;
    disableWakeTriage?: boolean;
    /** Isolate calls measured on a shared wire from independent work of earlier answers. */
    manualPlayHints?: boolean;
    /** Let an independent snapshot writer use the same bucket as this fixture's Worker. */
    onArtifactBucket?: (bucket: R2BucketLike) => void;
  };
  readonly spendCapMicrousd?: number;
  /** Loopback stand-in for gateway journeys. Never set by a pack or CLI argument. */
  readonly gatewayOrigin?: string;
  /**
   * Prebuilt local Worker shared by journeys that start multiple isolated worlds. A pending bundle
   * builds while each world's database starts.
   */
  readonly workerScript?: string | Promise<string>;
  /** Exercise guest-only deployments without the local test issuer. */
  readonly noTestIssuer?: true;
  /** In-process fixture for sequential guest traffic in a paused local world. */
  readonly onGuestFixture?: (fixture: {
    expectedCitation(id: string): string;
    scheduled(): Promise<void>;
    spaceStorage(route: string): Promise<{ keys: number; alarm: number | null }>;
    environment: LocalDatabaseFixture["environment"];
    runtime: HyperdrivePostgreSqlClient;
    authority: HyperdrivePostgreSqlClient;
    /** The run's `ARTIFACT_KEYRING`. */
    keyring: string;
  }) => void;
  /** Test journeys: answers every request the world's Worker makes to the internet. */
  readonly outbound?: (request: Request) => Promise<Response>;
  /** A scripted moderation judge on the in-process outbound transport. */
  readonly testJudge?: boolean;
  readonly play?: Omit<LocalEnvironment, "playerMedia">;
  /** Test journeys may reuse clean, reset PostgreSQL sessions on this world’s fixture bridge. */
  readonly reuseSessions?: boolean;
  /** The pack directory. */
  readonly pack: string;
  /** Persistent root for guest credentials, independent of the disposable shared database. */
  readonly guestDirectory?: string;
  /** Exact attempt text to recorded rulings, overriding the referee gateway. */
  readonly refereeScript?: RefereeScript;
  /** Test journeys: awaited at each step of a guest's keyed shared action, to force an overlap. */
  readonly onGuestAction?: (
    step: "claim" | "bytes" | "check" | "answer" | "wait",
    key: string,
  ) => unknown;
  /** Count guest issuer lookups in wire journeys without exposing the credential. */
  readonly onGuestLookup?: () => void;
  /** Wall time in milliseconds for guest credentials, independent of simulated turns. */
  readonly guestNow?: () => number;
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
  /** The local owner opts in at startup, outside the pack and the participant API. */
  readonly grantPlayerMoveObject?: boolean | undefined;
  /**
   * Requests each caller may make a minute, as a hosted world's `budgets.requestsPerMinute`. The
   * default is a new world's 60, raised for this repository's own tests and playtests.
   */
  readonly requestsPerMinute?: number | undefined;
  /** Address fallback for unauthenticated requests. Defaults to the caller limit. */
  readonly addressRequestsPerMinute?: number | undefined;
  /** How long the world and its credentials last. */
  readonly sessionMs: number;
  /**
   * An owner of a shared-key issuer (`key`: its base64url key, at least 32 bytes), linked as a
   * hosted deploy links its test owner (./hosted-fixture.ts). `issuer.claims` maps engine facts to
   * the claims of the tokens minted with that key (`{ media: "media" }`, say); none when absent.
   */
  readonly testOwner?:
    | {
        readonly issuer: {
          readonly issuer: string;
          readonly audience: string;
          readonly claims?: Readonly<Record<string, string>>;
        };
        readonly subject: string;
        readonly key: string;
      }
    | undefined;
  /** Empty scopes for rollback-only Wave 8 command qualification. */
  readonly qualificationTenants?: readonly string[];
  /** Receives each line the Worker logs, instead of the console. */
  readonly onRuntimeLog?: ((message: string) => void) | undefined;
  /** Called with the world's pack; what it returns receives each guest request and its answer. */
  readonly onGuestPlay?:
    | ((pack: {
        id: string;
        version: string;
      }) => (exchange: { request: string; answer: string }) => void)
    | undefined;
  /** Verified folder snapshot for the local Worker’s assets binding. */
  readonly paintings?: {
    settings: Pick<
      import("../src/world-media.js").WorldMediaSettings,
      "shipped" | "pictureLookDigest" | "thingIds" | "namedPieces" | "facts" | "families" | "spots"
    >;
    objects: readonly { key: string; bytes: Uint8Array }[];
  };
  /** Enable the private factory binding. Paid commands also require capped gateway access. */
  readonly mediaFactory?: true | import("../src/world-media.js").WorldMediaSettings;
  readonly mediaCommand?: Parameters<typeof localMedia>[1];
  readonly mediaSearch?: { readonly url: string; readonly key: string };
  readonly playerMedia?:
    | {
        settings: import("../src/player-media-intake.js").PlayerMediaSettings;
        rekognitionRegion?: string;
        executable?: string;
        slot?: { fetch(request: Request): Promise<Response> };
        bucket?: R2BucketLike & R2ObjectEraser;
        asset?: (id: string) => Promise<Response>;
      }
    | undefined;
}

/** What a client needs to connect, printed as the ready line. */
export interface LocalWorldReady {
  readonly saveDirectory?: string;
  readonly spendCapMicrousd?: number;
  readonly event: "clockgrove.world.ready";
  readonly version: 1;
  readonly origin: string;
  readonly mcpUrl: string;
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
  /** Separate least-privilege roles, present only in the local reference showcase. */
  readonly author?: { readonly principalId: string; readonly credential: string };
  readonly guide?: { readonly principalId: string; readonly credential: string };
  readonly investigator?: { readonly principalId: string; readonly credential: string };
  /** The deterministic MCP server the world can install (./mcp-fixture.ts). */
  readonly mcp: ReturnType<typeof mcpFixtureEndpoints>;
}

/**
 * The fixture's database: `clockgrove` on a cluster of its own, a borrowed copy inside a Vitest run
 * that serves the shared test server.
 */
function database(environment: Readonly<Record<string, string>>): string {
  return environment.PGDATABASE ?? "clockgrove";
}

/** A runtime role's connection to the cluster on the loopback `port`. */
function connection(environment: Readonly<Record<string, string>>, port: number, role: string) {
  const url = new URL(`postgres://${role}@127.0.0.1:${port}/${database(environment)}`);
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

/** A single owner action covers all of the player's memberships in this disposable world. */
function playerSettlementGrant(
  { tenantId, worldId, timelineId }: Omit<LocalWorldReady["scope"], "spaceId">,
  spaces: readonly string[],
) {
  const scope = { tenantId, worldId, timelineId };
  const target = constructActorAddress(
    decodeActorTargetBinding({ ...scope, kind: "world", id: worldId }),
  );
  const owner = "principal-runtime";
  const grantee = "principal-player";
  const grant = "runtime:world-move-object";
  const audit = JSON.stringify({
    event: "clockgrove.local.grant",
    owner,
    grantee,
    scope,
    spaces,
    grant,
  });
  const commandId = "local-grant-player-move-object";
  const actionId = `action:${commandId}`;
  const attribution = JSON.stringify({
    principalId: owner,
    effectiveActorId: owner,
    causalRootActionId: actionId,
  });
  const tenant = literal(tenantId);
  const world = literal(worldId);
  const timeline = literal(timelineId);
  const command = literal(commandId);
  const decision = literal(`decision:${commandId}`);
  const sql = `
    INSERT INTO clockgrove.command_receipts
      (tenant_id, command_id, request_hash, command_bytes, target_address, status, provenance,
       attribution, action_id, correlation_id, expected)
    SELECT ${tenant}, ${command}, 'sha256:' || encode(sha256(bytes), 'hex'), bytes,
           ${literal(JSON.stringify(target))}, 'pending', 'attributed', ${literal(attribution)},
           ${literal(actionId)}, ${command}, '{}'
    FROM (SELECT convert_to(${literal(audit)}, 'UTF8') AS bytes) request;
    WITH granted AS (
      UPDATE clockgrove.world_memberships SET grants=array_append(grants, ${literal(grant)})
      WHERE tenant_id=${tenant} AND world_id=${world} AND timeline_id=${timeline}
        AND principal_id=${literal(grantee)}
      RETURNING space_id
    )
    INSERT INTO clockgrove.authority_decisions
      (tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id,
       action_id, attribution, inputs)
    SELECT DISTINCT tenant_id, ${decision}, ${command}, 'allow', world_id, timeline_id,
           ${literal(actionId)}, ${literal(attribution)}::jsonb,
           jsonb_build_object('principalId', principal_id, 'roles', roles, 'grants', grants,
                              'privacyCeiling', privacy_ceiling)
    FROM clockgrove.world_memberships
    WHERE tenant_id=${tenant} AND world_id=${world} AND timeline_id=${timeline}
      AND principal_id=${literal(owner)} AND (SELECT count(*) FROM granted)=${spaces.length};
    UPDATE clockgrove.command_receipts
    SET status='committed', authority_decision_id=${decision}, committed_at=statement_timestamp(),
        result=convert_from(command_bytes, 'UTF8')::jsonb
    WHERE tenant_id=${tenant} AND command_id=${command}
    RETURNING convert_from(command_bytes, 'UTF8');`;
  return { sql, audit };
}

/** The admin connection the provisioning store writes through (scripts/database/lib.mjs modes). */
function adminConnection(environment: Readonly<Record<string, string>>): string {
  if (environment.PGPASSWORD !== undefined) {
    const url = new URL(
      `postgres://clockgrove_runtime@127.0.0.1:${environment.PGPORT}/${database(environment)}`,
    );
    url.password = environment.PGPASSWORD;
    url.searchParams.set("sslmode", "disable");
    return url.toString();
  }
  const url = new URL(`postgres://clockgrove_runtime@localhost/${database(environment)}`);
  url.searchParams.set("host", `\0${environment.PGHOST?.slice(1)}/.s.PGSQL.${environment.PGPORT}`);
  return url.toString();
}

/**
 * Bundle the local Worker, or another `entry` such as the hosted one, under the caller's temporary
 * directory and return its entry path. Vitest runs share the build of the entry their global setup prepared.
 */
export async function bundleLocalWorker(owner: string, entry = ENTRY): Promise<string> {
  if (process.env.VITEST) {
    if (entry === ENTRY && process.env.CLOCKGROVE_TEST_LOCAL_WORKER)
      return process.env.CLOCKGROVE_TEST_LOCAL_WORKER;
    if (entry === HOSTED_ENTRY && process.env.CLOCKGROVE_TEST_HOSTED_WORKER)
      return process.env.CLOCKGROVE_TEST_HOSTED_WORKER;
  }
  const output = path.join(owner, "bundle");
  const config = path.join(owner, "wrangler.json");
  await writeFile(
    config,
    JSON.stringify({
      name: "clockgrove-world",
      main: entry,
      compatibility_date: COMPATIBILITY_DATE,
      compatibility_flags: COMPATIBILITY_FLAGS,
      // As the deployed Workers: naming every function as it is made costs a busy owner CPU.
      keep_names: false,
      ...(process.env.VITEST && { define: { CLOCKGROVE_TEST_WORKER: "true" } }),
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
    throw new Error(
      `the Worker did not bundle (${bundled.error ?? bundled.signal ?? bundled.status}):\n${bundled.stderr}`,
    );
  const entries = (await readdir(output)).filter((name) => name.endsWith(".js"));
  if (entries.length !== 1 || entries[0] === undefined)
    throw new Error(`the Worker bundle has ${entries.length} entries`);
  return path.join(output, entries[0]);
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
  gatewayKey = process.env[MODEL_GATEWAYS[options.play?.modelGateway ?? "vercel"].credential],
  mediaGatewayKey = options.play?.modelGateway === "openrouter" ? undefined : gatewayKey,
): Promise<void> {
  if (process.env.MEDIA_DESK_SIGNING_JWK?.trim())
    throw new Error("Remove MEDIA_DESK_SIGNING_JWK before starting a local world");
  const play = options.play;
  const crisis = play?.crisisJudge && pricedJudge(play.crisisJudge);
  const moderation = play?.moderationJudge && pricedJudge(play.moderationJudge);
  const { priceUsdPerMTok: _price, ...shadow } = moderation ?? {};
  const gateway = play?.modelGateway ?? "vercel";
  const credential = MODEL_GATEWAYS[gateway].credential;
  const mediaKey = mediaGatewayKey?.trim();
  const rawMedia = options.mediaFactory === true ? {} : options.mediaFactory;
  // The installed launcher validates before sending settings to this child over IPC.
  if (!standalone && (rawMedia?.look || rawMedia?.set)) await validateLocalAssets(rawMedia);
  const key = gatewayKey?.trim();
  const recorded = options.refereeScript;
  const cap = options.spendCapMicrousd;
  if ((key || mediaKey) && (cap === undefined || !Number.isSafeInteger(cap) || cap <= 0))
    throw new Error(
      (key ? credential : "VERCEL_AI_GATEWAY_API_KEY") + " requires --spend-cap <dollars>",
    );
  const telemetry = Object.fromEntries(
    ["TELEMETRY_OTLP_ENDPOINT", "TELEMETRY_OTLP_HEADERS", "TELEMETRY_PSEUDONYM_KEY"].flatMap(
      (key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]]),
    ),
  );
  const testOwner = options.testOwner;
  let save: Awaited<ReturnType<typeof openLocalSave>> | undefined;
  let memberPlay = false;
  let guests: ReturnType<typeof import("./living-guests.js").localGuests> | undefined;
  let wallOffsetMs = 0;
  const platformNow = options.guestNow ?? Date.now;
  const owner = await mkdtemp(path.join(tmpdir(), "clockgrove-world-"));
  const script =
    options.workerScript ??
    (standalone ? path.join(import.meta.dirname, "world-entry.js") : undefined);
  // The Worker bundles while the cluster starts; a failed bundle is reported where it is awaited.
  const bundling = script ? Promise.resolve(script) : bundleLocalWorker(owner);
  bundling.catch(() => undefined);
  try {
    const pack = await realpath(options.pack);
    const files = options.playerMedia;
    const check =
      files &&
      (files.slot ?? {
        fetch: localCheck(
          {
            ...process.env,
            ...(files.rekognitionRegion && { AWS_REGION: files.rekognitionRegion }),
            AI_GATEWAY_API_KEY: undefined,
          },
          mediaKey
            ? {
                key: mediaKey,
                reserve: () => spend?.reserveMedia(files.settings.limitMicrousd),
              }
            : undefined,
          files.executable,
        ),
      });
    const assets = files && !files.asset ? await packMediaFiles(pack) : [];
    const asset =
      files?.asset ??
      (async (id: string) => {
        const file = assets.find((f) => f.assetId === id);
        return file
          ? new Response(new Uint8Array(file.bytes), {
              headers: { "content-type": file.mediaType },
            })
          : new Response(null, { status: 404 });
      });
    let playerConnection = "";

    const showcase = await isReferenceShowcase(pack, options.scenario);
    const source = await localWorldSource(pack, options.seed, options.scenario);
    const { artifact, birth } = await localWorldBirth(source);
    if (options.storage === "saved")
      save = await openLocalSave(pack, artifact.contentHash, options);
    // A departure is delivered to the other place by the world-reactions consumer.
    const divided =
      placesPolicyOf(
        birth.resources.filter(({ kind }) => kind === "policies"),
        decodeResource,
      ) !== undefined;
    const scope = birth.world;
    const spaces = birth.spaces.map((space) => space.spaceId);
    const firstSpace = spaces[0];
    if (firstSpace === undefined) throw new Error("the pack declares no space");
    const scenario =
      options.scenario === undefined ? undefined : await readScenario(pack, options.scenario);
    const consumeEffects = scenario?.externalEffects !== "held";
    const issuer = await createTestIssuer();
    const issuers: TrustedIssuerSetting[] = options.noTestIssuer
      ? []
      : [{ ...issuer.setting, claims: { ageVerified: "age_verified" } }];
    const keys: Record<string, string> = {};
    if (testOwner) {
      issuers.push({ kind: "shared-key", ...testOwner.issuer });
      keys[testOwner.issuer.issuer] = testOwner.key;
    }
    const published = await guestDefinition(source, birth);
    if (published) {
      const root =
        options.guestDirectory ??
        (options.storage ? path.join(save?.root ?? owner, "guests") : undefined) ??
        path.join(
          process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
          "clockgrove",
          "guests",
        );
      memberPlay = true;
      const { localGuests } = await import("./living-guests.js");
      const installation = createHash("sha256")
        .update(JSON.stringify([pack, artifact.packId, options.seed]))
        .digest("hex");
      guests = localGuests(
        path.join(root, "visitors", installation),
        () => platformNow() + wallOffsetMs,
        {
          scope,
          spaces,
          policy: published.definition.policy,
          media: { ...rawMedia, ...options.paintings?.settings },
          issuers,
          keys,
          claimGuest: claimGuest((run) => withHyperdrivePostgreSqlClient(playerConnection, run)),
          playerStay: (guest, scope) =>
            playerStay(
              (run) => withHyperdrivePostgreSqlClient(playerConnection, run),
              guest,
              scope,
            ),
          ...(options.onGuestAction && { onGuestAction: options.onGuestAction }),
        },
      );
    }
    const lifetime = { expiresIn: Math.ceil(options.sessionMs / 1000) };
    // The owner's token carries a verified age and the player's does not, so a world started with
    // `--safety-rule adults-only-free-text-chat` shows both sides of the rule.
    const credentials = {
      owner: await issuer.mint("local-owner", { ...lifetime, claims: { age_verified: true } }),
      player: await issuer.mint("local-player", lifetime),
      ...(showcase
        ? {
            author: await issuer.mint("local-product-author", lifetime),
            guide: await issuer.mint("local-product-guide", lifetime),
            investigator: await issuer.mint("local-product-investigator", lifetime),
          }
        : {}),
    };
    const spend =
      (key || mediaKey) && cap !== undefined
        ? localSpend(key, cap, credentials.owner, options.gatewayOrigin, {
            gateway,
            moderation,
            crisis,
          })
        : undefined;
    const provided = options.database;
    const saved = save?.database;
    const withDatabase = provided
      ? (run: (fixture: LocalDatabaseFixture) => Promise<void>) => run(provided.fixture)
      : saved
        ? withSavedDatabase(saved)
        : withDisposableDatabase;
    await withDatabase(
      async (fixture: LocalDatabaseFixture) => {
        if (!provided) await applyMigrations(fixture.tools, fixture.environment);
        if (!save?.resume && provided?.mode !== "resume") {
          const sql = (text: string) => psqlQuery(fixture.tools, fixture.environment, text);
          await sql(
            `INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES (${literal(scope.tenantId)}, 'local');
           INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (${literal(scope.tenantId)}, 'principal-runtime');
           INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person) VALUES (${literal(scope.tenantId)}, 20)`,
          );
          for (const tenant of options.qualificationTenants ?? []) {
            await sql(`INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES (${literal(tenant)}, 'wave8-qualification');
            INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (${literal(tenant)}, 'principal-wave8-qualification')`);
          }
          const authorization = {
            tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
            principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
            privacyCeiling: decodePrivacyCeiling({
              version: 1,
              allowedCategories: ["public_scene"],
            }),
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
          const grant = options.grantPlayerMoveObject
            ? playerSettlementGrant(scope, spaces)
            : undefined;
          // psql executes this single --command in one transaction, including the grant's receipt.
          const provisioned = await sql(
            [
              "UPDATE clockgrove.timeline_partitions SET routing_epoch=1;",
              localWorldPrincipalRows(issuer.issuer, scope, spaces, showcase),
              grant?.sql,
              ...(testOwner === undefined
                ? []
                : [
                    principalRows(
                      "test-owner",
                      TEST_OWNER_PRINCIPAL,
                      testOwner.issuer.issuer,
                      testOwner.subject,
                      scope,
                      spaces,
                      OWNER_GRANTS,
                      OWNER_CEILING,
                      ["world-member", "owner"],
                    ),
                  ]),
            ].join("\n"),
          );
          if (grant) {
            if (!provisioned.split("\n").includes(grant.audit))
              throw new Error("missing local grant receipt");
            process.stderr.write(`${grant.audit}\n`);
          }
        }
        // Session spend starts over even when world birth is skipped. An injected
        // resume keeps its caller's budget. Scripted calls reserve at least one microdollar.
        if (provided?.mode !== "resume") {
          const allowance = recorded ? 1_000_000 : key ? cap : undefined;
          if (allowance !== undefined || save?.resume)
            await psqlQuery(
              fixture.tools,
              fixture.environment,
              `INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd)
               VALUES (${literal(scope.tenantId)},${literal(scope.worldId)},${allowance !== undefined},${allowance ?? 0})
               ON CONFLICT (tenant_id,world_id) DO UPDATE SET
                 enabled=excluded.enabled,limit_microusd=excluded.limit_microusd,spent_microusd=0`,
            );
        }
        const entry = await bundling;
        const bindings = await runtimeBindings(pack);
        const media = options.mediaFactory
          ? localMedia(
              mediaKey && spend && !options.gatewayOrigin ? { key: mediaKey, spend } : undefined,
              options.mediaCommand,
            )
          : undefined;
        const mediaSettings: WorldMedia["settings"] | undefined = rawMedia
          ? {
              ...rawMedia,
              ...pictureSettings(
                rawMedia.look as Record<string, unknown> | undefined,
                rawMedia.files,
              ),
              ...options.paintings?.settings,
            }
          : options.paintings && { ...options.paintings.settings, shippedOnly: true };
        const serve = async (port: number) => {
          const managementUrl = connection(
            fixture.environment,
            port,
            "clockgrove_management_reader",
          );
          const worldUrl = connection(fixture.environment, port, "clockgrove_runtime");
          // Miniflare resolves port zero only after startup. Never trust the request Host as our origin.
          let origin: string;
          const resumed =
            provided?.mode === "resume" ? fixtureKeys.get(provided.fixture) : undefined;
          const artifactKey =
            save?.artifact ?? resumed?.artifact ?? randomBytes(32).toString("base64url");
          const usageSecret = save?.webhook ?? randomBytes(32).toString("hex");
          const signing = save?.signing ?? resumed?.signing ?? randomBytes(32).toString("hex");
          // A resumed fixture needs its snapshot bytes as well as the SQL rows and key.
          // Keep them in the caller's temporary tree for exactly that database lifetime.
          const storage =
            resumed?.storage ??
            (provided && options.guestDirectory
              ? path.join(options.guestDirectory, "storage", randomBytes(16).toString("hex"))
              : undefined);
          if (provided)
            fixtureKeys.set(provided.fixture, { artifact: artifactKey, signing, storage });
          const keyring = JSON.stringify({
            version: 1,
            current: "local-kek-1",
            keys: { "local-kek-1": artifactKey },
          });
          const record = options.onGuestPlay?.({
            id: artifact.packId,
            version: artifact.version,
          });
          const launcher = randomBytes(32).toString("hex");
          const requestsPerMinute =
            options.requestsPerMinute ??
            (process.env.VITEST || process.env.CLOCKGROVE_PLAYTEST === "1" ? 10_000 : 60);
          const runtime = new Miniflare(
            convertV4MiniflareOptions({
              name: "clockgrove-world",
              host: "127.0.0.1",
              port: options.port,
              rootPath: owner,
              modulesRoot: path.dirname(entry),
              modules: true,
              scriptPath: entry,
              compatibilityDate: COMPATIBILITY_DATE,
              compatibilityFlags: COMPATIBILITY_FLAGS,
              resourcePersistencePath: storage ?? path.join(save?.root ?? owner, "storage"),
              cf: false,
              ...(options.outbound && { outboundService: options.outbound }),
              ...runtimeLogs(
                options.onRuntimeLog &&
                  ((log: { message: string }) => options.onRuntimeLog?.(log.message)),
              ),
              durableObjects: {
                MCP_OPERATOR_DO: { className: "McpOperatorDO", useSQLite: true },
                WORLD_DO: { className: "WorldDO", useSQLite: true },
                SPACE_DO: { className: "SpaceDO", useSQLite: true },
                ACTOR_AGENT_DO: { className: "ActorAgentDO", useSQLite: true },
              },
              serviceBindings: {
                LOCAL_ORIGIN: () => new Response(origin),
                ...(record && {
                  LOCAL_RECORD: async (request: Request) => {
                    record((await request.json()) as Parameters<typeof record>[0]);
                    return new Response(null, { status: 204 });
                  },
                }),
                LOCAL_WALL_CLOCK: async (request: Request): Promise<Response> => {
                  const [spaces, actors] = await Promise.all([
                    runtime.listDurableObjectIds("SpaceDO"),
                    runtime.listDurableObjectIds("ActorAgentDO"),
                  ]);
                  wallOffsetMs = Number(await request.text());
                  return Response.json({ spaces, actors });
                },
                ...(media ? { MEDIA_FACTORY: media } : {}),
                ...(check && {
                  MEDIA_CHECK_SLOT: (request: Request) => check.fetch(request),
                  PLAYER_MEDIA_ASSET: (request: Request) =>
                    asset(decodeURIComponent(new URL(request.url).pathname.slice(1))),
                }),
                ...(files?.bucket && {
                  LOCAL_PLAYER_FILES: async (request: Request) => {
                    const key = new URL(request.url).pathname.slice(1);
                    const bucket = files.bucket!;
                    if (request.method === "DELETE") await bucket.delete(key);
                    else if (request.method === "PUT")
                      await bucket.put(key, new Uint8Array(await request.arrayBuffer()), {
                        sha256: request.headers.get("sha256")!,
                        httpMetadata: { contentType: request.headers.get("content-type")! },
                      });
                    else {
                      const item = await bucket.get(key);
                      return item
                        ? new Response(await item.arrayBuffer())
                        : new Response(null, { status: 404 });
                    }
                    return new Response(null, { status: 204 });
                  },
                }),
                ...(spend ? { LOCAL_SPEND: spend } : {}),
                ...(guests && {
                  LIVING_GUESTS: (request: Request) => {
                    if (
                      options.onGuestLookup &&
                      request.method === "GET" &&
                      new URL(request.url).pathname === "/v1/guests/guest"
                    )
                      options.onGuestLookup();
                    return guests!.fetch(request);
                  },
                }),
                PROVISIONING_ENTRY: {
                  name: "clockgrove-world",
                  entrypoint: "WorldProvisioningEntrypoint",
                },
              },
              workflows: {
                ...(showcase
                  ? {
                      INGESTION_WORKFLOW: {
                        name: "world-ingestion",
                        className: "IngestionWorkflow",
                      },
                    }
                  : {}),
                AUTHORING_WORKFLOW: { name: "authoring", className: "AuthoringWorkflow" },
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
                CONSOLIDATION_WORKFLOW: {
                  name: "world-consolidation",
                  className: "ConsolidationWorkflow",
                },
              },
              ratelimits: {
                ...(options.addressRequestsPerMinute !== undefined && {
                  ADDRESS_REQUEST_LIMIT: {
                    namespace_id: "2",
                    simple: { limit: options.addressRequestsPerMinute, period: 60 },
                  },
                }),
                REQUEST_LIMIT: {
                  namespace_id: "1",
                  simple: { limit: requestsPerMinute, period: 60 },
                },
              },
              hyperdrives: {
                HYPERDRIVE: connection(fixture.environment, port, "clockgrove_runtime"),
              },
              r2Buckets: {
                ARTIFACTS_BUCKET: "local-artifacts",
                ...(options.paintings && { ASSETS_BUCKET: "local-scenes" }),
              },
              // Governed research publishes each tool call here (./world-entry.ts). The world
              // consumes it unless its scenario holds external effects, so a call stays queued.
              queueProducers: {
                ...(showcase && { COGNITIVE_INDEXING_QUEUE: INDEXING_QUEUE }),
                ...((showcase || divided) && {
                  WORLD_REACTIONS_QUEUE: REACTIONS_QUEUE,
                  WORLD_REACTIONS_DLQ: `${REACTIONS_QUEUE}-dlq`,
                }),
                EXTERNAL_EFFECTS_QUEUE: EXTERNAL_EFFECTS_QUEUE,
                EXTERNAL_EFFECTS_DLQ: `${EXTERNAL_EFFECTS_QUEUE}-dlq`,
              },
              queueConsumers: {
                ...(!provided?.manualReactions &&
                  (divided || (showcase && consumeEffects)) && {
                    [REACTIONS_QUEUE]: {
                      maxBatchTimeout: 0,
                      // Match the native owner's reaction retry ceiling.
                      maxRetries: 30,
                      deadLetterQueue: `${REACTIONS_QUEUE}-dlq`,
                    },
                    [`${REACTIONS_QUEUE}-dlq`]: { maxBatchTimeout: 0 },
                  }),
                ...(consumeEffects && {
                  ...(showcase && { [INDEXING_QUEUE]: { maxBatchTimeout: 0 } }),
                  [EXTERNAL_EFFECTS_QUEUE]: {
                    maxBatchTimeout: 0,
                    maxRetries: EXTERNAL_EFFECTS_RETRIES,
                    deadLetterQueue: `${EXTERNAL_EFFECTS_QUEUE}-dlq`,
                  },
                }),
              },
              bindings: {
                ...bindings,
                LOCAL_TOWN_WORLD_ID: scope.worldId,
                ...(memberPlay && { LOCAL_MEMBER_PLAY: "1" }),
                ...(recorded && { LOCAL_REFEREE_SCRIPT: JSON.stringify(options.refereeScript) }),
                ...(options.outbound &&
                  options.testJudge && {
                    MODERATION_SHADOW_CONFIG: JSON.stringify({ modelAlias: "judge", model: "j/j" }),
                    VERCEL_AI_GATEWAY_API_KEY: randomBytes(32).toString("hex"),
                  }),
                ...(play && { PERSONAL_DETAILS: play.personalDetails ?? "on" }),
                ...(moderation && { MODERATION_SHADOW_CONFIG: JSON.stringify(shadow) }),
                ...(crisis && { CRISIS_REFERRAL_CONFIG: JSON.stringify(crisis) }),
                ...(play?.bringing && { BRING_MEDIA: JSON.stringify(play.bringing) }),
                ...telemetry,
                ...(!provided?.disableWakeTriage && {
                  WAKE_TRIAGE_CONFIG: JSON.stringify({ model: "scripted/wake-triage" }),
                }),
                ...(play?.modelGateway && { MODEL_GATEWAY: gateway }),
                ...(key && spend ? { [credential]: randomBytes(32).toString("hex") } : {}),
                MANAGEMENT_DATABASE_URL: managementUrl,
                MCP_SECRET_DATABASE_URL: mcpSecretConnection(fixture.environment, port),
                ...(issuers.length && { TRUSTED_ISSUERS: JSON.stringify(issuers) }),
                ...(testOwner ? { TRUSTED_ISSUER_KEYS: JSON.stringify(keys) } : {}),
                CLIENT_ORIGINS: JSON.stringify(options.clientOrigins ?? []),
                SAFETY_RULES: JSON.stringify(options.safetyRules ?? []),
                ...(mediaSettings && {
                  WORLD_MEDIA: JSON.stringify(mediaSettings),
                }),
                ...(options.mediaSearch && {
                  MEDIA_SEARCH: JSON.stringify({
                    url: options.mediaSearch.url,
                    tenantId: scope.tenantId,
                    worldId: scope.worldId,
                  }),
                  MEDIA_SEARCH_KEY: options.mediaSearch.key,
                }),
                ...(files && { PLAYER_MEDIA: JSON.stringify(files.settings) }),
                RESEARCH_DATABASE_URL: connection(fixture.environment, port, "clockgrove_admin"),
                // Per-run secrets: nothing they protect outlives the run. RUNTIME_SIGNING_SECRET
                // signs scene joins, connection tickets and guest citations.
                MCP_CREDENTIAL_KEY: save?.mcp ?? randomBytes(32).toString("base64url"),
                RUNTIME_SIGNING_SECRET: signing,
                USAGE_WEBHOOK_SECRET: usageSecret,
                ARTIFACT_KEYRING: keyring,
                PROVIDER_ENVIRONMENT: "local",
                LOCAL_LAUNCHER: launcher,
                ...(provided?.manualPlayHints && { LOCAL_MANUAL_PLAY_HINTS: "on" }),
                DURABLE_OBJECT_LOCATION_HINT: "wnam",
                ...(divided && !provided?.manualReactions && { LOCAL_PLACE_RECOVERY: "on" }),
                WORLD_REACTIONS_QUEUE_NAME: REACTIONS_QUEUE,
                COGNITIVE_INDEXING_QUEUE_NAME: INDEXING_QUEUE,
                EXTERNAL_EFFECTS_QUEUE_NAME: EXTERNAL_EFFECTS_QUEUE,
              },
            }),
          );
          const clients: HyperdrivePostgreSqlClient[] = [];
          try {
            if (options.paintings) {
              const assets = await runtime.getR2Bucket("ASSETS_BUCKET");
              for (const { key, bytes } of options.paintings.objects) await assets.put(key, bytes);
            }
            playerConnection = adminConnection(fixture.environment);
            provided?.onArtifactBucket?.(await runtime.getR2Bucket("ARTIFACTS_BUCKET"));
            const recover = async () => {
              await (await runtime.getWorker()).scheduled({ cron: "* * * * *" });
            };
            if (options.onGuestFixture) {
              const open = (url: string) => {
                const client = new HyperdrivePostgreSqlClient(url);
                clients.push(client);
                return client;
              };
              options.onGuestFixture({
                expectedCitation: (id) =>
                  "perceived:" +
                  createHmac("sha256", signing)
                    .update(`clockgrove/guest-citation/v1:${id}`)
                    .digest("hex"),
                scheduled: recover,
                async spaceStorage(route) {
                  const spaces = await runtime.getDurableObjectNamespace("SPACE_DO");
                  const response = await spaces
                    .get(spaces.idFromName(route))
                    .fetch("https://space/internal/storage-counts");
                  return response.json();
                },
                environment: fixture.environment,
                runtime: open(adminConnection(fixture.environment)),
                authority: open(worldUrl),
                keyring,
              });
            }
            origin = new URL((await runtime.ready) as URL).origin;
            const scene = new URL("/v1/projection", origin);
            scene.protocol = "ws:";
            const worldScope = {
              tenantId: scope.tenantId,
              worldId: scope.worldId,
              timelineId: scope.timelineId,
              spaceId: firstSpace,
            };
            if (scenario !== undefined && !save?.resume) {
              const stopping = new AbortController();
              void stop.then(
                () => stopping.abort(),
                () => undefined,
              );
              await runScenario(
                scenario,
                {
                  origin,
                  scope: worldScope,
                  credentials,
                  headers: { [LAUNCHER_HEADER]: launcher },
                },
                stopping.signal,
              );
              // Stopped before the scenario's state was reached: no ready line.
              if (stopping.signal.aborted) return;
            }
            await save?.publish();
            ready({
              ...(save && { saveDirectory: save.directory }),
              event: "clockgrove.world.ready",
              ...(spend && cap !== undefined ? { spendCapMicrousd: cap } : {}),
              version: 1,
              origin,
              mcpUrl: new URL("/mcp", origin).toString(),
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
              ...(credentials.author === undefined
                ? {}
                : {
                    author: {
                      principalId: "principal-product-author",
                      credential: credentials.author,
                    },
                  }),
              ...(credentials.guide === undefined
                ? {}
                : {
                    guide: {
                      principalId: "principal-product-guide",
                      credential: credentials.guide,
                    },
                  }),
              ...(credentials.investigator === undefined
                ? {}
                : {
                    investigator: {
                      principalId: "principal-product-investigator",
                      credential: credentials.investigator,
                    },
                  }),
              mcp: mcpFixtureEndpoints(),
            });
            // Keep draining earlier uploads even when this session takes no files.
            // Skip a tick if the previous pass is still using the Worker.
            let syncing: Promise<void> | undefined;
            const tick = () => {
              syncing ??= recover()
                .catch(() => undefined)
                .finally(() => {
                  syncing = undefined;
                });
            };
            // A short session may end before the first minute, including in play-only time.
            if (
              (divided || save?.resume) &&
              !provided?.manualReactions &&
              (save?.resume || provided?.mode === "resume")
            )
              tick();
            const catchUp = setInterval(tick, 60_000);
            let bound: NodeJS.Timeout | undefined;
            await Promise.race([
              stop,
              new Promise<void>((resolve) => {
                bound = setTimeout(resolve, options.sessionMs);
              }),
            ]);
            clearTimeout(bound);
            clearInterval(catchUp);
            await syncing;
          } finally {
            await Promise.all([runtime.dispose(), ...clients.map((client) => client.close())]);
          }
        };
        await fixture.withLoopbackTransport(serve, {
          connections: WORLD_CONNECTIONS,
          reuseSessions:
            options.reuseSessions ?? (!provided && !!process.env[sharedServerVariable]),
        });
      },
      { deadlineMs: options.sessionMs + 5 * 60_000 },
    );
  } finally {
    try {
      guests?.close();
    } finally {
      await save?.close();
    }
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
