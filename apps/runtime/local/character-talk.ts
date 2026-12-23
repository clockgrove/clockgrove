import { randomUUID } from "node:crypto";
import {
  AiSdkRouteAdapter,
  createModelGateway,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import type { CharacterAnswer, CharacterTalkRequest } from "@clockgrove/simulator";
import { characterTalkAlias, characterTalkMessages, talkRefusal } from "../src/character-talk.js";
import type { localSpend } from "./spend.js";

// Only the reserving host replaces the placeholder credential with the session's key.
const ALIAS = characterTalkAlias("LOCAL_SPEND_SESSION");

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
    return { refused: talkRefusal(result.code) };
  };
}
