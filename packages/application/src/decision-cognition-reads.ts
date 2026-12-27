import { encodeSharedCanonicalNode, type SharedCanonicalNodes } from "@clockgrove/contracts";
import type { DecisionTrace, LearnedCognition, ScriptedCognitionState } from "@clockgrove/domain";
import {
  type CapturedUtilityDecision,
  canonicalDocument,
  canonicalTextBytes,
  sha256Hex,
} from "@clockgrove/kernel";

import type { CanonicalNode } from "./canonical-node.js";

export const DECISION_COGNITION_READS_VERSION = 1;
const READS_KIND = "clockgrove.decision-cognition-reads";

/**
 * One cognition entry a routine decision read, with the value it read. A ref the given cognition
 * does not hold (a kernel other than the Wave 1 one may name any) is recorded by ref and the kind
 * the trace gives it, with no target, value or effective time.
 */
export type DecisionCognitionRead =
  | Readonly<{
      ref: string;
      kind: "belief" | "memory";
      targetObjectId: string;
      value: number;
      effectiveAt: bigint;
    }>
  | Readonly<{ ref: string; kind: "belief" | "memory" }>;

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
 * memory, valued from the scripted and learned cognition the kernel was given (fixed for the
 * command), the learned record's contradicted beliefs included, and its beliefs about where a thing
 * is under the place believed. A decision that read none has no
 * record. A ref neither holds is recorded without a value.
 */
export function routineCognitionReads(
  traces: readonly DecisionTrace[],
  cognition: ScriptedCognitionState | undefined,
  learned?: LearnedCognition,
): readonly EncodedDecisionCognitionReads[] {
  const entries = new Map(
    [
      ...(cognition?.entries ?? []),
      ...(learned?.entries ?? []),
      ...(learned?.contradicted ?? []),
      ...(learned?.whereabouts ?? []).map(({ ref, placeId, value, effectiveAt }) => ({
        ref,
        kind: "belief" as const,
        targetObjectId: placeId,
        value,
        effectiveAt,
      })),
    ].map((entry) => [entry.ref, entry]),
  );
  const records: EncodedDecisionCognitionReads[] = [];
  traces.forEach((trace, draftIndex) => {
    const named = [
      ...trace.beliefRefs.map((ref) => ({ ref, kind: "belief" as const })),
      ...trace.memoryRefs.map((ref) => ({ ref, kind: "memory" as const })),
    ].sort((left, right) => (left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0));
    if (named.length === 0) return;
    const reads: DecisionCognitionRead[] = named.map(({ ref, kind }) => {
      const entry = entries.get(ref);
      if (entry === undefined) return { ref, kind };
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
    const encoded = canonicalDocument(value);
    records.push({
      draftIndex,
      objectId: trace.objectId,
      simulationTime: trace.simulationTime,
      documentVersion: DECISION_COGNITION_READS_VERSION,
      document: encoded.node,
      readsHash: sha256Hex(encoded.bytes),
    });
  });
  return records;
}

/** Ordered by the independent receipt's routine drafts. Never a record of actual cognition reads. */
export interface EncodedUtilityInput {
  /** Its canonical node. The captures of one step share the nodes of what they have in common. */
  readonly document: CanonicalNode;
  /** Lowercase hex SHA-256 of the canonical bytes of the whole capture. */
  readonly hash: string;
}

export function encodeUtilityInputs(
  captures: readonly CapturedUtilityDecision[],
  draftCount: number,
): readonly EncodedUtilityInput[] {
  if (captures.length !== draftCount)
    throw new TypeError("utility captures must match the committed routine drafts");
  // One step's decisions are made on much the same place: what they share is encoded once.
  const shared: SharedCanonicalNodes = new WeakMap();
  return captures.map((capture) => {
    const document = encodeSharedCanonicalNode(capture, shared);
    return { document, hash: captureHash(document) };
  });
}

// Hash the tagged node itself so shared place data needs no second canonical traversal.
const captureHash = (document: CanonicalNode) =>
  sha256Hex(canonicalTextBytes(JSON.stringify(document)));

/** Whether `document` is the node of the capture recorded under `hash`. */
export const isCapturedAs = (document: CanonicalNode, hash: string): boolean =>
  captureHash(document) === hash;
