import { isRuleId } from "@clockgrove/domain";
import { fail } from "./errors.js";
import { exact, nonNegativeInteger } from "./validation/shape.js";

export const ECOLOGY_ENVELOPE_POLICY_TYPE = "clockgrove.ecology-envelope-policy";
/** The eight measures in Wave 8 §7.3; every declaration covers the complete set. */
export const ECOLOGY_ENVELOPE_MEASURES = Object.freeze([
  "population",
  "foodAvailability",
  "averageUnmetNeeds",
  "shelterUse",
  "eventVolume",
  "modelCalls",
  "dormantActivations",
  "storageGrowth",
] as const);
export type EcologyEnvelopeMeasure = (typeof ECOLOGY_ENVELOPE_MEASURES)[number];

/** Inclusive bounds in the measure's documented units. */
export interface EcologyEnvelopeBounds {
  readonly min: number;
  readonly max: number;
}

/** An immutable pack declaration, not an instruction to mutate resources. */
export interface EcologyEnvelopePolicy {
  readonly type: typeof ECOLOGY_ENVELOPE_POLICY_TYPE;
  readonly schemaVersion: 1;
  readonly windowMs: number;
  readonly controls?: Readonly<Partial<Record<EcologyEnvelopeMeasure, string>>>;
  readonly measures: Readonly<Record<EcologyEnvelopeMeasure, EcologyEnvelopeBounds>>;
}

/** Validate an ecology envelope resource, preserving the caller's resource path in refusals. */
export function parseEcologyEnvelopePolicy(
  value: unknown,
  path = "ecologyEnvelopePolicy",
): EcologyEnvelopePolicy {
  const policy = exact(
    value,
    ["type", "schemaVersion", "windowMs", "measures"],
    ["controls"],
    path,
    "INVALID_POLICY",
  );
  if (policy.type !== ECOLOGY_ENVELOPE_POLICY_TYPE)
    fail("INVALID_POLICY", `${path}.type`, "expected ecology envelope policy type");
  if (policy.schemaVersion !== 1)
    fail("INVALID_POLICY", `${path}.schemaVersion`, "expected ecology envelope schema version 1");
  const windowMs = nonNegativeInteger(policy.windowMs, `${path}.windowMs`, "INVALID_POLICY");
  if (windowMs === 0)
    fail("INVALID_POLICY", `${path}.windowMs`, "expected positive simulation milliseconds");
  const raw = exact(
    policy.measures,
    ECOLOGY_ENVELOPE_MEASURES,
    [],
    `${path}.measures`,
    "INVALID_POLICY",
  );
  const entries = ECOLOGY_ENVELOPE_MEASURES.map((measure) => {
    const loc = `${path}.measures.${measure}`;
    const bounds = exact(raw[measure], ["min", "max"], [], loc, "INVALID_POLICY");
    const min = nonNegativeInteger(bounds.min, `${loc}.min`, "INVALID_POLICY");
    const max = nonNegativeInteger(bounds.max, `${loc}.max`, "INVALID_POLICY");
    if (min > max) fail("INVALID_POLICY", `${loc}.max`, "maximum must be at least minimum");
    // Ratios use the same integer basis-point representation as needs and other pack policies.
    if ((measure === "averageUnmetNeeds" || measure === "shelterUse") && max > 10000)
      fail("INVALID_POLICY", `${loc}.max`, "basis points must be at most 10000");
    return [measure, Object.freeze({ min, max })] as const;
  });
  let controls: EcologyEnvelopePolicy["controls"];
  if (policy.controls !== undefined) {
    const rawControls = exact(
      policy.controls,
      [],
      ECOLOGY_ENVELOPE_MEASURES,
      `${path}.controls`,
      "INVALID_POLICY",
    );
    const parsed: Partial<Record<EcologyEnvelopeMeasure, string>> = {};
    for (const measure of ECOLOGY_ENVELOPE_MEASURES) {
      if (!Object.hasOwn(rawControls, measure)) continue;
      const ruleId = rawControls[measure];
      if (!isRuleId(ruleId))
        fail("INVALID_POLICY", `${path}.controls.${measure}`, "expected a namespaced rule ID");
      parsed[measure] = ruleId;
    }
    controls = Object.freeze(parsed);
  }
  return Object.freeze({
    ...(controls === undefined ? {} : { controls }),
    type: ECOLOGY_ENVELOPE_POLICY_TYPE,
    schemaVersion: 1,
    windowMs,
    measures: Object.freeze(Object.fromEntries(entries)) as EcologyEnvelopePolicy["measures"],
  });
}

export interface EcologyEnvelopeViolation {
  readonly measure: EcologyEnvelopeMeasure;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly control: "undeclared" | "disabled" | "proposed";
  readonly ruleId?: string;
}

export interface EcologyEnvelopeEvaluation {
  readonly status: "inside" | "outside";
  readonly violations: readonly EcologyEnvelopeViolation[];
  readonly commands: readonly {
    readonly type: "DisableRule";
    readonly payload: { readonly schemaVersion: 1; readonly ruleId: string };
  }[];
}

/** Evaluate one complete pack window; the host owns measurements, authority and dispatch. */
export function evaluateEcologyEnvelopes(
  declaration: unknown,
  measurements: Readonly<Record<EcologyEnvelopeMeasure, number>>,
  disabledRuleIds: readonly string[] = [],
): EcologyEnvelopeEvaluation {
  const policy = parseEcologyEnvelopePolicy(declaration);
  const values = exact(
    measurements,
    ECOLOGY_ENVELOPE_MEASURES,
    [],
    "measurements",
    "INVALID_POLICY",
  );
  const disabled = new Set(disabledRuleIds);
  for (const ruleId of disabled) {
    if (!isRuleId(ruleId))
      fail("INVALID_POLICY", "disabledRuleIds", "expected namespaced rule IDs");
  }
  const violations: EcologyEnvelopeViolation[] = [];
  const commands: EcologyEnvelopeEvaluation["commands"][number][] = [];
  const proposed = new Set<string>();
  for (const measure of ECOLOGY_ENVELOPE_MEASURES) {
    const value = nonNegativeInteger(values[measure], `measurements.${measure}`, "INVALID_POLICY");
    if ((measure === "averageUnmetNeeds" || measure === "shelterUse") && value > 10000)
      fail("INVALID_POLICY", `measurements.${measure}`, "basis points must be at most 10000");
    const { min, max } = policy.measures[measure];
    if (value >= min && value <= max) continue;
    const ruleId = policy.controls?.[measure];
    const control =
      ruleId === undefined ? "undeclared" : disabled.has(ruleId) ? "disabled" : "proposed";
    violations.push(
      Object.freeze({
        measure,
        value,
        min,
        max,
        control,
        ...(ruleId === undefined ? {} : { ruleId }),
      }),
    );
    if (control === "proposed" && ruleId !== undefined && !proposed.has(ruleId)) {
      proposed.add(ruleId);
      commands.push(
        Object.freeze({
          type: "DisableRule",
          payload: Object.freeze({ schemaVersion: 1, ruleId }),
        }),
      );
    }
  }
  return Object.freeze({
    status: violations.length === 0 ? "inside" : "outside",
    violations: Object.freeze(violations),
    commands: Object.freeze(commands),
  });
}
