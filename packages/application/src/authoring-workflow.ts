import type {
  AuthorityDecisionId,
  CommandId,
  PromotionReferenceQuestion,
  RunId,
  TimelineId,
} from "@clockgrove/contracts";

export const AUTHORING_WORKFLOW_STATES = Object.freeze([
  "requested",
  "compiling",
  "clarification_wait",
  "validating",
  "preview_creating",
  "preview_applying",
  "preview_ready",
  "review_wait",
  "rebasing",
  "promotion_wait",
  "promoting",
  "completed",
  "rejected",
  "cancelled",
  "failed",
  "expired",
  "conflicted",
] as const);
export type AuthoringWorkflowState = (typeof AUTHORING_WORKFLOW_STATES)[number];
export type AuthoringWorkflowWait = "clarification_wait" | "review_wait" | "promotion_wait";
/** Seven days per the owner decision in issue #535, expressed in wall-clock milliseconds. */
export const AUTHORING_WORKFLOW_WAIT_MS = 7n * 24n * 60n * 60n * 1000n;

export interface AuthoringWorkflowConflict {
  readonly operationId: string;
  readonly classification: PromotionReferenceQuestion["kind"];
  readonly evidenceHash: string;
}

/** References to committed evidence, not a replacement for its original records. */
export interface AuthoringWorkflowEvidence {
  readonly changesetHash?: string;
  readonly branchTimelineId?: TimelineId;
  readonly manifestHash?: string;
  readonly comparisonHash?: string;
  readonly rebasedChangesetHash?: string;
  readonly conflicts?: readonly AuthoringWorkflowConflict[];
  readonly previewReceipts?: readonly CommandId[];
  readonly promotionReceipts?: readonly CommandId[];
  readonly answersDecisionId?: AuthorityDecisionId;
  readonly reviewDecisionId?: AuthorityDecisionId;
  readonly confirmationDecisionId?: AuthorityDecisionId;
  readonly reasonCode?: string;
}

export interface AuthoringWorkflowSnapshot {
  readonly applicationRunId: RunId;
  readonly state: AuthoringWorkflowState;
  readonly revision: bigint;
  readonly enteredAt: bigint;
  readonly waitExpiresAt?: bigint;
  readonly evidence: AuthoringWorkflowEvidence;
}

/** Human-event decisions must already be authorized and co-committed by the transaction owner.
 * This internal semantic API neither authenticates events nor establishes durable outcomes. */
export type AuthoringPromotionOutcome =
  | Readonly<{ status: "untouched" }>
  | Readonly<{ status: "committed"; receipts: readonly CommandId[] }>;

export type AuthoringWorkflowEvent =
  | Readonly<{ type: "start"; source: "hand-authored" | "compiler" }>
  | Readonly<{ type: "compiled"; changesetHash: string; needsAnswers: boolean }>
  | Readonly<{ type: "answers"; changesetHash: string; decisionId: AuthorityDecisionId }>
  | Readonly<{ type: "validated" }>
  | Readonly<{ type: "preview_created"; branchTimelineId: TimelineId; manifestHash: string }>
  | Readonly<{ type: "preview_applied"; receipts: readonly CommandId[] }>
  | Readonly<{ type: "comparison_ready"; comparisonHash: string }>
  | Readonly<{ type: "review"; accepted: boolean; decisionId: AuthorityDecisionId }>
  | Readonly<{
      type: "rebased";
      outcome: "ready" | "conflicted";
      changesetHash: string;
      conflicts: readonly AuthoringWorkflowConflict[];
    }>
  | Readonly<{ type: "confirmation"; decisionId: AuthorityDecisionId }>
  | Readonly<{ type: "promoted"; receipts: readonly CommandId[] }>
  | Readonly<{ type: "reject"; reasonCode: string }>
  | Readonly<{ type: "fail"; reasonCode: string; promotion?: AuthoringPromotionOutcome }>
  | Readonly<{ type: "expire" }>
  | Readonly<{
      type: "cancel";
      /** Supplied only after serialized reconciliation with the actual promotion transaction. */
      promotion?: AuthoringPromotionOutcome;
    }>;

export interface AuthoringWorkflowTransition {
  readonly from: AuthoringWorkflowState;
  readonly to: AuthoringWorkflowState;
  readonly revision: bigint;
  readonly at: bigint;
  readonly event: AuthoringWorkflowEvent["type"];
  readonly evidence: AuthoringWorkflowEvidence;
}
export type AuthoringWorkflowTransitionResult =
  | Readonly<{
      status: "transitioned";
      snapshot: AuthoringWorkflowSnapshot;
      transition: AuthoringWorkflowTransition;
    }>
  | Readonly<{
      status: "refused";
      code:
        | "illegal_transition"
        | "unsupported_source"
        | "promotion_outcome_required"
        | "clock_regressed";
    }>;

export function isAuthoringWorkflowTerminal(state: AuthoringWorkflowState): boolean {
  return (
    state === "completed" ||
    state === "rejected" ||
    state === "cancelled" ||
    state === "failed" ||
    state === "expired" ||
    state === "conflicted"
  );
}

function isWait(state: AuthoringWorkflowState): state is AuthoringWorkflowWait {
  return state === "clarification_wait" || state === "review_wait" || state === "promotion_wait";
}

/** A requested record is a value only; its owner must durably register it before executing work. */
export function requestedAuthoringWorkflow(
  applicationRunId: RunId,
  now: bigint,
): AuthoringWorkflowSnapshot {
  return Object.freeze({
    applicationRunId,
    state: "requested",
    revision: 0n,
    enteredAt: now,
    evidence: Object.freeze({}),
  });
}

function immutableEvidence(evidence: AuthoringWorkflowEvidence): AuthoringWorkflowEvidence {
  return Object.freeze({
    ...evidence,
    ...(evidence.conflicts === undefined
      ? {}
      : {
          conflicts: Object.freeze(
            evidence.conflicts.map((conflict) => Object.freeze({ ...conflict })),
          ),
        }),
    ...(evidence.previewReceipts === undefined
      ? {}
      : { previewReceipts: Object.freeze([...evidence.previewReceipts]) }),
    ...(evidence.promotionReceipts === undefined
      ? {}
      : { promotionReceipts: Object.freeze([...evidence.promotionReceipts]) }),
  });
}

/** Compute one legal transition without I/O. Persistence must compare revision under its lock,
 * record this transition and perform required cleanup atomically before acknowledging settlement.
 * Snapshots and wall times are trusted domain values; a future stored-input decoder must enforce
 * state evidence, nonnegative timestamps and wait deadlines before calling this API. */
export function transitionAuthoringWorkflow(
  current: AuthoringWorkflowSnapshot,
  event: AuthoringWorkflowEvent,
  now: bigint,
): AuthoringWorkflowTransitionResult {
  const refused = (
    code: Extract<AuthoringWorkflowTransitionResult, { status: "refused" }>["code"],
  ): AuthoringWorkflowTransitionResult => Object.freeze({ status: "refused", code });
  if (isAuthoringWorkflowTerminal(current.state)) return refused("illegal_transition");
  if (now < current.enteredAt) return refused("clock_regressed");
  let target: AuthoringWorkflowState | undefined;
  let patch: AuthoringWorkflowEvidence = {};
  let effectiveEvent = event.type;
  if (
    isWait(current.state) &&
    current.waitExpiresAt !== undefined &&
    now >= current.waitExpiresAt
  ) {
    target = "expired";
    effectiveEvent = "expire";
  } else if (event.type === "cancel" || event.type === "fail") {
    const terminal = event.type === "cancel" ? "cancelled" : "failed";
    if (event.type === "fail") patch = { reasonCode: event.reasonCode };
    if (current.state === "promoting") {
      if (event.promotion === undefined) return refused("promotion_outcome_required");
      target = event.promotion.status === "committed" ? "completed" : terminal;
      if (event.promotion.status === "committed")
        patch = { promotionReceipts: event.promotion.receipts };
    } else {
      if (event.promotion !== undefined) return refused("illegal_transition");
      target = terminal;
    }
  } else {
    switch (current.state) {
      case "requested":
        if (event.type === "start") {
          if (event.source !== "hand-authored") return refused("unsupported_source");
          target = "compiling";
        }
        break;
      case "compiling":
        if (event.type === "compiled") {
          target = event.needsAnswers ? "clarification_wait" : "validating";
          patch = { changesetHash: event.changesetHash };
        } else if (event.type === "reject") {
          target = "rejected";
          patch = { reasonCode: event.reasonCode };
        }
        break;
      case "clarification_wait":
        if (event.type === "answers") {
          target = "validating";
          patch = { changesetHash: event.changesetHash, answersDecisionId: event.decisionId };
        }
        break;
      case "validating":
        if (event.type === "validated") target = "preview_creating";
        else if (event.type === "reject") {
          target = "rejected";
          patch = { reasonCode: event.reasonCode };
        }
        break;
      case "preview_creating":
        if (event.type === "preview_created") {
          target = "preview_applying";
          patch = { branchTimelineId: event.branchTimelineId, manifestHash: event.manifestHash };
        }
        break;
      case "preview_applying":
        if (event.type === "preview_applied") {
          target = "preview_ready";
          patch = { previewReceipts: event.receipts };
        }
        break;
      case "preview_ready":
        if (event.type === "comparison_ready") {
          target = "review_wait";
          patch = { comparisonHash: event.comparisonHash };
        }
        break;
      case "review_wait":
        if (event.type === "review") {
          target = event.accepted ? "rebasing" : "rejected";
          patch = { reviewDecisionId: event.decisionId };
        }
        break;
      case "rebasing":
        if (event.type === "rebased") {
          target = event.outcome === "ready" ? "promotion_wait" : "conflicted";
          patch = { rebasedChangesetHash: event.changesetHash, conflicts: event.conflicts };
        }
        break;
      case "promotion_wait":
        if (event.type === "confirmation") {
          target = "promoting";
          patch = { confirmationDecisionId: event.decisionId };
        }
        break;
      case "promoting":
        if (event.type === "promoted") {
          target = "completed";
          patch = { promotionReceipts: event.receipts };
        }
        break;
    }
  }
  if (target === undefined) return refused("illegal_transition");
  const evidence = immutableEvidence({ ...current.evidence, ...patch });
  const revision = current.revision + 1n;
  const snapshot = Object.freeze({
    applicationRunId: current.applicationRunId,
    state: target,
    revision,
    enteredAt: now,
    evidence,
    ...(isWait(target) ? { waitExpiresAt: now + AUTHORING_WORKFLOW_WAIT_MS } : {}),
  });
  const transition = Object.freeze({
    from: current.state,
    to: target,
    revision,
    at: now,
    event: effectiveEvent,
    evidence,
  });
  return Object.freeze({ status: "transitioned", snapshot, transition });
}
