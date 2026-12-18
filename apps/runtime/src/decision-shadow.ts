import type { ShadowDecider } from "@clockgrove/application";
import type { ModelAttribution, ModelGateway } from "@clockgrove/model-gateway";
import { featureCallId, modelTrace } from "./traced-model-gateway.js";

/**
 * Adapts the ModelGateway `decide` port to the application's shadow decider. Every call is
 * recorded by the gateway (model, latency, cost, label, confidence); this adapter forwards those
 * numbers into the journaled shadow record, with the reservation an unknown cost is charged at. A
 * gateway refusal is a `failed` outcome, never a throw, so the physical decision never depends on
 * the model; a budget refusal keeps its `budget_exceeded` code and is recorded as over budget.
 */
export function gatewayShadowDecider(
  gateway: Pick<ModelGateway, "decide">,
  attribution: Extract<ModelAttribution, { readonly actorId: string }>,
  trace = modelTrace,
): ShadowDecider {
  return {
    async pick(request) {
      const outcome = await gateway.decide({
        alias: request.alias,
        callId: featureCallId(request.callId),
        attribution: { ...attribution, ...trace() },
        state: request.state,
        question: {
          type: "choice",
          options: request.options,
          instructions: request.instructions,
        },
        ...(request.questions === undefined
          ? {}
          : {
              questions: Object.fromEntries(
                Object.entries(request.questions).map(([name, instructions]) => [
                  name,
                  { type: "boolean" as const, instructions },
                ]),
              ),
            }),
        ...(request.maxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: request.maxOutputTokens }),
        ...(request.maxInputBytes === undefined ? {} : { maxInputBytes: request.maxInputBytes }),
      });
      const { record } = outcome;
      const accounting = {
        model: record.model,
        latencyMs: record.latencyMs,
        costMicrousd: record.costMicrousd,
        reservedMicrousd: record.reservedMicrousd,
        usage: {
          calls: record.providerCalled ? (1 as const) : (0 as const),
          inputTokens: record.inputTokens,
          outputTokens: record.outputTokens,
        },
      };
      if (outcome.status === "failed")
        return { status: "failed", code: outcome.code, ...accounting };
      return {
        status: "completed",
        label: outcome.value.label,
        confidence: outcome.value.confidence,
        ...(outcome.answers === undefined
          ? {}
          : {
              answers: Object.fromEntries(
                Object.entries(outcome.answers).map(([name, answer]) => [
                  name,
                  answer.label === "true",
                ]),
              ),
            }),
        ...accounting,
      };
    },
  };
}
