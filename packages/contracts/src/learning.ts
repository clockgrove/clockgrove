import type { DocumentVersionRef } from "./cognition.js";
import type { ObjectId } from "./ids.js";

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
