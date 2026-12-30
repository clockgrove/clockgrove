import { createHash } from "node:crypto";
import { MAX_ID_OCTETS } from "@clockgrove/contracts";
import type { DecisionRequest, ModelAttribution, ModelGateway } from "@clockgrove/model-gateway";
import type { Judge } from "../ports.js";

// The gateway takes call ids up to 1024 bytes; a longer one is replaced by its hash, as the
// runtime's `featureCallId` does.
function callId(id: string): string {
  const bytes = new TextEncoder().encode(id);
  return bytes.byteLength <= MAX_ID_OCTETS
    ? id
    : `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * The engine's shadow decider over the ModelGateway `decide` port, mirroring the runtime's
 * `gatewayShadowDecider` without its evidence recorder and tracing. A gateway refusal is a
 * `failed` outcome, never a throw.
 */
export function gatewayJudge(
  gateway: Pick<ModelGateway, "decide">,
  attribution: Extract<ModelAttribution, { readonly actorId: string }>,
  options: {
    /**
     * The most the gateway's route for the judge's alias reserves for one call; with none the judge
     * states no maximum, and a factory with a budget never calls it.
     */
    readonly maxCostMicrousd?: number;
    /** A one-shot caller distinguishes the bill from the reservation it must keep. */
    readonly actualOnly?: boolean;
  } = {},
): Judge {
  const { maxCostMicrousd } = options;
  return {
    ...(maxCostMicrousd === undefined ? {} : { maxCostMicrousd: () => maxCostMicrousd }),
    async pick(request) {
      const decision: DecisionRequest = {
        alias: request.alias,
        ...(request.promptVersion === undefined ? {} : { promptVersion: request.promptVersion }),
        callId: callId(request.callId),
        attribution,
        state: request.state,
        question: { type: "choice", options: request.options, instructions: request.instructions },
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
      };
      const outcome = await gateway.decide(decision);
      const { record } = outcome;
      const accounting = {
        model: record.model,
        latencyMs: record.latencyMs,
        // A call the provider took but whose cost is unknown (a timeout) is charged its whole
        // reservation by the gateway, so the factory's budget counts that too.
        costMicrousd:
          record.costMicrousd ??
          (options.actualOnly
            ? record.providerCalled
              ? null
              : 0
            : record.providerCalled
              ? (record.reservedMicrousd ?? null)
              : null),
        reservedMicrousd: record.reservedMicrousd,
        usage: {
          calls: record.providerCalled ? (1 as const) : (0 as const),
          inputTokens: record.inputTokens,
          outputTokens: record.outputTokens,
        },
      };
      if (outcome.status === "failed")
        return {
          status: "failed",
          code: outcome.code,
          ...(outcome.invalidChoice ? { invalidChoice: true } : {}),
          ...accounting,
        };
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
