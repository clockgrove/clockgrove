import type { RefereeAnswer, RuntimeAuthorizationContext } from "@clockgrove/application";
import type { WorldModeState } from "@clockgrove/contracts";
import {
  type DecisionCallRecord,
  httpFailureBilling,
  type ModelCallRecord,
} from "@clockgrove/model-gateway";
import {
  type HintClaim,
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  type RefereeVisitor,
  withClientStatement,
} from "@clockgrove/persistence";
import { NO_CALL, talkUsage } from "./cost-totals.js";
import { logModelCall } from "./local-model-log.js";
import { featureAccounting, featureEntry, recordModelCost } from "./model-accounting.js";
import { playChecks } from "./play-caller.js";
import { playWait } from "./play-metrics.js";
import { PostgreSqlStatementRefused } from "./statement-refused.js";
import { featureCallId, modelTrace } from "./traced-model-gateway.js";
import { admitSpaceSpend, type SpendAdmission, spaceAdmission } from "./usage-admission.js";

type RecordOfCall = ModelCallRecord | DecisionCallRecord;
export type FinishCall = (
  receipt:
    | {
        kind: "choice" | "answer";
        commandId: string;
        commandBytes: Uint8Array;
        answer: RefereeAnswer;
      }
    | {
        kind: "hint";
        screen: string;
        answer: Parameters<typeof import("@clockgrove/persistence").recordHint>[1];
      },
) => Promise<void>;
export interface Visit {
  receipt?: {
    commandId: string;
    commandBytes: Uint8Array;
    recorded(): void;
    settledMode?(mode: WorldModeState): void;
    claim?: {
      request: Record<string, unknown>;
      dispatch: object;
      replay(result: unknown): never;
    };
  };
  client: PostgreSqlClient;
  authorization: RuntimeAuthorizationContext;
  visitor: RefereeVisitor;
}
type Feature = "visitor-words" | "visitor-referee" | "hint-check";

/** Only the primary route is allowed. A timeout before the first byte can still be billable. */
function billed(record: RecordOfCall) {
  if ("providerCalled" in record) {
    const { providerCalled, inputTokens, outputTokens, costMicrousd, outcome } = record;
    return {
      usage: providerCalled ? { calls: 1, inputTokens, outputTokens } : NO_CALL,
      cost: providerCalled ? costMicrousd : 0,
      outcome,
    };
  }
  const attempt = record.attempts[0];
  const outcome = attempt?.outcome ?? record.decision;
  if (
    !attempt ||
    outcome === "credential_missing" ||
    outcome === "skipped_breaker_open" ||
    (outcome === "request_rejected" && attempt.httpStatus === null)
  )
    return { usage: NO_CALL, cost: 0, outcome };
  const free =
    attempt.httpStatus !== null && httpFailureBilling(attempt.httpStatus).kind === "none";
  return { usage: talkUsage(record), cost: free ? 0 : attempt.costMicrousd, outcome };
}

/** A call never made. `cause` is the exact admission answer, for the owner's record only. */
interface Withheld {
  ruling: string;
  cause?: string;
  claimed: boolean;
}

/** Only a spent allowance is `referee-budget`; a mode, an unknown budget or the hook pauses the words. */
const withheld = (cause: string, claimed: boolean): Withheld => ({
  ruling: cause === "usage_budget_exhausted" ? "referee-budget" : "referee-paused",
  cause,
  claimed,
});

/** Commit both holds (and any hint claim) before asking the hook. Never hold locks across the network. */
export async function runRefereeCall<T extends { record: RecordOfCall }>(
  { client, authorization, visitor: v, receipt }: Visit,
  feature: Feature,
  callId: string,
  call: { ceilingMicrousd: number; send(signal?: AbortSignal): Promise<T> },
  usageSecret?: string,
  signal?: AbortSignal,
  hint?: HintClaim,
): Promise<{ answer: T; finish?: FinishCall } | Withheld> {
  const ceiling = Math.max(1, Math.ceil(call.ceilingMicrousd));
  if (
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token" ||
    !Number.isSafeInteger(ceiling) ||
    joinsWorldCommandGroup(client)
  )
    return { ruling: "unavailable", claimed: false };
  const invocation = hint?.ticket ?? crypto.randomUUID();
  const { tenantId } = authorization;
  const { worldId, timelineId, spaceId } = v;
  const scope = { tenantId, worldId, timelineId, spaceId };
  const { principalId, privacyCeiling } = authorization;
  const { partitionId, worldMembershipId, personaId } = v;
  const context = {
    ...scope,
    principalId,
    privacyCeiling,
    partitionId,
    worldMembershipId,
    personaId,
  };
  const claim = receipt?.claim;
  const reservation = await withClientStatement(
    client,
    "SELECT * FROM clockgrove.claim_referee_usage($1,$2,$3,$4,$5,$6,$7)",
    [
      context,
      ceiling,
      invocation,
      hint?.screen ?? null,
      claim?.request ?? null,
      claim?.dispatch ?? null,
      claim ? receipt?.commandBytes : null,
    ],
  ).catch((error: unknown) => {
    // A server rejection rolls back the claim with the allowance. A lost reply
    // may have committed both. Keep command conflicts and access errors intact.
    if (claim && error instanceof PostgreSqlStatementRefused) {
      const code = "code" in error ? error.code : undefined;
      if (typeof code !== "string" || (!code.startsWith("CG") && code !== "42501"))
        return undefined;
    }
    throw error;
  });
  if (!reservation) return { ruling: "unavailable", claimed: false };
  const row = reservation.rows[0] as Record<string, unknown>;
  if (receipt && claim) {
    if (row.replay != null) claim.replay(row.replay);
    // A second call to fill operands belongs to the same pending command.
    delete receipt.claim;
  }
  if (row.decision === "skipped") return { ruling: String(row.cause), claimed: false };
  if (row.decision !== "admitted") return withheld(String(row.cause), false);

  const settle = (usage: typeof NO_CALL, cost: number | null) =>
    recordModelCost(feature, featureCallId(callId), "settlement", cost, usage, () =>
      withClientStatement(client, "SELECT clockgrove.settle_referee_usage($1,$2)", [
        context,
        { ...usage, cost, invocation },
      ]),
    );
  const grant = spaceAdmission(scope, "private_referee", row);
  const admission = await admitSpaceSpend(grant, globalThis.fetch, usageSecret).catch(
    (): SpendAdmission => ({ admitted: false, cause: "usage_admission_unavailable" }),
  );
  if (!admission.admitted || signal?.aborted) {
    await settle(NO_CALL, 0);
    return signal?.aborted || admission.admitted
      ? { ruling: "failed", claimed: true }
      : withheld(admission.cause, true);
  }
  let answer: T;
  try {
    answer = await playWait("modelMs", () => call.send(signal));
  } catch {
    // No answer or usage receipt. Release the word reservation on a failed read.
    if (feature === "visitor-words") await settle(NO_CALL, 0);
    else await settle({ calls: 1, inputTokens: null, outputTokens: null }, ceiling);
    return { ruling: "failed", claimed: true };
  }
  const { record } = answer;
  const { usage, cost, outcome } = billed(record);
  // A null cost leaves the whole ceiling spent but stays unknown in operator totals.
  const id = featureCallId(record.callId);
  logModelCall(feature, id, outcome, cost);
  const amounts = { callId: id, costMicrousd: cost, reservedMicrousd: ceiling };
  if (receipt || hint) {
    const { sessionId, runId, actorId } = record.attribution;
    const entry = featureEntry(scope, feature, { ...record, ...amounts }, modelTrace());
    // The caller interprets the labels before saving the complete receipt.
    const finish: FinishCall = async (target) => {
      const values = [
        context,
        { ...usage, cost, invocation },
        { ...entry, sessionId, runId, actorId },
        target.kind === "hint"
          ? target
          : { kind: target.kind, commandId: target.commandId, answer: target.answer },
        target.kind === "hint" ? null : target.commandBytes,
      ];
      const write = () =>
        withClientStatement(
          client,
          "SELECT clockgrove.finish_referee_call($1,$2,$3,$4,$5), mode, reason FROM clockgrove.world_mode($6,$7,$8,$9)",
          [...values, tenantId, worldId, timelineId, spaceId],
        );
      const checks = claim && receipt?.settledMode && playChecks();
      if (checks && target.kind === "answer" && target.answer.ok) {
        await checks.settlement?.finish();
        const committed = () => {
          delete checks.settlement;
        };
        checks.settlement = {
          commandId: target.commandId,
          values,
          committed,
          async finish() {
            const { rows } = await write().catch(write);
            committed();
            const { mode, reason } = rows[0] as WorldModeState;
            receipt.settledMode?.({ mode, reason });
            return { mode, reason };
          },
        };
        return;
      }
      // Reuse the same feature invocation after an uncertain commit. A second
      // failure must propagate so no caller saves an answer outside this write.
      const { rows } = await write().catch(write);
      if (receipt?.settledMode) {
        const { mode, reason } = rows[0] as WorldModeState;
        receipt.settledMode({ mode, reason });
      }
      if (
        target.kind === "hint" &&
        (rows[0] as { finish_referee_call: boolean })?.finish_referee_call !== true
      )
        throw Object.assign(new Error("hint refused"), { code: "42501" });
    };
    return { answer, finish };
  }
  // A standalone consultation has no command or hint receipt.
  await settle(usage, cost);
  const sink = featureAccounting(
    (operation) => recordModelCost(feature, id, "accounting", cost, usage, () => operation(client)),
    scope,
    feature,
  );
  if ("attempts" in record) await sink.record({ ...record, ...amounts }, modelTrace());
  else await sink.recordDecision?.({ ...record, ...amounts }, modelTrace());
  return { answer };
}
