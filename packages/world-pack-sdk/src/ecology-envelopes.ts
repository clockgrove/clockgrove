import { isRuleId } from "@clockgrove/domain";
import { fail, readTogether } from "./errors.js";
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
  return readTogether<EcologyEnvelopePolicy>((attempt, report) => {
    const code = "INVALID_POLICY";
    const needed = ["type", "schemaVersion", "windowMs", "measures"];
    const policy = exact(value, needed, ["controls"], path, code, report);
    if (policy.type !== ECOLOGY_ENVELOPE_POLICY_TYPE)
      report(code, `${path}.type`, "expected ecology envelope policy type");
    if (policy.schemaVersion !== 1)
      report(code, `${path}.schemaVersion`, "expected ecology envelope schema version 1");
    const windowMs = attempt(() => nonNegativeInteger(policy.windowMs, `${path}.windowMs`, code));
    if (windowMs === 0)
      report(code, `${path}.windowMs`, "expected positive simulation milliseconds");
    const readBounds = (value: unknown, loc: string, ratio: boolean) =>
      readTogether<EcologyEnvelopeBounds>((attempt, report) => {
        const bounds = exact(value, ["min", "max"], [], loc, code, report);
        const min = attempt(() => nonNegativeInteger(bounds.min, `${loc}.min`, code));
        const max = attempt(() => nonNegativeInteger(bounds.max, `${loc}.max`, code));
        if (min !== undefined && max !== undefined && min > max)
          report(code, `${loc}.max`, "maximum must be at least minimum");
        // Ratios use the same integer basis-point representation as needs and other pack policies.
        if (ratio && max !== undefined && max > 10000)
          report(code, `${loc}.max`, "basis points must be at most 10000");
        return Object.freeze({ min, max });
      });
    const measures = attempt(() =>
      readTogether<EcologyEnvelopePolicy["measures"]>((attempt, report) => {
        const at = `${path}.measures`;
        const raw = exact(policy.measures, ECOLOGY_ENVELOPE_MEASURES, [], at, code, report);
        const entries = ECOLOGY_ENVELOPE_MEASURES.map((measure) => {
          const ratio = measure === "averageUnmetNeeds" || measure === "shelterUse";
          return [measure, attempt(() => readBounds(raw[measure], `${at}.${measure}`, ratio))];
        });
        return Object.freeze(Object.fromEntries(entries)) as EcologyEnvelopePolicy["measures"];
      }),
    );
    const readControls = () =>
      readTogether<NonNullable<EcologyEnvelopePolicy["controls"]>>((_, report) => {
        const at = `${path}.controls`;
        const raw = exact(policy.controls, [], ECOLOGY_ENVELOPE_MEASURES, at, code, report);
        const parsed: Partial<Record<EcologyEnvelopeMeasure, string>> = {};
        for (const measure of ECOLOGY_ENVELOPE_MEASURES) {
          if (!Object.hasOwn(raw, measure)) continue;
          const ruleId = raw[measure];
          if (isRuleId(ruleId)) parsed[measure] = ruleId;
          else report(code, `${at}.${measure}`, "expected a namespaced rule ID");
        }
        return Object.freeze(parsed);
      });
    const controls = policy.controls === undefined ? undefined : attempt(readControls);
    return Object.freeze({
      ...(controls && { controls }),
      type: ECOLOGY_ENVELOPE_POLICY_TYPE,
      schemaVersion: 1 as const,
      windowMs,
      measures,
    });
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
