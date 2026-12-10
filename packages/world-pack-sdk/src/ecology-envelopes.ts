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
    [],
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
  return Object.freeze({
    type: ECOLOGY_ENVELOPE_POLICY_TYPE,
    schemaVersion: 1,
    windowMs,
    measures: Object.freeze(Object.fromEntries(entries)) as EcologyEnvelopePolicy["measures"],
  });
}
