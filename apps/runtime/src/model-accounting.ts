import { decodeOpaqueId } from "@clockgrove/contracts";
import type {
  DecisionCallRecord,
  ModelAccountingContext,
  ModelAccountingSink,
  ModelCallRecord,
  RouteAttempt,
} from "@clockgrove/model-gateway";
import {
  freshTraceId,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";

export type FeatureConnection = <T>(
  operation: (client: PostgreSqlClient) => Promise<T>,
) => Promise<T>;

interface FeatureScope {
  tenantId: string;
  worldId: string;
  timelineId: string;
  spaceId: string;
}

function attemptEvidence(
  a: RouteAttempt | DecisionCallRecord,
  diagnostics?: ModelAccountingContext,
) {
  return {
    routeId: "routeId" in a ? a.routeId : (diagnostics?.routeId ?? null),
    provider: "provider" in a ? a.provider : (diagnostics?.provider ?? null),
    model: a.model,
    responseModel: a.responseModel,
    outcome: a.outcome,
    httpStatus: "httpStatus" in a ? a.httpStatus : (diagnostics?.httpStatus ?? null),
    latencyMs: a.latencyMs,
    firstByteMs: "firstByteMs" in a ? a.firstByteMs : null,
    inputTokens: a.inputTokens,
    outputTokens: a.outputTokens,
    cachedInputTokens: "cachedInputTokens" in a ? (a.cachedInputTokens ?? null) : null,
    cacheWriteInputTokens: "cacheWriteInputTokens" in a ? (a.cacheWriteInputTokens ?? null) : null,
    reasoningTokens: "reasoningTokens" in a ? (a.reasoningTokens ?? null) : null,
    costMicrousd: a.costMicrousd,
  };
}

/** Append one content-free operator record when a background gateway invocation ends. */
export function featureAccounting(
  connect: FeatureConnection,
  scope: FeatureScope,
  feature: string,
): ModelAccountingSink {
  const authorization = {
    tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;

  async function record(
    call: ModelCallRecord | DecisionCallRecord,
    diagnostics?: ModelAccountingContext,
  ) {
    const { attribution } = call;
    if (attribution.tenantId !== scope.tenantId || attribution.worldId !== scope.worldId)
      throw new Error("model accounting scope mismatch");
    const evidence = {
      feature,
      alias: call.alias,
      reservedMicrousd: call.reservedMicrousd,
      costMicrousd: call.costMicrousd,
      requestSha256: call.requestSha256,
      ...("attempts" in call
        ? {
            decision: call.decision,
            attempts: call.attempts.map((attempt) => attemptEvidence(attempt)),
            outputSha256: call.outputSha256,
          }
        : {
            decision: call.outcome,
            attempts: [attemptEvidence(call, diagnostics)],
            outputSha256: null,
            label: call.label,
            confidence: call.confidence,
            providerCalled: call.providerCalled,
          }),
    };
    await connect((client) =>
      withClientTransaction(client, { authorization }, async () => {
        await client.query(
          `INSERT INTO clockgrove.feature_model_calls
             (tenant_id,world_id,timeline_id,space_id,session_id,run_id,actor_id,
              call_id,trace_id,command_id,evidence)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            attribution.sessionId ?? null,
            attribution.runId ?? null,
            attribution.actorId,
            call.callId,
            diagnostics?.traceId ?? freshTraceId(),
            diagnostics?.commandId ?? null,
            JSON.stringify(evidence),
          ],
        );
      }),
    );
  }
  return { record, recordDecision: record };
}
