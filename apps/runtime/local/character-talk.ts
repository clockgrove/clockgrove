import { randomUUID } from "node:crypto";
import {
  AiSdkRouteAdapter,
  createModelGateway,
  InMemoryModelBudget,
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
  // Decision: a talk request holds at most the pack's bounded persona, speech and knew, 32
  // memories and a 1,000-character question (simulator `CHARACTER_*` bounds), well inside 32k.
  maxInputTokens: 32_000,
  // Decision: a spoken answer of a few sentences; the game keeps at most 1,000 characters of it.
  maxOutputTokens: 400,
  timeouts: { firstByteMs: 15_000, idleMs: 10_000, totalMs: 30_000 },
};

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
    const { system, prompt } = characterTalkPrompt(request);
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
      system,
      messages: [{ role: "user", text: prompt }],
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
