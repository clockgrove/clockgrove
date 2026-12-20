import { randomUUID } from "node:crypto";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
  OPUS_5_5_PRICE,
  visitorRefereeDecision,
} from "@clockgrove/model-gateway";
import type { RefereeMenu, RefereeRuling } from "@clockgrove/simulator";
import type { localSpend } from "./spend.js";

export function refereeDecisions(
  scope: { tenantId: string; worldId: string },
  spend: ReturnType<typeof localSpend>,
  capMicrousd: number,
  log?: (message: string) => void,
): (menu: RefereeMenu) => Promise<RefereeRuling> {
  const alias = decisionAlias({
    alias: "private.referee",
    model: "anthropic/claude-opus-5.5",
    priceUsdPerMTok: OPUS_5_5_PRICE,
  });
  const gateway = createModelGateway({
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionSpend: { fetch: spend },
    // Only the reserving host replaces this placeholder with the session credential.
    decisionAdapters: { "vercel-ai-gateway": new AiSdkDecisionAdapter(() => randomUUID()) },
    budget: new InMemoryModelBudget(() => capMicrousd),
    accounting: {
      record() {
        throw new Error("Unexpected non-decision call");
      },
      recordDecision({ callId, outcome, costMicrousd }) {
        log?.(JSON.stringify({ event: "referee-decision", callId, outcome, costMicrousd }));
      },
    },
  });
  return async (menu) => {
    const decision = visitorRefereeDecision(menu);
    const result = await gateway.decide({
      alias: alias.alias,
      callId: randomUUID(),
      // No guest id or token reaches the model.
      attribution: {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        actorId: null,
        audience: { kind: "world", id: scope.worldId },
      },
      state: decision.state,
      question: decision.question,
    });
    if (result.status === "completed")
      return decision.proposal(result.value.label) ?? { refused: "referee-unavailable" };
    return result.code === "spend-cap-reached" || result.code === "budget_exceeded"
      ? { refused: "referee-budget" }
      : { refused: "referee-unavailable" };
  };
}
