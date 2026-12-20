import { randomUUID } from "node:crypto";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
  OPUS_5_5_PRICE,
} from "@clockgrove/model-gateway";
import type { CaveChooser } from "@clockgrove/simulator";
import type { localSpend } from "./spend.js";

export function caveDecisions(
  scope: { tenantId: string; worldId: string },
  spend: ReturnType<typeof localSpend>,
  capMicrousd: number,
  log?: (message: string) => void,
): (visitor: string) => CaveChooser {
  const alias = decisionAlias({
    alias: "cave.choice",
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
        log?.(JSON.stringify({ event: "cave-decision", callId, outcome, costMicrousd }));
      },
    },
  });
  return (visitor) => async (point) => {
    const result = await gateway.decide({
      alias: alias.alias,
      callId: randomUUID(),
      attribution: { tenantId: scope.tenantId, worldId: scope.worldId, actorId: point.actorId },
      state: point.pointId,
      question: {
        type: "choice",
        options: Object.fromEntries(
          point.options.map(({ key, description }) => [
            key,
            description.replaceAll(visitor, "the visitor"),
          ]),
        ),
      },
    });
    if (result.status === "completed") return result.value.label;
    // Cave keys are nonempty. Signal an invalid choice without forwarding provider text.
    return result.invalidChoice ? "" : null;
  };
}
