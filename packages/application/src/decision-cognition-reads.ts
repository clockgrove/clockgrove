import type { DecisionTrace, ScriptedCognitionState } from "@clockgrove/domain";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";

import type { CanonicalNode } from "./canonical-node.js";
import { encodeCanonicalNode } from "./canonical-node.js";

export const DECISION_COGNITION_READS_VERSION = 1;
const READS_KIND = "clockgrove.decision-cognition-reads";

/** One cognition entry a routine decision read, with the value it read. */
export interface DecisionCognitionRead {
  readonly ref: string;
  readonly kind: "belief" | "memory";
  readonly targetObjectId: string;
  readonly value: number;
  readonly effectiveAt: bigint;
}

/**
 * What one committed routine decision read of its actor's private cognition (class
 * `private_cognition`, stored apart from the receipt's `public_scene` decision traces). `draftIndex`
 * is the decision's position among the command's retained routine drafts, as the causal inspector
 * numbers them.
 */
export interface EncodedDecisionCognitionReads {
  readonly draftIndex: number;
  readonly objectId: string;
  readonly simulationTime: bigint;
  readonly documentVersion: number;
  readonly document: CanonicalNode;
  /** Lowercase hex SHA-256 of the canonical bytes of the record. */
  readonly readsHash: string;
}

/**
 * The read records of a command's routine decisions: one per decision whose trace names a belief or
 * memory, valued from the cognition the kernel was given (fixed for the command). A decision that
 * read none has no record. A ref the cognition does not hold is a defect.
 */
export function routineCognitionReads(
  traces: readonly DecisionTrace[],
  cognition: ScriptedCognitionState | undefined,
): readonly EncodedDecisionCognitionReads[] {
  const entries = new Map((cognition?.entries ?? []).map((entry) => [entry.ref, entry]));
  const records: EncodedDecisionCognitionReads[] = [];
  traces.forEach((trace, draftIndex) => {
    const refs = [...trace.beliefRefs, ...trace.memoryRefs].sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    if (refs.length === 0) return;
    const reads: DecisionCognitionRead[] = refs.map((ref) => {
      const entry = entries.get(ref);
      if (entry === undefined)
        throw new TypeError("a routine decision read cognition it was not given");
      return {
        ref,
        kind: entry.kind,
        targetObjectId: entry.targetObjectId,
        value: entry.value,
        effectiveAt: entry.effectiveAt,
      };
    });
    const value = {
      kind: READS_KIND,
      version: DECISION_COGNITION_READS_VERSION,
      objectId: trace.objectId,
      inputRevision: trace.inputRevision,
      simulationTime: trace.simulationTime,
      reads,
    };
    records.push({
      draftIndex,
      objectId: trace.objectId,
      simulationTime: trace.simulationTime,
      documentVersion: DECISION_COGNITION_READS_VERSION,
      document: encodeCanonicalNode(value),
      readsHash: sha256Hex(canonicalBytes(value)),
    });
  });
  return records;
}
