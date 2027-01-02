// package-export: *

import {
  CONSOLIDATION_MAX_MANIFEST_ITEMS,
  type ConsolidationPolicy,
  type DistillationDecisionChoice,
  MAX_COMPILED_POLICY_ITEMS,
  type PolicyBindingScope,
  type PolicyCompileResult,
} from "@clockgrove/contracts";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";
import { compiledPolicyBand, compileSkillPolicy } from "./compiled-policy.js";

type Compiled = Extract<PolicyCompileResult, { status: "compiled" }>;
export type DecisionDistillationResult =
  | Readonly<{
      status: "abstained";
      reason:
        | "invalid-evidence"
        | "insufficient-choices"
        | "incomplete-window"
        | "disagreement"
        | "compiler-refused";
    }>
  | Readonly<{
      status: "proposed";
      sourceDocumentId: string;
      path: string;
      content: string;
      choiceEventIds: readonly string[];
      compiled: Compiled;
    }>;

/**
 * Proposes one skill for the newest observed feature band from a bounded newest-first journal
 * slice, including failed and disagreeing choices. No adoption is performed.
 */
export function distillDecisionChoices(input: {
  readonly scope: PolicyBindingScope;
  readonly consolidationId: string;
  readonly choices: readonly DistillationDecisionChoice[];
  /** True when the frozen actor journal contains rows older than this slice. */
  readonly hasOlderChoices: boolean;
  readonly policy: Pick<ConsolidationPolicy, "distillationMinimumChoices" | "distillationWindow">;
  readonly grantedCapabilities: readonly string[];
}): DecisionDistillationResult {
  const abstain = (
    reason: Extract<DecisionDistillationResult, { status: "abstained" }>["reason"],
  ): DecisionDistillationResult => ({ status: "abstained", reason });
  const { choices, policy } = input;
  if (
    choices.length > CONSOLIDATION_MAX_MANIFEST_ITEMS ||
    typeof input.hasOlderChoices !== "boolean" ||
    (choices.length === 0 && input.hasOlderChoices) ||
    !Number.isSafeInteger(policy.distillationWindow) ||
    policy.distillationWindow < 1 ||
    policy.distillationWindow > CONSOLIDATION_MAX_MANIFEST_ITEMS ||
    !Number.isSafeInteger(policy.distillationMinimumChoices) ||
    policy.distillationMinimumChoices < 1 ||
    policy.distillationMinimumChoices > policy.distillationWindow ||
    input.consolidationId.length === 0
  )
    return abstain("invalid-evidence");
  if (choices.length === 0) return abstain("insufficient-choices");
  const scope = canonicalBytes(input.scope);
  const scopeHash = sha256Hex(scope);
  if (
    new Set(choices.map((choice) => choice.eventId)).size !== choices.length ||
    choices.some(
      (choice, index) =>
        sha256Hex(canonicalBytes(choice.scope)) !== scopeHash ||
        !Number.isSafeInteger(choice.actorSequence) ||
        choice.actorSequence < 1 ||
        (index > 0 && choice.actorSequence >= (choices[index - 1]?.actorSequence ?? 0)) ||
        choice.requiredCapabilities.length > MAX_COMPILED_POLICY_ITEMS ||
        choice.requiredCapabilities.some(
          (capability) => capability.length === 0 || /\s/u.test(capability),
        ) ||
        choice.eventId.length === 0 ||
        /\s/u.test(choice.eventId),
    )
  )
    return abstain("invalid-evidence");
  function band(choice: DistillationDecisionChoice): string | undefined {
    if (
      choice.inputs.length === 0 ||
      choice.inputs.length > MAX_COMPILED_POLICY_ITEMS ||
      Object.keys(choice.inputManifest.values).length !== choice.inputs.length ||
      new Set(choice.inputs.map((field) => field.name)).size !== choice.inputs.length
    )
      return undefined;
    const fields = choice.inputs.map((field) => {
      const observed = compiledPolicyBand(field, choice.inputManifest.values[field.name]);
      return observed === undefined || !field.bands.some((allowed) => allowed === observed)
        ? undefined
        : { field: field.name, band: observed };
    });
    return fields.some((field) => field === undefined)
      ? undefined
      : sha256Hex(
          canonicalBytes([
            choice.inputs
              .map(({ bands: _bands, ...definition }) => definition)
              .sort((left, right) =>
                left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
              ),
            fields
              .filter((field) => field !== undefined)
              .sort((left, right) =>
                left.field < right.field ? -1 : left.field > right.field ? 1 : 0,
              ),
          ]),
        );
  }
  const newest = choices[0];
  if (newest === undefined) return abstain("insufficient-choices");
  const target = band(newest);
  // An unreproducible observation cannot safely be classified outside the target feature band.
  if (target === undefined || choices.some((choice) => band(choice) === undefined))
    return abstain("invalid-evidence");
  const window = choices
    .filter((choice) => band(choice) === target)
    .slice(0, policy.distillationWindow);
  const expected =
    newest.proposal === undefined ? undefined : sha256Hex(canonicalBytes(newest.proposal));
  if (
    expected === undefined ||
    window.some(
      (choice) =>
        choice.status !== "picked" ||
        choice.choice !== "compiled_routine" ||
        choice.proposal === undefined ||
        sha256Hex(canonicalBytes(choice.proposal)) !== expected ||
        sha256Hex(canonicalBytes([...choice.requiredCapabilities].sort())) !==
          sha256Hex(canonicalBytes([...newest.requiredCapabilities].sort())),
    )
  )
    return abstain("disagreement");
  // Older decisions from the same band could still disagree inside the policy window.
  if (window.length < policy.distillationWindow && input.hasOlderChoices)
    return abstain("incomplete-window");
  if (window.length < policy.distillationMinimumChoices) return abstain("insufficient-choices");
  const choiceEventIds = Object.freeze(window.map((choice) => choice.eventId));
  const identity = sha256Hex(
    canonicalBytes([input.scope, input.consolidationId, target, choiceEventIds]),
  );
  const sourceDocumentId = `document-distillation-${identity}`;
  const path = `skills/${identity}/SKILL.md`;
  const table = {
    schemaVersion: 1,
    inputs: newest.inputs.map((field) => {
      const observed = compiledPolicyBand(field, newest.inputManifest.values[field.name]);
      if (field.kind === "perceived")
        return { ...field, bands: [observed === "yes" ? ("yes" as const) : ("no" as const)] };
      if (field.kind === "belief-confidence")
        return { ...field, bands: field.bands.filter((allowed) => allowed === observed) };
      return { ...field, bands: field.bands.filter((allowed) => allowed === observed) };
    }),
    rules: [
      {
        when: newest.inputs.map((field) => ({
          field: field.name,
          band: compiledPolicyBand(field, newest.inputManifest.values[field.name]),
        })),
        proposal: newest.proposal,
      },
    ],
    fallback: "return-to-cognition",
  };
  const content = [
    "## Trigger",
    "Recorded wake feature band.",
    "## Preconditions",
    "All recorded inputs match.",
    "## Steps",
    "Propose the recorded routine action.",
    "## Capabilities",
    ...[...new Set(newest.requiredCapabilities)].sort().map((capability) => `- ${capability}`),
    "## Evidence",
    ...choiceEventIds.map((id) => `- decision-choice:${id}`),
    "## Confidence",
    "1.0",
    "## Owner and scope",
    JSON.stringify(input.scope.actorId),
    "## Safety class",
    "actor-write",
    "## Compiled policy",
    "```json",
    JSON.stringify(table),
    "```",
    "",
  ].join("\n");
  const compiled = compileSkillPolicy(
    {
      documentId: sourceDocumentId,
      path,
      version: 1,
      state: "active",
      sourceHash: sha256Hex(new TextEncoder().encode(content)),
      content,
    },
    input.grantedCapabilities,
  );
  if (compiled.status !== "compiled") return abstain("compiler-refused");
  return Object.freeze({
    status: "proposed",
    sourceDocumentId,
    path,
    content,
    choiceEventIds,
    compiled,
  });
}
