import { randomUUID } from "node:crypto";
import {
  AiSdkRouteAdapter,
  createModelGateway,
  InMemoryModelBudget,
  inputTokenBound,
  type ModelAliasDefinition,
  OPUS_5_5_PRICE,
} from "@clockgrove/model-gateway";
import {
  type CharacterAnswer,
  type CharacterTalkRequest,
  characterTalkPrompt,
} from "@clockgrove/simulator";
import type { localSpend } from "./spend.js";

const ALIAS: ModelAliasDefinition = {
  alias: "private.character",
  policyVersion: "private.character@1",
  routes: [
    {
      id: "vercel-ai-gateway/claude-opus-5.5",
      provider: "vercel-ai-gateway",
      model: "anthropic/claude-opus-5.5",
      // Only the reserving host replaces the placeholder credential with the session's key.
      credential: "LOCAL_SPEND_SESSION",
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
};

/**
 * The system text and message the gateway is sent for one talk: the character's newest memories
 * that fit the alias's input measure, oldest dropped first. Undefined when even none fit.
 */
export function characterTalkMessages(request: CharacterTalkRequest, limit = ALIAS.maxInputTokens) {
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

/**
 * A private game's characters speak through the local world's gateway, within its spending cap.
 * A spent cap is `budget`; any other failure is `failed`, and the game answers the pack's line.
 */
export function characterTalk(
  scope: { tenantId: string; worldId: string },
  spend: ReturnType<typeof localSpend>,
  capMicrousd: number,
  log?: (message: string) => void,
): (request: CharacterTalkRequest) => Promise<CharacterAnswer> {
  const gateway = createModelGateway({
    aliases: [ALIAS],
    adapters: { "vercel-ai-gateway": new AiSdkRouteAdapter(() => randomUUID()) },
    decisionSpend: { fetch: spend },
    budget: new InMemoryModelBudget(() => capMicrousd),
    accounting: {
      record({ callId, decision, costMicrousd }) {
        log?.(JSON.stringify({ event: "character-talk", callId, decision, costMicrousd }));
      },
    },
  });
  return async (request) => {
    const fitted = characterTalkMessages(request);
    if (!fitted) return { refused: "failed" };
    const result = await gateway.stream({
      alias: ALIAS.alias,
      callId: randomUUID(),
      // No guest id or token reaches the model.
      attribution: {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        actorId: null,
        audience: { kind: "world", id: scope.worldId },
      },
      ...fitted,
    });
    if (result.status === "completed") return { text: result.value };
    return {
      refused:
        result.code === "spend-cap-reached" || result.code === "budget_exceeded"
          ? "budget"
          : "failed",
    };
  };
}
