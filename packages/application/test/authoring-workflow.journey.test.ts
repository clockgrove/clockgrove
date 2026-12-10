import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  AUTHORING_WORKFLOW_STATES,
  AUTHORING_WORKFLOW_WAIT_MS,
  type AuthoringWorkflowEvent,
  type AuthoringWorkflowSnapshot,
  type AuthoringWorkflowState,
  requestedAuthoringWorkflow,
  transitionAuthoringWorkflow,
} from "../src/authoring-workflow.js";

const run = decodeOpaqueId("authoring-pond", "RunId");
const branch = decodeOpaqueId("pond-preview", "TimelineId");
const decision = decodeOpaqueId("authoring-decision", "AuthorityDecisionId");
const preview = decodeOpaqueId("preview-command", "CommandId");
const promoted = decodeOpaqueId("promotion-command", "CommandId");

it("carries literal evidence through the hand-authored transition journey and freezes each result", () => {
  let current = requestedAuthoringWorkflow(run, 0n);
  const journey: readonly (readonly [AuthoringWorkflowEvent, AuthoringWorkflowState])[] = [
    [{ type: "start", source: "hand-authored" }, "compiling"],
    [{ type: "compiled", changesetHash: "sha256:input", needsAnswers: true }, "clarification_wait"],
    [{ type: "answers", changesetHash: "sha256:answered", decisionId: decision }, "validating"],
    [{ type: "validated" }, "preview_creating"],
    [
      { type: "preview_created", branchTimelineId: branch, manifestHash: "sha256:manifest" },
      "preview_applying",
    ],
    [{ type: "preview_applied", receipts: [preview] }, "preview_ready"],
    [{ type: "comparison_ready", comparisonHash: "sha256:comparison" }, "review_wait"],
    [{ type: "review", accepted: true, decisionId: decision }, "rebasing"],
    [
      { type: "rebased", outcome: "ready", changesetHash: "sha256:rebased", conflicts: [] },
      "promotion_wait",
    ],
    [{ type: "confirmation", decisionId: decision }, "promoting"],
    [{ type: "promoted", receipts: [promoted] }, "completed"],
  ];
  for (const [event, state] of journey) {
    const previous = current;
    const now = current.enteredAt + 1n;
    const result = transitionAuthoringWorkflow(current, event, now);
    if (result.status !== "transitioned") throw new Error(result.code);
    expect(result.transition).toEqual({
      from: previous.state,
      to: state,
      revision: previous.revision + 1n,
      at: now,
      event: event.type,
      evidence: result.snapshot.evidence,
    });
    expect(result.snapshot.state).toBe(state);
    expect(previous.state).not.toBe(state);
    expect(Object.isFrozen(result.snapshot)).toBe(true);
    expect(Object.isFrozen(result.snapshot.evidence)).toBe(true);
    current = result.snapshot;
  }
  expect(current.evidence).toEqual({
    changesetHash: "sha256:answered",
    branchTimelineId: branch,
    manifestHash: "sha256:manifest",
    comparisonHash: "sha256:comparison",
    rebasedChangesetHash: "sha256:rebased",
    conflicts: [],
    previewReceipts: [preview],
    promotionReceipts: [promoted],
    answersDecisionId: decision,
    reviewDecisionId: decision,
    confirmationDecisionId: decision,
  });
  expect(Object.isFrozen(current.evidence.previewReceipts)).toBe(true);
  expect(Object.isFrozen(current.evidence.promotionReceipts)).toBe(true);
  expect(current.waitExpiresAt).toBeUndefined();
});

it("refuses every event outside its literal legal state edges, including all terminal exits", () => {
  expect(AUTHORING_WORKFLOW_STATES).toEqual([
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
  ]);
  const cases: readonly (readonly [
    AuthoringWorkflowEvent,
    Partial<Record<AuthoringWorkflowState, AuthoringWorkflowState>>,
  ])[] = [
    [{ type: "start", source: "hand-authored" }, { requested: "compiling" }],
    [
      { type: "compiled", changesetHash: "sha256:input", needsAnswers: false },
      { compiling: "validating" },
    ],
    [
      { type: "compiled", changesetHash: "sha256:input", needsAnswers: true },
      { compiling: "clarification_wait" },
    ],
    [
      { type: "answers", changesetHash: "sha256:answered", decisionId: decision },
      { clarification_wait: "validating" },
    ],
    [{ type: "validated" }, { validating: "preview_creating" }],
    [
      { type: "preview_created", branchTimelineId: branch, manifestHash: "sha256:manifest" },
      { preview_creating: "preview_applying" },
    ],
    [{ type: "preview_applied", receipts: [preview] }, { preview_applying: "preview_ready" }],
    [
      { type: "comparison_ready", comparisonHash: "sha256:comparison" },
      { preview_ready: "review_wait" },
    ],
    [{ type: "review", accepted: true, decisionId: decision }, { review_wait: "rebasing" }],
    [{ type: "review", accepted: false, decisionId: decision }, { review_wait: "rejected" }],
    [
      { type: "rebased", outcome: "ready", changesetHash: "sha256:rebased", conflicts: [] },
      { rebasing: "promotion_wait" },
    ],
    [
      {
        type: "rebased",
        outcome: "conflicted",
        changesetHash: "sha256:rebased",
        conflicts: [
          {
            operationId: "pond",
            classification: "moved_reference",
            evidenceHash: "sha256:conflict",
          },
        ],
      },
      { rebasing: "conflicted" },
    ],
    [
      {
        type: "rebased",
        outcome: "ready",
        changesetHash: "sha256:rebased",
        conflicts: [
          {
            operationId: "pond",
            classification: "modified_reference",
            evidenceHash: "sha256:answerable",
          },
        ],
      },
      { rebasing: "promotion_wait" },
    ],
    [{ type: "confirmation", decisionId: decision }, { promotion_wait: "promoting" }],
    [{ type: "promoted", receipts: [promoted] }, { promoting: "completed" }],
    [
      { type: "reject", reasonCode: "invalid_changeset" },
      { compiling: "rejected", validating: "rejected" },
    ],
    [{ type: "expire" }, {}],
  ];
  for (const state of AUTHORING_WORKFLOW_STATES) {
    const snapshot: AuthoringWorkflowSnapshot = {
      ...requestedAuthoringWorkflow(run, 0n),
      state,
      waitExpiresAt: AUTHORING_WORKFLOW_WAIT_MS,
    };
    for (const [event, destinations] of cases) {
      const result = transitionAuthoringWorkflow(snapshot, event, 1n);
      if (destinations[state] === undefined)
        expect(result).toEqual({ status: "refused", code: "illegal_transition" });
      else
        expect(result.status === "transitioned" && result.snapshot.state).toBe(destinations[state]);
    }
    const terminal = [
      "completed",
      "rejected",
      "cancelled",
      "failed",
      "expired",
      "conflicted",
    ].includes(state);
    const cancel = transitionAuthoringWorkflow(snapshot, { type: "cancel" }, 1n);
    expect(cancel).toMatchObject(
      terminal
        ? { status: "refused", code: "illegal_transition" }
        : state === "promoting"
          ? { status: "refused", code: "promotion_outcome_required" }
          : { status: "transitioned", snapshot: { state: "cancelled" } },
    );
    const fail = transitionAuthoringWorkflow(
      snapshot,
      { type: "fail", reasonCode: "step_failed" },
      1n,
    );
    expect(fail).toMatchObject(
      terminal
        ? { status: "refused", code: "illegal_transition" }
        : state === "promoting"
          ? { status: "refused", code: "promotion_outcome_required" }
          : {
              status: "transitioned",
              snapshot: { state: "failed", evidence: { reasonCode: "step_failed" } },
            },
    );
  }
  expect(
    transitionAuthoringWorkflow(
      requestedAuthoringWorkflow(run, 0n),
      { type: "start", source: "compiler" },
      1n,
    ),
  ).toEqual({ status: "refused", code: "unsupported_source" });
  expect(
    transitionAuthoringWorkflow(
      requestedAuthoringWorkflow(run, 2n),
      { type: "start", source: "hand-authored" },
      1n,
    ),
  ).toEqual({ status: "refused", code: "clock_regressed" });
});

it("sets seven-day deadlines on each wait, accepts timely decisions and expires late decisions exactly at the deadline", () => {
  const waits: readonly (readonly [
    AuthoringWorkflowState,
    AuthoringWorkflowEvent,
    AuthoringWorkflowEvent,
  ])[] = [
    [
      "compiling",
      { type: "compiled", changesetHash: "sha256:input", needsAnswers: true },
      { type: "answers", changesetHash: "sha256:answered", decisionId: decision },
    ],
    [
      "preview_ready",
      { type: "comparison_ready", comparisonHash: "sha256:comparison" },
      { type: "review", accepted: true, decisionId: decision },
    ],
    [
      "rebasing",
      { type: "rebased", outcome: "ready", changesetHash: "sha256:rebased", conflicts: [] },
      { type: "confirmation", decisionId: decision },
    ],
  ];
  expect(AUTHORING_WORKFLOW_WAIT_MS).toBe(604800000n);
  for (const [state, enter, resume] of waits) {
    const result = transitionAuthoringWorkflow(
      { ...requestedAuthoringWorkflow(run, 0n), state },
      enter,
      100n,
    );
    if (result.status !== "transitioned") throw new Error(result.code);
    const wait = result.snapshot;
    expect(wait.waitExpiresAt).toBe(604800100n);
    expect(transitionAuthoringWorkflow(wait, { type: "expire" }, 604800099n)).toEqual({
      status: "refused",
      code: "illegal_transition",
    });
    const timely = transitionAuthoringWorkflow(wait, resume, 604800099n);
    expect(timely.status === "transitioned" && timely.snapshot.waitExpiresAt).toBeUndefined();
    for (const now of [604800100n, 604800101n]) {
      const late = transitionAuthoringWorkflow(wait, resume, now);
      expect(late).toMatchObject({
        status: "transitioned",
        snapshot: { state: "expired", evidence: wait.evidence },
        transition: { from: wait.state, to: "expired", event: "expire", at: now },
      });
    }
  }
});

it("settles cancellation during promotion only from an explicit reconciled outcome and copies mutable evidence", () => {
  const snapshot: AuthoringWorkflowSnapshot = {
    ...requestedAuthoringWorkflow(run, 0n),
    state: "promoting",
  };
  const receipts = [promoted];
  const committed = transitionAuthoringWorkflow(
    snapshot,
    { type: "cancel", promotion: { status: "committed", receipts } },
    1n,
  );
  const untouched = transitionAuthoringWorkflow(
    snapshot,
    { type: "cancel", promotion: { status: "untouched" } },
    1n,
  );
  const failedUntouched = transitionAuthoringWorkflow(
    snapshot,
    { type: "fail", reasonCode: "promotion_refused", promotion: { status: "untouched" } },
    1n,
  );
  const failedCommitted = transitionAuthoringWorkflow(
    snapshot,
    { type: "fail", reasonCode: "reply_lost", promotion: { status: "committed", receipts } },
    1n,
  );
  receipts.length = 0;
  expect(failedUntouched).toMatchObject({
    status: "transitioned",
    snapshot: { state: "failed", evidence: { reasonCode: "promotion_refused" } },
  });
  expect(failedCommitted).toMatchObject({
    status: "transitioned",
    snapshot: { state: "completed", evidence: { promotionReceipts: [promoted] } },
  });
  expect(committed).toMatchObject({
    status: "transitioned",
    snapshot: { state: "completed", evidence: { promotionReceipts: [promoted] } },
  });
  expect(untouched).toMatchObject({
    status: "transitioned",
    snapshot: { state: "cancelled", evidence: {} },
  });
  expect(
    transitionAuthoringWorkflow(
      requestedAuthoringWorkflow(run, 0n),
      { type: "cancel", promotion: { status: "untouched" } },
      1n,
    ),
  ).toEqual({ status: "refused", code: "illegal_transition" });
});
