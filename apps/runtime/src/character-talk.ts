// A private game's character speaking through a model: the alias and message fitting the local and
// hosted worlds share, and the hosted world's talk port (issue 1925).
import {
  AiSdkRouteAdapter,
  aliasesThroughGateway,
  createModelGateway,
  inputTokenBound,
  type ModelAccountingSink,
  type ModelAliasDefinition,
  type ModelCallRecord,
  OPUS_5_5_PRICE,
  type RouteAdapter,
} from "@clockgrove/model-gateway";
import {
  type CharacterAnswer,
  type CharacterTalkRequest,
  characterTalkPrompt,
} from "@clockgrove/simulator";
import type { WorldModelGateway } from "./model-gateway-choice.js";
import type { TalkPort } from "./private-games.js";
import type { SpendAdmission } from "./usage-admission.js";

/** The talk alias on the Vercel AI Gateway, its key named by `credential`. */
export const characterTalkAlias = (credential: string): ModelAliasDefinition => ({
  alias: "private.character",
  policyVersion: "private.character@1",
  routes: [
    {
      id: "vercel-ai-gateway/claude-opus-5.5",
      provider: "vercel-ai-gateway",
      model: "anthropic/claude-opus-5.5",
      credential,
      priceUsdPerMTok: OPUS_5_5_PRICE,
    },
  ],
  // Decision: the gateway measures UTF-8 bytes, up to 3 per character, plus framing
  // (`inputTokenBound`). The pack's bounded persona, speech and knew and a 1,000-character
  // question (simulator `CHARACTER_*` bounds, world-pack-sdk's character bounds) measure under
  // 36,000 at most; memories fill what is left, newest kept (`characterTalkMessages`).
  maxInputTokens: 48_000,
  // Decision: a spoken answer of a few sentences; the game keeps at most 1,000 characters of it.
  maxOutputTokens: 400,
  timeouts: { firstByteMs: 15_000, idleMs: 10_000, totalMs: 30_000 },
});

const INPUT_LIMIT = characterTalkAlias("").maxInputTokens;

/**
 * The system text and message the gateway is sent for one talk: the character's newest memories
 * that fit the alias's input measure, oldest dropped first. Undefined when even none fit.
 */
export function characterTalkMessages(request: CharacterTalkRequest, limit = INPUT_LIMIT) {
  for (let skip = 0; skip <= request.memories.length; skip++) {
    const { system, prompt } = characterTalkPrompt({
      ...request,
      memories: request.memories.slice(skip),
    });
    const messages = [{ role: "user" as const, text: prompt }];
    if (inputTokenBound({ system, messages }) <= limit) return { system, messages };
  }
  return undefined;
}

/** A gateway failure code as the game's fallback reason: a spent budget, or any other failure. */
export const talkRefusal = (code: string): "budget" | "failed" =>
  code === "spend-cap-reached" || code === "budget_exceeded" ? "budget" : "failed";

/** What one call used, as `settle_space_usage` adds it; a quantity a route did not report is unknown. */
export function talkUsage(record: ModelCallRecord): TalkUsage {
  const sum = (pick: (attempt: ModelCallRecord["attempts"][number]) => number | null) =>
    record.attempts.reduce<number | null>((total, attempt) => {
      const value = pick(attempt);
      return total === null || value === null ? null : total + value;
    }, 0);
  return {
    // A skipped route or a missing key sends nothing.
    calls: record.attempts.filter(
      (attempt) =>
        attempt.outcome !== "skipped_breaker_open" && attempt.outcome !== "credential_missing",
    ).length,
    inputTokens: sum((attempt) => attempt.inputTokens),
    outputTokens: sum((attempt) => attempt.outputTokens),
  };
}

export interface TalkUsage {
  readonly calls: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

/** A call admission let through, or held, but never made. */
export const NO_CALL: TalkUsage = { calls: 0, inputTokens: 0, outputTokens: 0 };

export interface HostedTalkOptions {
  readonly scope: { readonly tenantId: string; readonly worldId: string };
  /** The world's chosen gateway and its key (`worldModelGateway`); without a key, models are off. */
  readonly gateway: Pick<WorldModelGateway, "name" | "key" | "credentials">;
  /** Usage admission for one call, as the world's system principal (source `private_character`). */
  readonly admit: (call: string) => Promise<SpendAdmission>;
  /** Releases an admitted call's hold and adds what it used to the world's tallies. */
  readonly settle: (call: string, usage: TalkUsage) => void;
  /** Where each call's record goes (the world's model-call accounting). */
  readonly accounting: ModelAccountingSink;
  /** Replaces the gateway's provider adapter (tests). */
  readonly adapter?: RouteAdapter;
}

/**
 * A hosted world's characters speak through the world's gateway, each call usage-admitted first. A
 * refused admission is `budget`; one that cannot be asked, or a failed call, is `failed`. Without
 * the gateway's key, models are off: no port, and the game answers the pack's line (`off`).
 */
export function hostedCharacterTalk(options: HostedTalkOptions): TalkPort | undefined {
  const { key, name, credentials } = options.gateway;
  if (key === undefined) return undefined;
  const alias = aliasesThroughGateway([characterTalkAlias("VERCEL_AI_GATEWAY_API_KEY")], name)[0];
  const route = alias?.routes[0];
  if (alias === undefined || route === undefined) return undefined;
  const gateway = createModelGateway({
    aliases: [alias],
    adapters: { [route.provider]: options.adapter ?? new AiSdkRouteAdapter(credentials) },
    // The world's spend limit is its usage budgets, asked before each call; the alias bounds a call.
    budget: { reserve: (scope, microusd) => ({ scope, microusd }), settle: () => undefined },
    accounting: options.accounting,
  });
  return async (request: CharacterTalkRequest): Promise<CharacterAnswer> => {
    const fitted = characterTalkMessages(request);
    if (!fitted) return { refused: "failed" };
    const callId = crypto.randomUUID();
    const admission = await options.admit(callId).catch(() => undefined);
    // A refusal may follow the database's hold (a hook's refusal, or one that never answered), so
    // the hold is released with no usage, as the personal-details door's is.
    if (admission === undefined || !admission.admitted) options.settle(callId, NO_CALL);
    if (admission === undefined) return { refused: "failed" };
    if (!admission.admitted) return { refused: "budget" };
    const result = await gateway
      .stream({
        alias: alias.alias,
        callId,
        // No guest id or token reaches the model.
        attribution: {
          tenantId: options.scope.tenantId,
          worldId: options.scope.worldId,
          actorId: null,
          audience: { kind: "world", id: options.scope.worldId },
        },
        ...fitted,
      })
      .catch(() => undefined);
    options.settle(
      callId,
      result ? talkUsage(result.record) : { calls: null, inputTokens: null, outputTokens: null },
    );
    if (result === undefined) return { refused: "failed" };
    if (result.status === "completed") return { text: result.value };
    return { refused: talkRefusal(result.code) };
  };
}
