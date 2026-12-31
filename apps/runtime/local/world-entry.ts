import { withGuestCitations } from "../src/guest-citations.js";
import { isGuestRoute } from "../src/guest-shared.js";
// The Worker entry of the local world behind `pnpm dev:world` (issue 670): the production entry with
// the remote MCP installation operator composed, as the trusted local composition of
// docs/protocols/mcp/installations.md describes, and governed research over it (issue 674), so an actor's turn
// calls a bound tool through the external-effects queue and a protected write waits for approval. The operator keeps its credentials in the isolated
// `clockgrove_mcp_secrets` connection under a per-run key and reaches only the deterministic fixture
// server (./mcp-fixture.ts). Hosted activation stays refused: the operator composes only under
// PROVIDER_ENVIRONMENT=local.

import { env as workerEnv } from "cloudflare:workers";
import { isDeepStrictEqual } from "node:util";
import { AuthorizationRefusedError } from "@clockgrove/application";
import {
  ContractDecodeError,
  decodeOpaqueId,
  decodeRunWalk,
  type RunInspectRequest,
} from "@clockgrove/contracts";
import {
  createModelGateway,
  type DecisionAdapter,
  InMemoryModelBudget,
  installLocalSpend,
  type ModelAliasDefinition,
  PRODUCTION_ALIASES,
  privateRefereeAlias,
  ScriptedModelProvider,
} from "@clockgrove/model-gateway";
import { WebCryptoKeyring } from "@clockgrove/persistence";
import { installRuntimeClock, now, offsetClock, toPlatform } from "../src/clock.js";
import worker, {
  composeRuntime,
  expireKeptWorlds,
  guestCitations,
  guestGazette,
  guestIssuer,
  guestMcpCharge,
  injectRuntimeComposition,
  newsKeys,
  ActorAgentDO as ProductionActorAgentDO,
  IngestionWorkflow as ProductionIngestionWorkflow,
  McpOperatorDO as ProductionMcpOperatorDO,
  SpaceDO as ProductionSpaceDO,
  processWorldReactionDispatches,
  type RuntimeEnvironment,
  recoverPlayerMedia,
  runtimeBindingManifest,
  signalNews,
  sweepDeletedMedia,
  syncWithdrawals,
  verifyCaller,
} from "../src/cloudflare-entry.js";
import { clientOrigins, withCors } from "../src/cors.js";
import { type CostTotals, mergeCostTotals } from "../src/cost-totals.js";
import { handleGuestMcpRequest, PROGRAM_HEADER } from "../src/guest-mcp.js";
import { withHyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import {
  handleLocalClockAdvance,
  InvalidClockAdvanceError,
  LOCAL_CLOCK_ADVANCE_ROUTE,
  LOCAL_WALL_ADVANCE_ROUTE,
  type LocalClockAdvance,
} from "../src/local-clock.js";
import { enableLocalModelLog } from "../src/local-model-log.js";
import type { ModelCostResult } from "../src/model-costs.js";
import { admitRequest } from "../src/request-admission.js";
import { researchArtifactStore } from "../src/research.js";
import { RunNotFoundError } from "../src/runs.js";
import { decisionWords, installLocalReferee } from "../src/visitor-referee.js";
import { isWorldMcpRoute } from "../src/world-mcp-endpoint.js";
import { LAUNCHER_HEADER } from "./launcher.js";
import { mcpFixtureNetwork, mcpFixtureOAuthClient } from "./mcp-fixture.js";

export * from "../src/cloudflare-entry.js";

export class IngestionWorkflow extends ProductionIngestionWorkflow {
  // Match the native owner's 500 ms recheck because both index queues deliver without batching.
  protected override indexStepConfig() {
    const config = super.indexStepConfig();
    return { ...config, retries: { ...config.retries, delay: 500 } };
  }
}

type SpendBinding = { fetch(request: Request): Promise<Response> };

declare module "cloudflare:workers" {
  interface WorkerBindings {
    readonly LOCAL_SPEND?: SpendBinding;
    readonly LOCAL_REFEREE_SCRIPT?: string;
  }
}

enableLocalModelLog();

// Each isolate, including one woken by an alarm without an HTTP request, shares the host account.
if (workerEnv.LOCAL_SPEND) installLocalSpend(workerEnv.LOCAL_SPEND);

if (workerEnv.LOCAL_REFEREE_SCRIPT) {
  const rulings = new Map<string, unknown>(
    Object.entries(JSON.parse(workerEnv.LOCAL_REFEREE_SCRIPT)),
  );
  // A list answers successive requests for its text in order, then repeats its last entry.
  const asked = new Map<string, number>();
  const scripted = (action: string) => {
    const entry = rulings.get(action);
    if (!Array.isArray(entry)) return entry;
    const index = asked.get(action) ?? 0;
    asked.set(action, index + 1);
    return entry[Math.min(index, entry.length - 1)] as unknown;
  };
  // Use the normal gateway limits and the owner's existing reservation and settlement.
  const alias: ModelAliasDefinition = {
    ...PRODUCTION_ALIASES[0]!,
    alias: "local.referee",
    policyVersion: "local.referee@1",
    routes: [
      {
        id: "local",
        provider: "scripted",
        model: "scripted/referee",
        credential: null,
        priceUsdPerMTok: { input: 0, output: 0 },
      },
    ],
  };
  const refusals = {
    "referee-off": "The referee is off for this game.",
    "referee-budget": "The referee has no budget left for this action.",
    "referee-unavailable": "The referee could not decide this action.",
  } as const;
  /** The script's ruling on these words: a proposal, a refusal, or nothing. */
  const ruling = (
    action: string,
    words = false,
  ): { proposal: object } | { code: keyof typeof refusals; reason: string } | undefined => {
    const proposal = scripted(action);
    if (!proposal || typeof proposal !== "object") return undefined;
    if (!("refused" in proposal)) return { proposal };
    if (words && "afterDispatch" in proposal && proposal.afterDispatch === true) {
      return { proposal };
    }
    const code = proposal.refused as keyof typeof refusals;
    return Object.hasOwn(refusals, code) ? { code, reason: refusals[code] } : undefined;
  };
  // A ruling may wait for what a test does meanwhile (`during`).
  const wordsAlias = {
    ...privateRefereeAlias({ alias: "local.words", provider: "scripted" }),
    timeoutMs: 25_000,
  };
  installLocalReferee({
    alias,
    words: decisionWords(wordsAlias, ({ action, proposal }) => {
      const ruled = ruling(action, true);
      if (!ruled || "code" in ruled) return ruled;
      // A recorded act names its kind and operands; a strike or find is written as it is proposed.
      const { during, ...written } = ruled.proposal as {
        during?: string;
        kind?: unknown;
        act?: unknown;
        answers?: Readonly<Record<string, string>>;
      };
      const reply = (label: string | undefined) =>
        // A ruling the menu never offered is a label no option has.
        ({ type: "choice", label: label ?? "not-offered", confidence: null }) as const;
      return {
        scripted: true,
        async decide({ question, questions = {} }) {
          if (during) await fetch(during);
          if ("refused" in ruled.proposal) throw new Error("Scripted referee failure");
          const usage = {
            inputTokens: 0,
            outputTokens: 0,
            reportedCostUsd: 0,
            responseModel: null,
          };
          // What the act takes from the words is recorded beside it, by question; the gateway
          // passes the first question apart from the others.
          if (!proposal) {
            const { first, ...others } = written.answers ?? {};
            return {
              answer: reply(first),
              answers: Object.fromEntries(
                Object.keys(questions).map((name) => [name, reply(others[name])]),
              ),
              ...usage,
            };
          }
          const labels = question.type === "choice" ? Object.keys(question.options) : [];
          const label = labels.find((label) => {
            const offered = proposal(label);
            const listed = offered?.kind === "act" ? offered.act : offered;
            const wanted = (written.kind === "act" ? written.act : written) as object;
            // An operand recorded as `*`, such as a guest's own id, is whichever is listed first.
            return (
              listed !== undefined &&
              isDeepStrictEqual(
                listed,
                Object.fromEntries(
                  Object.entries(wanted).map(([field, value]) => [
                    field,
                    value === "*"
                      ? Object.entries(listed).find(([name]) => name === field)?.[1]
                      : value,
                  ]),
                ),
              )
            );
          });
          return { answer: reply(label), ...usage };
        },
      };
    }),
    gateway(action) {
      const ruled = ruling(action);
      if (!ruled || "code" in ruled) return ruled;
      const { proposal } = ruled;
      return createModelGateway({
        aliases: [alias],
        adapters: {
          scripted: new ScriptedModelProvider({
            local: [
              {
                kind: "reply",
                chunks: [JSON.stringify({ proposal })],
                inputTokens: 0,
                outputTokens: 0,
              },
            ],
          }),
        },
        budget: new InMemoryModelBudget(() => 0),
        accounting: "settle-with-turn",
      });
    },
  });
}

type LocalEnvironment = RuntimeEnvironment & {
  readonly LOCAL_PLACE_RECOVERY?: string;
  readonly LOCAL_TOWN_WORLD_ID: string;
  readonly LOCAL_LAUNCHER: string;
  readonly LOCAL_WALL_CLOCK: { fetch(request: Request): Promise<Response> };
  readonly LOCAL_ORIGIN: { fetch(url: string): Promise<Response> };
  readonly PRIVATE_LEDGER_ACCESS?: { fetch(request: Request): Promise<Response> };
  readonly LOCAL_SPEND?: SpendBinding;
  /** Keeps guest play for the author (`world dev --record`). */
  readonly LOCAL_RECORD?: { fetch(url: string, init: RequestInit): Promise<Response> };
  readonly LIVING_GUESTS?: { fetch(request: Request): Promise<Response> };
  readonly PRIVATE_GAMES?: { fetch(request: Request): Promise<Response> };
  /** A direct connection under the `clockgrove_mcp_secrets` role; never the runtime's Hyperdrive. */
  readonly MCP_SECRET_DATABASE_URL: string;
  /** The per-run AES-256 credential key, base64url. */
  readonly MCP_CREDENTIAL_KEY: string;
  /**
   * Governed research's isolated privileged connection (the admin login, as the engine's native
   * research fixture composes it); never the runtime's Hyperdrive.
   */
  readonly RESEARCH_DATABASE_URL: string;
};

/**
 * Decision: a test world needs a handful of installations; each retained installation holds one
 * secret-provider PostgreSQL session, well within the disposable cluster's 100 connections.
 */
const MAX_INSTALLATIONS = 8;

/**
 * The origin of the fixture's OAuth redirect when the world binds no RUNTIME_ORIGIN (issue 669: the
 * local world signs no one in). An https origin nothing local serves; no browser follows it.
 */
const LOCAL_CALLBACK_ORIGIN = "https://localhost";

let composed: Promise<void> | undefined;
function compose(env: LocalEnvironment): Promise<void> {
  composed ??= crypto.subtle
    .importKey("raw", Buffer.from(env.MCP_CREDENTIAL_KEY, "base64url"), "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ])
    .then((key) => {
      const supplied = composeRuntime(env);
      const games = env.PRIVATE_GAMES;
      const keyring = WebCryptoKeyring.fromJson(env.ARTIFACT_KEYRING ?? "");
      injectRuntimeComposition(() => ({
        ...supplied,
        worldMcpOwner: decodeOpaqueId("principal-runtime", "PrincipalId"),
        ...(games && {
          async privateRun(request: Request, { scope, entry }: RunInspectRequest) {
            const response = await games.fetch(
              new Request(request.url, {
                method: "POST",
                headers: {
                  authorization: request.headers.get("authorization") ?? "",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ version: 1, ...scope, ...entry }),
              }),
            );
            if (response.status === 403)
              throw new AuthorizationRefusedError("private game owner required");
            if (response.status === 404) throw new RunNotFoundError();
            if (response.status === 400)
              throw new ContractDecodeError("runId", "invalid private call");
            if (response.status !== 200) throw new Error("Private game inspection failed");
            return decodeRunWalk(await response.json());
          },
        }),
        mcpConfiguration: {
          secretDatabaseUrl: env.MCP_SECRET_DATABASE_URL,
          credentialKeyring: { activeVersion: "local-run", keys: new Map([["local-run", key]]) },
          network: mcpFixtureNetwork,
          oauthClient: mcpFixtureOAuthClient(env.RUNTIME_ORIGIN ?? LOCAL_CALLBACK_ORIGIN),
          maxInstallations: MAX_INSTALLATIONS,
        },
        // The policy and reserves are research's own defaults (docs/protocols/mcp/effect-ledger.md).
        researchConfiguration: {
          withClient: (operation) =>
            withHyperdrivePostgreSqlClient(env.RESEARCH_DATABASE_URL, operation),
          artifacts: (client) => researchArtifactStore(client, keyring),
          network: mcpFixtureNetwork,
        },
      }));
    });
  return composed;
}

// Same synthetic tariff and usage as the native decision preview journey.
const scriptedDecision: DecisionAdapter & { maxCostMicrousd: number } = {
  scripted: true,
  maxCostMicrousd: 12,
  async decide() {
    return {
      answer: { type: "choice", label: "full_turn", confidence: 0.82 },
      inputTokens: 11,
      outputTokens: 2,
      reportedCostUsd: this.maxCostMicrousd / 1_000_000,
      responseModel: "scripted/wake-triage",
    };
  },
};

// A local launcher runs one world in its own workerd instance.
let offsetMs = 0;
installRuntimeClock(offsetClock(() => offsetMs));

export class SpaceDO extends ProductionSpaceDO {
  // Only the local fixture has a direct namespace binding. No HTTP gateway route.
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/internal/storage-counts") {
      const storage = this.state.storage;
      return Response.json({
        keys: (await storage.list({ prefix: "" })).size,
        alarm: await storage.getAlarm(),
      });
    }
    return super.fetch(request);
  }

  async advanceWallClock(_spanMs: number) {
    const storage = this.state.storage;
    if ((await storage.getAlarm()) === null) return;
    const mark = await storage.get<{ at: number }>("clock-alarm-at");
    // Await a due delivery so the news sweep sees the facts it commits. The
    // normal alarm handler also replans the next wake from canonical state.
    if (!mark || mark.at <= now()) await this.alarm();
    else await storage.setAlarm(toPlatform(mark.at));
  }
}

export class ActorAgentDO extends ProductionActorAgentDO {
  async advanceWallClock(spanMs: number) {
    const storage = this.objectState.storage;
    const planned = await storage.list<{ id: string; at: number } | null>({
      prefix: "activation-alarm:",
    });
    for (const schedule of await this.listSchedules({ type: "scheduled" })) {
      await this.cancelSchedule(schedule.id);
      const moved = await this.schedule(
        new Date(Math.max(toPlatform(now()), schedule.time * 1000 - spanMs)),
        schedule.callback as keyof this,
        schedule.payload,
        { idempotent: true },
      );
      for (const [key, value] of planned)
        if (value?.id === schedule.id) await storage.put(key, { ...value, id: moved.id });
    }
  }

  protected override triageAdapter(): DecisionAdapter {
    return scriptedDecision;
  }
}

export class McpOperatorDO extends ProductionMcpOperatorDO {
  declare protected env: LocalEnvironment;
  override async manageWebhook(...args: Parameters<ProductionMcpOperatorDO["manageWebhook"]>) {
    await compose(this.env);
    return super.manageWebhook(...args);
  }
  override async execute(...args: Parameters<ProductionMcpOperatorDO["execute"]>) {
    await compose(this.env);
    return super.execute(...args);
  }
}

// Run inspection includes model attempts, prompt artifacts and their costs.
const ledgerReads = new Set([
  "/v1/runtime/journal",
  "/v1/runtime/causal-chain",
  "/v1/runtime/why/counterfactual",
  "/v1/runtime/runs/inspect",
  "/v1/runtime/runs/search",
  "/v1/runtime/context/inspect",
  "/v1/runtime/decision-cognition",
  "/v1/runtime/usage/query",
  "/v1/runtime/model-costs/query",
]);

interface AlarmOwners {
  idFromString(id: string): unknown;
  get(id: unknown): { advanceWallClock(spanMs: number): Promise<void> };
}

let advancing: Promise<unknown> = Promise.resolve();
function advanceWall(env: LocalEnvironment, spanMs: number) {
  const jump = async () => {
    if (!Number.isFinite(new Date(now() + spanMs).getTime())) throw new InvalidClockAdvanceError();
    const response = await env.LOCAL_WALL_CLOCK.fetch(
      new Request("https://local/advance", { method: "POST", body: String(offsetMs + spanMs) }),
    );
    if (!response.ok) throw new Error("local wall clock unavailable");
    const { spaces, actors } = (await response.json()) as { spaces: string[]; actors: string[] };
    offsetMs += spanMs;
    const wake = (binding: unknown, ids: string[]) => {
      const owners = binding as AlarmOwners;
      return ids.map((id) => owners.get(owners.idFromString(id)).advanceWallClock(spanMs));
    };
    await Promise.all([...wake(env.SPACE_DO, spaces), ...wake(env.ACTOR_AGENT_DO, actors)]);
    await signalNews(env);
    return now();
  };
  const result = advancing.then(jump, jump);
  advancing = result;
  return result;
}

let sweeping: Promise<unknown> = Promise.resolve();
/** One sweep at a time: worlds that advance together would each replay the other's partition too. */
function snapshotsDue(env: LocalEnvironment) {
  const sweep = () => worker.scheduled({ cron: runtimeBindingManifest.crons.snapshots }, env);
  sweeping = sweeping.then(sweep, sweep);
  return sweeping;
}

export default {
  ...worker,
  /** Nothing fires a cron here: `world.ts` runs this for crossings, media recovery, expiry and news. */
  async scheduled(_controller: unknown, env: LocalEnvironment) {
    await compose(env);
    const results = await Promise.allSettled([
      env.LOCAL_PLACE_RECOVERY && processWorldReactionDispatches(env),
      sweepDeletedMedia(env),
      recoverPlayerMedia(env),
      expireKeptWorlds(env),
      syncWithdrawals(env),
      signalNews(env),
    ]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  },
  fetch: withGuestCitations(async (request: Request, env: LocalEnvironment): Promise<Response> => {
    const { pathname, searchParams } = new URL(request.url);
    // Work inside an exchange already admitted here is not charged again, as on a hosted world.
    const { REQUEST_LIMIT: _limit, ...admitted } = env;
    if (request.headers.get(LAUNCHER_HEADER) === env.LOCAL_LAUNCHER) env = admitted;
    const spend = pathname === "/v1/runtime/spend" ? env.LOCAL_SPEND : undefined;
    const games = env.LIVING_GUESTS
      ? {
          fetch: (inner: Request) =>
            isGuestRoute(new URL(inner.url).pathname)
              ? env.LIVING_GUESTS!.fetch(inner)
              : (env.PRIVATE_GAMES?.fetch(inner) ??
                Promise.resolve(new Response(null, { status: 404 }))),
        }
      : env.PRIVATE_GAMES;
    const ledger = env.PRIVATE_LEDGER_ACCESS;
    if (
      ledger &&
      ((request.method === "GET" && spend) ||
        (request.method === "POST" && ledgerReads.has(pathname)))
    ) {
      const authorization = request.headers.get("authorization");
      if (authorization) {
        const access = await ledger.fetch(new Request(request.url, { headers: { authorization } }));
        if (access.status !== 204) {
          // Guests lack a runtime principal. Record the call-specific denial in their game too.
          if (games && access.status === 403 && pathname === "/v1/runtime/runs/inspect")
            await games.fetch(request);
          return withCors(request, clientOrigins(env.CLIENT_ORIGINS), async () => access);
        }
      }
    }
    if (spend)
      return withCors(request, clientOrigins(env.CLIENT_ORIGINS), () =>
        request.method === "GET"
          ? spend.fetch(
              new Request(
                // `?for=referee` reads the referee's own calls apart from the session total.
                `https://spend/status${searchParams.get("for") === "referee" ? "?for=referee" : ""}`,
                { headers: request.headers },
              ),
            )
          : Promise.resolve(new Response(null, { status: 405 })),
      );
    if (games && /^\/v1\/private-games(?:\/|$)/u.test(pathname)) {
      const response = await withCors(
        request,
        clientOrigins(env.CLIENT_ORIGINS),
        async () =>
          (await admitRequest(request, env, verifyCaller(env, guestIssuer(env)))) ??
          games.fetch(request),
      );
      if (response.headers.has("access-control-allow-headers"))
        response.headers.append("access-control-allow-headers", "clockgrove-call");
      if (response.headers.has("access-control-expose-headers"))
        response.headers.append("access-control-expose-headers", "clockgrove-call-sequence");
      return response;
    }
    await compose(env);
    if (pathname === LOCAL_WALL_ADVANCE_ROUTE && env.PROVIDER_ENVIRONMENT === "local")
      return withCors(request, clientOrigins(env.CLIENT_ORIGINS), () =>
        handleLocalClockAdvance(request, {
          authentication: composeRuntime(env).authentication,
          worldId: env.LOCAL_TOWN_WORLD_ID,
          advanceWall: (spanMs) => advanceWall(env, spanMs),
        }),
      );
    if (games && request.method === "POST" && pathname === "/v1/runtime/model-costs/query") {
      const privateRequest = request.clone();
      const engine = await worker.fetch(request, env);
      if (!engine.ok) return engine;
      // Only the town owns the local game ledger. A private world's costs are all in PostgreSQL.
      const query = (await privateRequest.clone().json()) as { worldId: string };
      if (query.worldId !== env.LOCAL_TOWN_WORLD_ID) return engine;
      const clients = await games.fetch(privateRequest);
      if (!clients.ok)
        return withCors(request, clientOrigins(env.CLIENT_ORIGINS), async () => clients);
      const result = (await engine.json()) as ModelCostResult;
      const totals = mergeCostTotals(result, (await clients.json()) as CostTotals);
      const headers = new Headers(engine.headers);
      headers.delete("content-length");
      return Response.json({ ...totals, clientReports: result.clientReports }, { headers });
    }
    if (isWorldMcpRoute(pathname)) {
      const origin = await (await env.LOCAL_ORIGIN.fetch("https://local/origin")).text();
      // A world with no private games still answers a guest's shared_* call with its refusal.
      if (
        pathname === "/mcp" &&
        request.method !== "OPTIONS" &&
        !request.headers.has("authorization")
      ) {
        // A preflight goes on to the worker, whose CORS answers it.
        const origins = clientOrigins(env.CLIENT_ORIGINS);
        let owner: Request | undefined;
        const played =
          env.LOCAL_RECORD && request.method === "POST" ? await request.clone().text() : undefined;
        const answer = await withCors(request, origins, async () => {
          const refused = await admitRequest(
            request,
            env,
            verifyCaller(env),
            undefined,
            request.headers.get(PROGRAM_HEADER),
          );
          if (refused) return refused;
          const runtimeEnv = { ...admitted, RUNTIME_ORIGIN: origin };
          const guest = await handleGuestMcpRequest(request, {
            ...(games && {
              games: (inner: Request) => games.fetch(inner),
              runtime: (inner: Request) => worker.fetch(inner, runtimeEnv),
              retrySecret: env.RUNTIME_SIGNING_SECRET,
              newsKeys: newsKeys(env),
              charge: guestMcpCharge({ ...env, RUNTIME_ORIGIN: origin }),
              gazette: guestGazette(runtimeEnv),
              citations: guestCitations(runtimeEnv),
            }),
            ownOrigin: origin,
            clientOrigins: origins,
          });
          if (guest instanceof Response) return guest;
          owner = guest;
          return new Response(null, { status: 204 });
        });
        if (owner === undefined) {
          if (played !== undefined && answer.ok)
            await env.LOCAL_RECORD!.fetch("https://local/record", {
              method: "POST",
              body: JSON.stringify({ request: played, answer: await answer.clone().text() }),
            });
          return answer;
        }
        return worker.fetch(owner, { ...admitted, RUNTIME_ORIGIN: origin });
      }
      return worker.fetch(request, { ...env, RUNTIME_ORIGIN: origin });
    }
    if (pathname === "/v1/runtime/model-calls/rerun") {
      const local = { ...env, rerunDecisionAdapter: scriptedDecision };
      return worker.fetch(request, local);
    }
    const response = await worker.fetch(request, env);
    // No cron takes the deployed snapshots here, so an advance that may leave thousands of events
    // takes those now due. Without one, each later read of the past replays the world from birth.
    // A browser's preflight of the route is answered with no body.
    if (
      request.method === "POST" &&
      pathname === LOCAL_CLOCK_ADVANCE_ROUTE &&
      response.ok &&
      ((await response.clone().json()) as LocalClockAdvance).complete
    )
      await snapshotsDue(env);
    return response;
  }),
};
