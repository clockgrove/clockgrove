import type {
  FirstPreviewDecisionChange,
  PreviewIntentSummary,
  PrivacyCeiling,
  SelectionAction,
} from "@clockgrove/contracts";
import { compareUtf16 } from "../components/registry/index.js";
import type { DecisionTrace } from "../world.js";
import type { NormalizedChangeset, NormalizedOperation } from "./validate.js";

function intendedOperation(
  operation: NormalizedOperation,
): PreviewIntentSummary["intended"]["operations"][number] {
  const { opId, action } = operation;
  if (operation.action === "move")
    return { opId, action, target: "entity", subject: operation.entityId };
  if (operation.action === "seed")
    return {
      opId,
      action,
      target: operation.kind,
      subject: operation.kind === "resource" ? operation.entityId : { id: operation.field },
    };
  return {
    opId,
    action,
    target: operation.target,
    subject: typeof operation.id === "string" ? { id: operation.id } : operation.id,
  };
}

/** The normalized changeset and hash come from the recorded, successful application. */
export function summarizePreviewIntent(
  changeset: NormalizedChangeset,
  changesetHash: string,
): PreviewIntentSummary {
  return {
    intended: {
      label: "intended",
      changesetId: changeset.changesetId,
      changesetHash,
      summary: changeset.intentSummary,
      operations: changeset.operations.map(intendedOperation),
    },
    hypotheses: {
      label: "hypothesis",
      source: changeset.source,
      assumptions: changeset.assumptions,
      expectedEffects: changeset.expectedEffects,
      risks: changeset.risks,
    },
  };
}

type RecordedChoice = Pick<DecisionTrace, "simulationTime" | "objectId" | "selectedAction">;
interface DecisionSource {
  readonly ceiling: PrivacyCeiling;
  /** Recorded routine drafts ordered by simulation time, actor ID, then the actor's original decision order. */
  readonly choices: Iterable<RecordedChoice>;
}

function decisionOrder(left: RecordedChoice, right: RecordedChoice): number {
  if (left.simulationTime === right.simulationTime)
    return compareUtf16(left.objectId, right.objectId);
  return left.simulationTime < right.simulationTime ? -1 : 1;
}

function selection(trace: RecordedChoice | undefined): SelectionAction | null {
  if (trace === undefined) return null;
  return {
    kind: trace.selectedAction.kind,
    targetObjectId: trace.selectedAction.targetObjectId ?? null,
  };
}

/** Compares the choices actually made, including unchanged choices that produced no selection event. */
export function firstPreviewDecisionChange(
  control: DecisionSource,
  preview: DecisionSource,
): FirstPreviewDecisionChange {
  if (
    ![control, preview].every((source) =>
      source.ceiling.allowedCategories.includes("private_cognition"),
    )
  ) {
    return { label: "consequence", status: "withheld" };
  }
  const left = control.choices[Symbol.iterator]();
  const right = preview.choices[Symbol.iterator]();
  try {
    let controlDecision = left.next();
    let previewDecision = right.next();
    while (!controlDecision.done || !previewDecision.done) {
      const order = controlDecision.done
        ? 1
        : previewDecision.done
          ? -1
          : decisionOrder(controlDecision.value, previewDecision.value);
      const earlier: RecordedChoice = order <= 0 ? controlDecision.value : previewDecision.value;
      if (
        order !== 0 ||
        controlDecision.value.selectedAction.kind !== previewDecision.value.selectedAction.kind ||
        controlDecision.value.selectedAction.targetObjectId !==
          previewDecision.value.selectedAction.targetObjectId
      ) {
        return {
          label: "consequence",
          status: "changed",
          simulationTime: earlier.simulationTime.toString(),
          actorId: earlier.objectId,
          control: selection(order > 0 ? undefined : controlDecision.value),
          preview: selection(order < 0 ? undefined : previewDecision.value),
        };
      }
      controlDecision = left.next();
      previewDecision = right.next();
    }
    return { label: "consequence", status: "unchanged" };
  } finally {
    left.return?.();
    right.return?.();
  }
}
