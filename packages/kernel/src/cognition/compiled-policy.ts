// package-export: *

import {
  type BoundPolicyEvaluation,
  type BoundPolicyOutcome,
  COMPILED_POLICY_EVALUATOR_VERSION,
  CONSOLIDATION_MAX_MANIFEST_ITEMS,
  type CompiledPolicyArtifact,
  type CompiledPolicyEvaluation,
  type CompiledPolicyField,
  type CompiledPolicyInputManifest,
  type CompiledPolicyOutcome,
  type CompiledPolicyProposal,
  type CompiledPolicyRule,
  ContractDecodeError,
  type DocumentVersionView,
  decodeOpaqueId,
  exactKeys,
  MAX_COMPILED_POLICY_ITEMS,
  MAX_DOCUMENT_OCTETS,
  type ObjectId,
  POLICY_FLAG_BANDS,
  POLICY_QUARTER_BANDS,
  POLICY_TARGET_ACTIONS,
  type PolicyBand,
  type PolicyCompileRefusal,
  type PolicyCompileResult,
  type PolicyEvaluationBinding,
  record,
  resolveDocumentPath,
  skillListItems,
  skillSections,
} from "@clockgrove/contracts";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";
import { UTILITY_FEATURE_SCALES, utilityFeatureBand } from "../systems/utility/features.js";

type SkillSource = Pick<
  DocumentVersionView,
  "documentId" | "path" | "version" | "state" | "sourceHash" | "content"
>;
type Compiled = Extract<PolicyCompileResult, { status: "compiled" }>;
const FIELD_NAME = /^[a-z][a-z0-9_-]{0,63}$/u;

class CompileRefusal extends Error {
  constructor(readonly code: PolicyCompileRefusal) {
    super(code);
  }
}

/** Parses only the fenced JSON table. Skill prose remains documentation. */
function policyTable(lines: readonly string[] | undefined): unknown {
  const text = lines?.join("\n").trim();
  if (!text?.startsWith("```json\n") || !text.endsWith("\n```"))
    throw new CompileRefusal("invalid_source");
  try {
    return JSON.parse(text.slice("```json\n".length, -"\n```".length));
  } catch {
    throw new CompileRefusal("invalid_source");
  }
}

function shape(
  value: unknown,
  keys: readonly string[],
  code: PolicyCompileRefusal,
): Record<string, unknown> {
  try {
    const row = record(value, "compiled policy");
    exactKeys(row, keys, [], "compiled policy");
    return row;
  } catch (error) {
    if (!(error instanceof ContractDecodeError)) throw error;
    throw new CompileRefusal(code);
  }
}

function bounded(value: unknown): readonly unknown[] {
  if (!Array.isArray(value) || value.length > MAX_COMPILED_POLICY_ITEMS)
    throw new CompileRefusal("unbounded_construct");
  return value;
}

function member<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return choices.some((choice) => choice === value);
}

function objectId(value: unknown, code: PolicyCompileRefusal): ObjectId {
  try {
    return decodeOpaqueId(value, "ObjectId");
  } catch (error) {
    if (!(error instanceof ContractDecodeError)) throw error;
    throw new CompileRefusal(code);
  }
}

function bands<T extends PolicyBand>(value: unknown, domain: readonly T[]): readonly T[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > domain.length)
    throw new CompileRefusal("invalid_input");
  const chosen = value.map((band: unknown) => {
    if (!member(band, domain)) throw new CompileRefusal("invalid_input");
    return band;
  });
  if (new Set(chosen).size !== chosen.length) throw new CompileRefusal("invalid_input");
  return Object.freeze(chosen.sort());
}

function policyField(value: unknown): CompiledPolicyField {
  const kind = (value as { kind?: unknown } | null)?.kind;
  const source =
    kind === "need" ? "feature" : kind === "perceived" ? "targetObjectId" : "beliefRef";
  const field = shape(value, ["name", "kind", "bands", source], "invalid_input");
  const { name } = field;
  if (typeof name !== "string" || !FIELD_NAME.test(name)) throw new CompileRefusal("invalid_input");
  switch (kind) {
    case "need": {
      const { feature } = field;
      if (typeof feature !== "string" || !Object.hasOwn(UTILITY_FEATURE_SCALES, feature))
        throw new CompileRefusal("invalid_input");
      const scale = UTILITY_FEATURE_SCALES[feature];
      if (scale?.level !== "actor" || scale.unit === "milliseconds")
        throw new CompileRefusal("invalid_input");
      return Object.freeze({
        name,
        kind,
        feature,
        bands: bands(field.bands, scale.unit === "flag" ? POLICY_FLAG_BANDS : POLICY_QUARTER_BANDS),
      });
    }
    case "perceived":
      return Object.freeze({
        name,
        kind,
        targetObjectId: objectId(field.targetObjectId, "invalid_input"),
        bands: bands(field.bands, POLICY_FLAG_BANDS),
      });
    case "belief-confidence": {
      const { beliefRef } = field;
      if (
        typeof beliefRef !== "string" ||
        !/^learned:belief:[0-9a-f]{64}@[1-9][0-9]*$/u.test(beliefRef)
      )
        throw new CompileRefusal("invalid_input");
      return Object.freeze({
        name,
        kind,
        beliefRef,
        bands: bands(field.bands, POLICY_QUARTER_BANDS),
      });
    }
    default:
      throw new CompileRefusal("invalid_input");
  }
}

function proposal(value: unknown): CompiledPolicyProposal {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === "stay") {
    shape(value, ["kind"], "output_refused");
    return Object.freeze({ kind });
  }
  if (!member(kind, POLICY_TARGET_ACTIONS)) throw new CompileRefusal("output_refused");
  const output = shape(value, ["kind", "targetObjectId"], "output_refused");
  return Object.freeze({ kind, targetObjectId: objectId(output.targetObjectId, "output_refused") });
}

function policyRule(
  value: unknown,
  fields: ReadonlyMap<string, CompiledPolicyField>,
): CompiledPolicyRule {
  const rule = shape(value, ["when", "proposal"], "unbounded_construct");
  const when = bounded(rule.when).map((item) => {
    const comparison = shape(item, ["field", "band"], "unbounded_construct");
    const field = typeof comparison.field === "string" ? fields.get(comparison.field) : undefined;
    if (field === undefined) throw new CompileRefusal("undeclared_input");
    if (!member(comparison.band, field.bands)) throw new CompileRefusal("invalid_input");
    return Object.freeze({ field: field.name, band: comparison.band });
  });
  if (when.length === 0 || new Set(when.map(({ field }) => field)).size !== when.length)
    throw new CompileRefusal("invalid_input");
  return Object.freeze({ when: Object.freeze(when), proposal: proposal(rule.proposal) });
}

/** Compiles an already governed, immutable skill version against its actor's granted capabilities. */
export function compileSkillPolicy(
  source: SkillSource,
  capabilities: readonly string[],
): PolicyCompileResult {
  const { content, documentId, path, version, sourceHash } = source;
  if (content.length > MAX_DOCUMENT_OCTETS)
    return { status: "refused", code: "artifact_too_large" };
  const bytes = new TextEncoder().encode(content);
  if (bytes.byteLength > MAX_DOCUMENT_OCTETS)
    return { status: "refused", code: "artifact_too_large" };
  if (
    source.state !== "active" ||
    resolveDocumentPath(path)?.kind !== "skill" ||
    documentId.length === 0 ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    sha256Hex(bytes) !== sourceHash
  )
    return { status: "refused", code: "invalid_source" };

  try {
    const sections = skillSections(content);
    const capabilitiesSection = sections.get("Capabilities");
    if (capabilitiesSection === undefined) throw new CompileRefusal("invalid_source");
    const held = new Set(capabilities);
    const requiredCapabilities = [...new Set(skillListItems(capabilitiesSection))].sort();
    if (requiredCapabilities.some((capability) => !held.has(capability)))
      throw new CompileRefusal("capability_not_granted");

    const table = shape(
      policyTable(sections.get("Compiled policy")),
      ["schemaVersion", "inputs", "rules", "fallback"],
      "unbounded_construct",
    );
    if (table.schemaVersion !== 1) throw new CompileRefusal("invalid_source");
    if (table.fallback !== "return-to-cognition") throw new CompileRefusal("output_refused");
    const inputs = bounded(table.inputs).map(policyField);
    const fields = new Map(inputs.map((field) => [field.name, field]));
    if (fields.size !== inputs.length) throw new CompileRefusal("invalid_input");
    const rules = bounded(table.rules).map((rule) => policyRule(rule, fields));
    const decisionChoiceEventIds = skillListItems(sections.get("Evidence") ?? [])
      .filter((item) => item.startsWith("decision-choice:"))
      .map((item) => item.slice("decision-choice:".length));
    if (
      decisionChoiceEventIds.length > CONSOLIDATION_MAX_MANIFEST_ITEMS ||
      new Set(decisionChoiceEventIds).size !== decisionChoiceEventIds.length ||
      decisionChoiceEventIds.some((id) => id.length === 0 || /\s/u.test(id))
    )
      throw new CompileRefusal("invalid_source");
    const artifact: CompiledPolicyArtifact = Object.freeze({
      schemaVersion: 1,
      source: Object.freeze({ documentId, path, version, sourceHash }),
      requiredCapabilities: Object.freeze(requiredCapabilities),
      inputs: Object.freeze(inputs),
      rules: Object.freeze(rules),
      fallback: table.fallback,
      ...(decisionChoiceEventIds.length === 0
        ? {}
        : { decisionChoiceEventIds: Object.freeze(decisionChoiceEventIds) }),
    });
    const encoded = canonicalBytes(artifact);
    if (encoded.byteLength > MAX_DOCUMENT_OCTETS) throw new CompileRefusal("artifact_too_large");
    return Object.freeze({ status: "compiled", artifactHash: sha256Hex(encoded), artifact });
  } catch (error) {
    if (!(error instanceof CompileRefusal)) throw error;
    return { status: "refused", code: error.code };
  }
}

/** Returns the evaluator band for one validated field and recorded fixed-point value. */
export function compiledPolicyBand(
  field: CompiledPolicyField,
  value: number | boolean | undefined,
): PolicyBand | undefined {
  if (field.kind === "perceived")
    return typeof value === "boolean" ? (value ? "yes" : "no") : undefined;
  const feature = field.kind === "need" ? field.feature : "expectation";
  const scale = UTILITY_FEATURE_SCALES[feature];
  if (scale?.unit === "flag")
    return typeof value === "boolean" ? (value ? "yes" : "no") : undefined;
  if (scale?.unit !== "basis-points" || typeof value !== "number" || !Number.isSafeInteger(value))
    return undefined;
  const numeric = BigInt(value);
  const band =
    numeric < scale.min || numeric > scale.max ? undefined : utilityFeatureBand(feature, numeric);
  return member(band, POLICY_QUARTER_BANDS) ? band : undefined;
}

const NOVEL = Object.freeze({ status: "abstained", reason: "novel" } as const);

/** Copies the caller's recorded values into a bounded, canonical manifest. */
export function freezeCompiledPolicyInputs(
  values: CompiledPolicyInputManifest["values"],
): CompiledPolicyInputManifest {
  const entries = Object.entries(values);
  if (
    entries.length > MAX_COMPILED_POLICY_ITEMS ||
    entries.some(
      ([name, value]) =>
        !FIELD_NAME.test(name) ||
        (typeof value !== "boolean" && (!Number.isSafeInteger(value) || Object.is(value, -0))),
    )
  )
    throw new TypeError(
      "compiled policy inputs require at most 32 named boolean or fixed-point values",
    );
  return Object.freeze({
    schemaVersion: 1,
    values: Object.freeze(Object.fromEntries(entries)),
  }) as CompiledPolicyInputManifest;
}

function decide(
  artifact: CompiledPolicyArtifact,
  manifest: CompiledPolicyInputManifest,
): CompiledPolicyOutcome {
  const { values } = manifest;
  if (Object.keys(values).length !== artifact.inputs.length) return NOVEL;
  const actual = new Map<string, PolicyBand>();
  for (const field of artifact.inputs) {
    if (!Object.hasOwn(values, field.name)) return NOVEL;
    const band = compiledPolicyBand(field, values[field.name]);
    if (!member(band, field.bands)) return NOVEL;
    actual.set(field.name, band);
  }
  const ruleIndex = artifact.rules.findIndex(({ when }) =>
    when.every(({ field, band }) => actual.get(field) === band),
  );
  const rule = artifact.rules[ruleIndex];
  return rule === undefined
    ? NOVEL
    : Object.freeze({ status: "proposed", ruleIndex, proposal: rule.proposal });
}

/** Model-free evaluation of one compiled artifact and one typed situation. */
export function evaluateCompiledPolicy(
  compiled: Compiled,
  manifest: CompiledPolicyInputManifest,
): CompiledPolicyEvaluation {
  const { artifact, artifactHash } = compiled;
  const evaluatorVersion = COMPILED_POLICY_EVALUATOR_VERSION;
  const inputManifestHash = sha256Hex(canonicalBytes(manifest));
  return Object.freeze({
    schemaVersion: 1,
    evaluatorVersion,
    artifactHash,
    inputManifestHash,
    outcome: decide(artifact, manifest),
    resultHash: sha256Hex(canonicalBytes([artifactHash, inputManifestHash, evaluatorVersion])),
  });
}

/** Binding state is resolved by the authorized caller before deterministic evaluation. */
export function evaluateBoundPolicy(
  compiled: Compiled,
  binding: PolicyEvaluationBinding,
  manifest: CompiledPolicyInputManifest,
): BoundPolicyEvaluation {
  if (binding.artifactHash !== compiled.artifactHash)
    throw new TypeError("Binding artifact does not match compiled policy");
  const retainedBinding = Object.freeze({
    bindingId: binding.bindingId,
    adoptionOrdinal: binding.adoptionOrdinal,
    artifactHash: binding.artifactHash,
    status: binding.status,
  });
  const inputManifest = freezeCompiledPolicyInputs(manifest.values);
  const evaluation = {
    schemaVersion: 1,
    artifactHash: compiled.artifactHash,
    inputManifestHash: sha256Hex(canonicalBytes(inputManifest)),
    evaluatorVersion: COMPILED_POLICY_EVALUATOR_VERSION,
  } as const;
  const outcome: BoundPolicyOutcome =
    binding.status === "stale"
      ? { status: "invalidated", reason: "stale" }
      : binding.status === "expired" || binding.status === "retired"
        ? { status: "abstained", reason: binding.status }
        : activeOutcome();
  function activeOutcome(): BoundPolicyOutcome {
    const { outcome } = evaluateCompiledPolicy(compiled, inputManifest);
    return outcome.status === "proposed" ? { ...outcome, status: "evaluated" } : outcome;
  }
  return Object.freeze({
    ...evaluation,
    binding: retainedBinding,
    inputManifest,
    outcome: Object.freeze(outcome),
    resultHash: sha256Hex(
      canonicalBytes([
        evaluation.artifactHash,
        evaluation.inputManifestHash,
        evaluation.evaluatorVersion,
        retainedBinding,
        outcome,
      ]),
    ),
  });
}
