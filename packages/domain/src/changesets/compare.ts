import {
  CHANGESET_SCHEMA_VERSION,
  type FirstPreviewDecisionChange,
  type PreviewIntentSummary,
  type PreviewPartitionMetrics,
  type PrivacyCeiling,
  type SelectionAction,
} from "@clockgrove/contracts";
import { isBuiltInKind } from "../amounts.js";
import { compareUtf16, decodeCanonicalValue } from "../components/registry/index.js";
import { sha256Hex } from "../sha256.js";
import type { DecisionTrace, WorldState } from "../world.js";
import type { NormalizedChangeset, NormalizedOperation } from "./validate.js";

/** Only a single update may select the rule. A later schedule edit or removal could change its effective definition. */
export function experimentalRuleSelection(
  operations: readonly NormalizedOperation[],
  ruleId: string,
): Extract<NormalizedOperation, { action: "update"; target: "rule" }> | undefined {
  const symbols = new Map(
    operations.flatMap((op) =>
      op.action === "create" && op.symbol !== null ? [[op.symbol, op.id] as const] : [],
    ),
  );
  const edits = operations.filter((op) => {
    if (!("target" in op) || (op.target !== "rule" && op.target !== "schedule")) return false;
    const id =
      typeof op.id === "string" ? op.id : "id" in op.id ? op.id.id : symbols.get(op.id.symbol);
    return id === ruleId;
  });
  const selected = edits[0];
  return edits.length === 1 &&
    selected?.action === "update" &&
    selected.target === "rule" &&
    selected.rule.id === ruleId
    ? selected
    : undefined;
}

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

/** Read only the canonical bytes durably admitted by the changeset validator. */
export function storedPreviewChangeset(
  bytes: Uint8Array,
  changesetId: string,
  changesetHash: string,
) {
  if (`sha256:${sha256Hex(bytes)}` !== changesetHash) return;
  const document = decodeCanonicalValue(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as {
    schemaVersion: number;
    changeset: NormalizedChangeset;
  };
  if (
    document.schemaVersion !== CHANGESET_SCHEMA_VERSION ||
    document.changeset.changesetId !== changesetId
  )
    return;
  return document.changeset;
}

export function storedPreviewIntent(bytes: Uint8Array, changesetId: string, changesetHash: string) {
  const stored = storedPreviewChangeset(bytes, changesetId, changesetHash);
  return stored && summarizePreviewIntent(stored, changesetHash);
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

/** Final physical quantities use the scenario resource ledger's per-kind integer units. */
export function previewPartitionMetrics(
  state: WorldState,
  resourceHolderId?: string,
): PreviewPartitionMetrics {
  const totals = { food: 0n, water: 0n };
  let holder: PreviewPartitionMetrics["holder"] = null;
  for (const entity of state.entities) {
    const resource = entity.resource;
    if (!resource) continue;
    const { kind } = resource;
    // The comparison is of food and water; a declared kind is not in it.
    if (!isBuiltInKind(kind)) continue;
    totals[kind] += BigInt(resource.quantity);
    if (entity.objectId === resourceHolderId)
      holder = { kind, quantity: String(resource.quantity) };
  }
  return {
    livingPopulation:
      state.lifecycle?.entries.filter((entry) => entry.death === null).length ?? null,
    resources: { food: String(totals.food), water: String(totals.water) },
    rainIntensityBp: state.weather.rainIntensity,
    ...(resourceHolderId === undefined ? {} : { holder }),
  };
}
