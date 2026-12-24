import { randomUUID } from "node:crypto";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
  PPLX_DECIDER_MODEL,
  PPLX_DECIDER_PRICE_CEILING,
} from "@clockgrove/model-gateway";
import type { CaveChooser } from "@clockgrove/simulator";
import type { localSpend } from "./spend.js";

export function caveDecisions(
  scope: { tenantId: string; worldId: string },
  spend: ReturnType<typeof localSpend>,
  capMicrousd: number,
  log?: (message: string) => void,
): CaveChooser {
  const alias = decisionAlias({
    alias: "cave.choice",
    model: PPLX_DECIDER_MODEL,
    priceUsdPerMTok: PPLX_DECIDER_PRICE_CEILING,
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
  // The character is told the acting visitor's name and only what it perceived itself.
  return async (point, { visitor, perceived }) => {
    const result = await gateway.decide({
      alias: alias.alias,
      callId: randomUUID(),
      attribution: { tenantId: scope.tenantId, worldId: scope.worldId, actorId: point.actorId },
      state: [
        point.pointId,
        `The visitor who acted: ${visitor}.`,
        ...(perceived.length ? ["What you perceived:", ...perceived] : []),
      ].join("\n"),
      question: {
        type: "choice",
        options: Object.fromEntries(
          point.options.map(({ key, description }) => [key, description]),
        ),
      },
    });
    if (result.status === "completed") return result.value.label;
    // Cave keys are nonempty. Signal an invalid choice without forwarding provider text.
    return result.invalidChoice ? "" : null;
  };
}
