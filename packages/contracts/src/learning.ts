import type { DocumentVersionRef } from "./cognition.js";
import type { ObjectId, TenantId, TimelineId, WorldId } from "./ids.js";
import type { SimTimeMs } from "./protocol.js";

/** #487 applies the 32-rule bound to declarations and comparisons as well. */
export const MAX_COMPILED_POLICY_ITEMS = 32;
export const COMPILED_POLICY_EVALUATOR_VERSION = 1;

export const POLICY_QUARTER_BANDS = ["0", "1", "2", "3"] as const;
export const POLICY_FLAG_BANDS = ["no", "yes"] as const;
export type PolicyQuarterBand = (typeof POLICY_QUARTER_BANDS)[number];
export type PolicyFlagBand = (typeof POLICY_FLAG_BANDS)[number];
export type PolicyBand = PolicyQuarterBand | PolicyFlagBand;

export type CompiledPolicyField = Readonly<{
  name: string;
}> &
  (
    | Readonly<{ kind: "need"; feature: string; bands: readonly PolicyBand[] }>
    | Readonly<{ kind: "perceived"; targetObjectId: ObjectId; bands: readonly PolicyFlagBand[] }>
    | Readonly<{
        kind: "belief-confidence";
        beliefRef: string;
        bands: readonly PolicyQuarterBand[];
      }>
  );

export const POLICY_TARGET_ACTIONS = ["seek-food", "seek-water", "seek-shelter"] as const;
export type CompiledPolicyProposal =
  | Readonly<{ kind: "stay" }>
  | Readonly<{ kind: (typeof POLICY_TARGET_ACTIONS)[number]; targetObjectId: ObjectId }>;

export interface CompiledPolicyRule {
  readonly when: readonly Readonly<{ field: string; band: PolicyBand }>[];
  readonly proposal: CompiledPolicyProposal;
}

/** The bounded table compiled from a governed document's `Compiled policy` section. */
export interface CompiledPolicyArtifact {
  readonly schemaVersion: 1;
  readonly source: Readonly<Omit<DocumentVersionRef, "state">>;
  readonly requiredCapabilities: readonly string[];
  readonly inputs: readonly CompiledPolicyField[];
  readonly rules: readonly CompiledPolicyRule[];
  readonly fallback: "return-to-cognition";
  /** Literal journal citations from the governed source Evidence section. */
  readonly decisionChoiceEventIds?: readonly string[];
}

export type PolicyCompileRefusal =
  | "invalid_source"
  | "invalid_input"
  | "unbounded_construct"
  | "undeclared_input"
  | "output_refused"
  | "capability_not_granted"
  | "artifact_too_large";

export type PolicyCompileResult =
  | Readonly<{ status: "compiled"; artifactHash: string; artifact: CompiledPolicyArtifact }>
  | Readonly<{ status: "refused"; code: PolicyCompileRefusal }>;

declare const compiledPolicyInputBrand: unique symbol;

/** Frozen snapshots use fixed-point integers for needs and belief confidence, and flags for sight. */
export interface CompiledPolicyInputManifest {
  readonly [compiledPolicyInputBrand]: true;
  readonly schemaVersion: 1;
  readonly values: Readonly<Record<string, number | boolean>>;
}

/** One immutable actor-owned skill rule actually offered to a shadow wake judge. */
export interface DeclaredWakeRoutine {
  readonly source: CompiledPolicyArtifact["source"];
  readonly artifactHash: string;
  readonly ruleIndex: number;
  readonly inputs: readonly CompiledPolicyField[];
  readonly inputManifest: CompiledPolicyInputManifest;
  readonly proposal: CompiledPolicyProposal;
  readonly requiredCapabilities: readonly string[];
}

export type CompiledPolicyOutcome =
  | Readonly<{ status: "proposed"; ruleIndex: number; proposal: CompiledPolicyProposal }>
  | Readonly<{ status: "abstained"; reason: "novel" }>;

export interface CompiledPolicyEvaluation {
  readonly schemaVersion: 1;
  readonly evaluatorVersion: typeof COMPILED_POLICY_EVALUATOR_VERSION;
  readonly artifactHash: string;
  readonly inputManifestHash: string;
  readonly outcome: CompiledPolicyOutcome;
  readonly resultHash: string;
}

/** The actor-local scope of an adopted policy. */
export interface PolicyBindingScope {
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly actorId: ObjectId;
}

export interface PolicyBeliefCitation {
  readonly eventId: string;
  readonly beliefId: string;
  readonly revision: number;
  readonly confidence: number;
}

export type PolicyBindingState =
  | Readonly<{ status: "active" }>
  | Readonly<{ status: "stale"; reason: "source-superseded" | "belief-contradicted" }>
  | Readonly<{ status: "expired" }>
  | Readonly<{ status: "retired" }>;

/** Immutable adoption evidence with its state derived at the requested simulation time. */
export type PolicyBindingView = PolicyBindingScope &
  PolicyBindingState &
  Readonly<{
    bindingId: string;
    artifactHash: string;
    source: Omit<DocumentVersionRef, "state">;
    adoptionOrdinal: number;
    beliefCitations: readonly PolicyBeliefCitation[];
    confidence: number;
    validityEnvelope: readonly unknown[];
    adoptedAt: SimTimeMs;
    expiresAt: SimTimeMs;
  }>;

/** Immutable adoption evidence required to reproduce a binding evaluation. */
export type PolicyEvaluationBinding = Pick<
  PolicyBindingView,
  "bindingId" | "adoptionOrdinal" | "artifactHash" | "status"
>;

export type BoundPolicyOutcome =
  | Readonly<{ status: "evaluated"; ruleIndex: number; proposal: CompiledPolicyProposal }>
  | Readonly<{ status: "invalidated"; reason: "stale" }>
  | Readonly<{ status: "abstained"; reason: "novel" | "expired" | "retired" }>;

export interface BoundPolicyEvaluation extends Omit<CompiledPolicyEvaluation, "outcome"> {
  readonly worldRevision?: string;
  readonly binding: PolicyEvaluationBinding;
  readonly inputManifest: CompiledPolicyInputManifest;
  readonly outcome: BoundPolicyOutcome;
}

/** Reproducible, private decision evidence; a trusted journal reader supplies these rows. */
export interface DistillationDecisionChoice {
  readonly scope: PolicyBindingScope;
  readonly eventId: string;
  readonly actorSequence: number;
  readonly status: "picked" | "cant-tell" | "low-confidence" | "over-budget" | "failed";
  readonly choice: "suppress" | "compiled_routine" | "full_turn" | "cant_tell" | null;
  readonly inputs: readonly CompiledPolicyField[];
  readonly inputManifest: CompiledPolicyInputManifest;
  /** Absent when the listed routine cannot yield one unambiguous typed proposal. */
  readonly proposal?: CompiledPolicyProposal | undefined;
  /** All capability requirements of the recorded compiled routine. */
  readonly requiredCapabilities: readonly string[];
}
