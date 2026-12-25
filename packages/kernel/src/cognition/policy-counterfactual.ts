// package-export: *

import {
  type BoundPolicyEvaluation,
  COMPILED_POLICY_EVALUATOR_VERSION,
  type PolicyCompileResult,
} from "@clockgrove/contracts";
import { canonicalBytes, canonicalSerialize } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";
import { evaluateBoundPolicy, freezeCompiledPolicyInputs } from "./compiled-policy.js";

type Compiled = Extract<PolicyCompileResult, { status: "compiled" }>;

const scope = Object.freeze({
  evaluator: "bounded-compiled-policy" as const,
  version: COMPILED_POLICY_EVALUATOR_VERSION,
  description:
    "One recorded hunger, thirst or belief-confidence field. Re-evaluates the pinned rule table only, without executing its proposal.",
});

/** The caller supplies the separately authorized recorded evaluation and its content-addressed artifact. */
export function replayPolicyCounterfactual(
  compiled: Compiled | undefined,
  recorded: BoundPolicyEvaluation | undefined,
  interventions: unknown,
) {
  if (compiled === undefined || recorded === undefined)
    return { status: "unavailable", reason: "missing-input" } as const;
  try {
    canonicalSerialize(recorded);
    if (recorded.evaluatorVersion !== COMPILED_POLICY_EVALUATOR_VERSION)
      return { status: "unsupported", reason: "evaluator" } as const;
    if (
      compiled.artifact.schemaVersion !== 1 ||
      recorded.schemaVersion !== 1 ||
      recorded.inputManifest.schemaVersion !== 1
    )
      return { status: "unavailable", reason: "incompatible-input" } as const;
    if (
      sha256Hex(canonicalBytes(compiled.artifact)) !== compiled.artifactHash ||
      compiled.artifactHash !== recorded.artifactHash ||
      compiled.artifactHash !== recorded.binding.artifactHash
    )
      return { status: "baseline_mismatch" } as const;
    // worldRevision is optional capture metadata supplied by the runtime outside the evaluator.
    const { worldRevision: _worldRevision, ...expected } = recorded;
    const actual = evaluateBoundPolicy(compiled, recorded.binding, recorded.inputManifest);
    if (canonicalSerialize(actual) !== canonicalSerialize(expected))
      return { status: "baseline_mismatch" } as const;
    if (actual.outcome.status !== "evaluated")
      return { status: "unsupported", reason: "decision" } as const;

    try {
      canonicalSerialize(interventions);
    } catch {
      return { status: "unsupported", reason: "intervention" } as const;
    }
    if (Array.isArray(interventions) && interventions.length > 1)
      return { status: "unsupported", reason: "multiple-interventions" } as const;
    if (!Array.isArray(interventions) || interventions.length !== 1)
      return { status: "unsupported", reason: "intervention" } as const;
    const change = interventions[0];
    if (
      !change ||
      typeof change !== "object" ||
      Array.isArray(change) ||
      Object.keys(change).sort().join(",") !== "field,kind,value" ||
      change.kind !== "policy-input" ||
      typeof change.field !== "string" ||
      typeof change.value !== "number" ||
      !Number.isInteger(change.value) ||
      Object.is(change.value, -0) ||
      change.value < 0 ||
      change.value > 10000
    )
      return { status: "unsupported", reason: "intervention" } as const;
    const field = compiled.artifact.inputs.find(({ name }) => name === change.field);
    if (
      !field ||
      !(
        field.kind === "belief-confidence" ||
        (field.kind === "need" && (field.feature === "hunger" || field.feature === "thirst"))
      )
    )
      return { status: "unsupported", reason: "intervention" } as const;
    const values = actual.inputManifest.values;
    if (!Object.hasOwn(values, field.name))
      return { status: "unavailable", reason: "missing-input" } as const;
    const hypothetical = evaluateBoundPolicy(
      compiled,
      actual.binding,
      freezeCompiledPolicyInputs({ ...values, [field.name]: change.value }),
    );
    const unchanged =
      hypothetical.outcome.status === "evaluated" &&
      canonicalSerialize(actual.outcome.proposal) ===
        canonicalSerialize(hypothetical.outcome.proposal);
    return {
      status: "compared",
      scope,
      intervention: { kind: "policy-input", field: field.name, value: change.value },
      selection: unchanged ? "unchanged" : "changed",
      actual: { label: "actual", evaluation: actual },
      hypothetical: { label: "hypothetical", evaluation: hypothetical },
    } as const;
  } catch {
    return { status: "unavailable", reason: "incompatible-input" } as const;
  }
}
