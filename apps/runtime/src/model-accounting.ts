import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type {
  DecisionCallRecord,
  ModelAccountingContext,
  ModelAccountingSink,
  ModelCallRecord,
  RouteAttempt,
} from "@clockgrove/model-gateway";
import {
  authorizedRead,
  freshTraceId,
  type PostgreSqlClient,
  withClientTransaction,
} from "@clockgrove/persistence";

import { type TalkUsage, talkUsage } from "./cost-totals.js";
import { logModelCall } from "./local-model-log.js";

/** Retry only the idempotent database operation. A lost acknowledgement must never repeat a call. */
export async function recordModelCost(
  feature: string,
  callId: string,
  kind: "accounting" | "settlement",
  costMicrousd: number | null,
  usage: TalkUsage,
  write: () => Promise<unknown>,
) {
  try {
    await Promise.resolve()
      .then(write)
      .catch(() => write());
  } catch {
    console.error(
      JSON.stringify({ event: `${feature}-${kind}-failed`, callId, costMicrousd, usage }),
    );
  }
}

export type FeatureConnection = (
  operation: (client: PostgreSqlClient) => Promise<void>,
) => Promise<void>;

/** Neither a live referral deadline nor a provider-block case can depend on the insert. */
export function shadowAccountingConnection(
  connect: FeatureConnection,
  retainWrite: (work: Promise<void>) => void,
): FeatureConnection {
  return async (operation) => {
    const write = async () => connect(operation);
    // One database-only retry covers a lost connection, reusing the invocation ID even after commit.
    retainWrite(write().catch(write));
  };
}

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

/** Build the same owner evidence for standalone and receipt-bound calls. */
export function featureEntry(
  scope: FeatureScope,
  feature: string,
  call: ModelCallRecord | DecisionCallRecord,
  diagnostics?: ModelAccountingContext,
): FeatureCallEntry {
  const { attribution } = call;
  if (attribution.tenantId !== scope.tenantId || attribution.worldId !== scope.worldId)
    throw new Error("model accounting scope mismatch");
  if ((feature === "utility" || feature === "personal-details") && "outcome" in call)
    logModelCall(feature, call.callId, call.outcome, call.costMicrousd);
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
          label: feature === "speech-crisis-referral" ? null : call.label,
          confidence: feature === "speech-crisis-referral" ? null : call.confidence,
          providerCalled: call.providerCalled,
        }),
  };
  return {
    invocationId: crypto.randomUUID(),
    callId: call.callId,
    traceId: diagnostics?.traceId ?? freshTraceId(),
    commandId: diagnostics?.commandId ?? null,
    evidence: JSON.stringify(evidence),
  };
}

/** Append one content-free operator record when a background gateway invocation ends. */
export function featureAccounting(
  connect: FeatureConnection,
  scope: FeatureScope,
  feature: string,
  defer?: (write: () => Promise<void>, entry: FeatureCallEntry) => void,
): ModelAccountingSink {
  async function record(
    call: ModelCallRecord | DecisionCallRecord,
    diagnostics?: ModelAccountingContext,
  ) {
    const { attribution } = call;
    const entry = featureEntry(scope, feature, call, diagnostics);
    const append = () => appendFeatureCall(connect, scope, entry, attribution);
    if (feature === "personal-details" || feature === "utility") {
      const usage =
        "attempts" in call
          ? talkUsage(call)
          : {
              calls: call.providerCalled ? 1 : 0,
              inputTokens: call.inputTokens,
              outputTokens: call.outputTokens,
            };
      const write = () =>
        recordModelCost(feature, call.callId, "accounting", call.costMicrousd, usage, append);
      return defer ? defer(write, entry) : write();
    }
    if (defer && feature === "speech-crisis-referral") return defer(append, entry);
    try {
      await append();
    } catch (error) {
      if (
        feature === "graph-extraction" &&
        "attempts" in call &&
        call.attempts.at(-1)?.outcome === "refused"
      )
        throw new PendingGraphRefusalAccounting(entry);
      throw error;
    }
  }
  return { record, recordDecision: record };
}

/** Only content-free evidence travels between Workflow steps. The request supplies the scope. */
export type FeatureCallEntry = {
  invocationId: string;
  callId: string;
  traceId: string;
  commandId: string | null;
  evidence: string;
};

/** Settle under the speaker's identity, then append evidence as the world's operator.
 * The materialized dependencies order both transaction-local identities before their use. */
export function settleHeardCall(
  client: PostgreSqlClient,
  speaker: RuntimeAuthorizationContext,
  scope: FeatureScope,
  call: string,
  usage: TalkUsage,
  entry: FeatureCallEntry,
) {
  return authorizedRead(
    client,
    speaker,
    `SELECT clockgrove.settle_space_usage(caller.tenant,$1,$2,$3,'personal_details',$4,$5,$6,$7)`,
    [
      scope.worldId,
      scope.timelineId,
      scope.spaceId,
      call,
      usage.calls,
      usage.inputTokens,
      usage.outputTokens,
      entry.traceId,
      entry.commandId,
      entry.evidence,
      entry.invocationId,
    ],
    (read) => `, settled AS MATERIALIZED (${read}), writer AS MATERIALIZED (
      SELECT set_config('app.principal_id','system:world:' || $1,true),
        set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["operator_evidence"]}',true),
        set_config('app.caller_kind','',true), set_config('app.authentication_method','',true)
      FROM settled
    )
    INSERT INTO clockgrove.feature_model_calls
      (tenant_id,world_id,timeline_id,space_id,call_id,trace_id,command_id,evidence,invocation_id)
      SELECT caller.tenant,$1,$2,$3,$4,$8,$9,$10::jsonb,$11::uuid FROM writer CROSS JOIN caller
    ON CONFLICT (invocation_id) DO NOTHING`,
  );
}

/** A graph refusal must reach the recording step even when accounting failed first. */
export class PendingGraphRefusalAccounting extends Error {
  constructor(readonly entry: FeatureCallEntry) {
    super("graph refusal accounting pending");
  }
}

/** Reuse the invocation ID across an uncertain commit and any recording retries. */
export async function appendFeatureCall(
  connect: FeatureConnection,
  scope: FeatureScope,
  entry: FeatureCallEntry,
  attribution?: ModelCallRecord["attribution"],
): Promise<void> {
  const authorization = {
    tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
  } as const;

  await connect((client) =>
    withClientTransaction(client, { authorization }, async () => {
      await client.query(
        `INSERT INTO clockgrove.feature_model_calls
           (tenant_id,world_id,timeline_id,space_id,session_id,run_id,actor_id,
            call_id,trace_id,command_id,evidence,invocation_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)
         ON CONFLICT (invocation_id) DO NOTHING`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
          attribution?.sessionId ?? null,
          attribution?.runId ?? null,
          attribution?.actorId ?? null,
          entry.callId,
          entry.traceId,
          entry.commandId,
          entry.evidence,
          entry.invocationId,
        ],
      );
    }),
  );
}
