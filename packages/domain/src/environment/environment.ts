import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { type Attempt, stopAtFirst, together } from "../faults.js";
import type { SurfaceRainSettlement } from "../surface.js";

/** Versioned, optional world-behavior policy record; both cycles are anchored at simulation time 0. */
export interface EnvironmentPhase {
  /** Pack data, unique within the policy. */
  readonly name: string;
  /** Offset within the day in simulation milliseconds; the first phase starts at 0. */
  readonly startMs: bigint;
  readonly lightBand: string;
  readonly drying?: boolean;
  readonly morning?: boolean;
}

export interface EnvironmentWeatherSegment {
  readonly durationMs: bigint;
  /** Basis points, 0..10000. */
  readonly rainIntensity?: number;
  readonly temperatureBand: string;
  readonly chills?: "cold" | "freezing";
}

export interface EnvironmentPolicy {
  readonly schemaVersion: 1;
  readonly dayLengthMs?: bigint;
  readonly phases?: readonly EnvironmentPhase[];
  readonly weatherSegments?: readonly EnvironmentWeatherSegment[];
  /** Basis points 1..10000: wetness at or above this value is `wet`. */
  readonly wetThreshold?: number;
  /** Basis points 1..10000: wetness at or above this value is `uncomfortable`. */
  readonly discomfortThreshold?: number;
  /**
   * Basis points 1..10000: wetness at or above this value forces a routine actor to seek shelter
   * before anything else. Absent means 9000; 10000 fires only at full saturation.
   */
  readonly shelterReflexThreshold?: number;
}

/** Present on `WorldState` exactly when the policy has an `environment`. */
export interface EnvironmentState {
  readonly phase: string;
  readonly lightBand: string;
  readonly nextPhaseBoundary: SimTimeMs;
  readonly segmentIndex: number;
  readonly temperatureBand: string;
  readonly nextWeatherBoundary: SimTimeMs;
}

export type RainChange = "began" | "ended" | "changed" | "unchanged";
export type ExposureThreshold = "wet" | "uncomfortable";
export type ExposureDirection = "entered" | "left";

export type EnvironmentEventData =
  | Readonly<{
      type: "environment.phase-changed";
      payload: Readonly<{ phase: string; lightBand: string; nextPhaseBoundary: SimTimeMs }>;
    }>
  | Readonly<{
      type: "weather.transitioned";
      payload: Readonly<{
        segmentIndex: number;
        rainIntensity: number;
        temperatureBand: string;
        nextWeatherBoundary: SimTimeMs;
        rainChange: RainChange;
        /** Rain-driven surfaces settled as a held rain ends; present only when non-empty. */
        surfaces?: readonly SurfaceRainSettlement[];
      }>;
    }>
  | Readonly<{
      type: "exposure.threshold-crossed";
      payload: Readonly<{
        objectId: ObjectId;
        threshold: ExposureThreshold;
        direction: ExposureDirection;
        wetness: number;
      }>;
    }>;

export const ENVIRONMENT_POLICY_VERSION = 1;
export const MAX_ENVIRONMENT_ENTRIES = 64;
/** Day length and segment durations stay far below the signed-64-bit simulation-time ceiling. */
export const MAX_ENVIRONMENT_DURATION_MS = 1n << 53n;
const MAX_BOUNDARY = 1n << 64n;

/** Validation failure whose `path` is the full canonical path (`policy.environment...` or `state.environment...`). */
export class EnvironmentValidationError extends DomainValidationError {
  /** The stable `name@version` of the rule refused, when the refusal has one (a declared budget). */
  readonly check: string | undefined;
  constructor(path: string, message: string, check?: string) {
    super(path, message);
    this.name = "EnvironmentValidationError";
    this.check = check;
  }
}

function fail(path: string, message: string): never {
  throw new EnvironmentValidationError(path, message);
}

function exactObject(
  value: unknown,
  keys: readonly string[],
  path: string,
  optional: readonly string[] = [],
  attempt: Attempt = stopAtFirst,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return fail(path, "expected an object");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    return fail(path, "expected a plain object");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string" || !(keys.includes(key) || optional.includes(key))) {
      attempt(() => fail(`${path}.${String(key)}`, "unknown field"));
      continue;
    }
    const descriptor = descriptors[key]!;
    if (!("value" in descriptor)) return fail(`${path}.${key}`, "accessors are not data");
    if (descriptor.value === undefined)
      attempt(() => fail(`${path}.${key}`, "undefined is not data"));
  }
  for (const key of keys)
    if (!Object.hasOwn(descriptors, key)) attempt(() => fail(`${path}.${key}`, "missing field"));
  return value as Record<string, unknown>;
}

function name(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value
  )
    return fail(
      path,
      "expected a nonempty name of at most 512 characters without outer whitespace",
    );
  return value;
}

function basisPoints(value: unknown, path: string, minimum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < minimum ||
    value > 10_000
  )
    return fail(path, `expected integer basis points from ${minimum} through 10000`);
  return value;
}

function duration(value: unknown, path: string): bigint {
  if (typeof value !== "bigint" || value <= 0n || value > MAX_ENVIRONMENT_DURATION_MS)
    return fail(path, "expected a positive bigint duration within range");
  return value;
}

function entries(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
    return fail(path, "expected an array");
  if (Reflect.ownKeys(value).length !== value.length + 1)
    return fail(path, "expected a dense array");
  if (value.length < 1 || value.length > MAX_ENVIRONMENT_ENTRIES)
    return fail(path, "expected 1 to 64 entries");
  return value as readonly unknown[];
}

/** Validates an untrusted environment policy record; throws `EnvironmentValidationError`. */
export function validateEnvironmentPolicy(
  value: unknown,
  path = "policy.environment",
): asserts value is EnvironmentPolicy {
  together<void>((attempt) => checkPolicy(value, path, attempt));
}

export const ENVIRONMENT_OPTIONS = [
  "dayLengthMs",
  "phases",
  "weatherSegments",
  "wetThreshold",
  "discomfortThreshold",
  "shelterReflexThreshold",
] as const;

function checkPolicy(value: unknown, path: string, attempt: Attempt): void {
  const root = exactObject(value, ["schemaVersion"], path, ENVIRONMENT_OPTIONS, attempt);
  if (root.schemaVersion !== ENVIRONMENT_POLICY_VERSION)
    attempt(() => fail(`${path}.schemaVersion`, "unsupported environment schema version"));
  const hasDay = root.dayLengthMs !== undefined || root.phases !== undefined;
  const dayLength = !hasDay
    ? undefined
    : attempt(() => duration(root.dayLengthMs, `${path}.dayLengthMs`));
  const phases = !hasDay ? [] : (attempt(() => entries(root.phases, `${path}.phases`)) ?? []);
  const names = new Set<string>();
  let morning = false;
  let previous = -1n;
  for (const [index, entry] of phases.entries())
    attempt(() => {
      const at = `${path}.phases[${index}]`;
      const phase = exactObject(
        entry,
        ["name", "startMs", "lightBand"],
        at,
        ["drying", "morning"],
        attempt,
      );
      for (const key of ["drying", "morning"])
        if (phase[key] !== undefined && typeof phase[key] !== "boolean")
          attempt(() => fail(`${at}.${key}`, "expected a boolean"));
      if (phase.morning === true) {
        if (morning) attempt(() => fail(`${at}.morning`, "only one phase may mark morning"));
        morning = true;
      }
      const phaseName = attempt(() => name(phase.name, `${at}.name`));
      if (phaseName !== undefined && names.has(phaseName))
        attempt(() => fail(`${at}.name`, "phase names must be unique"));
      if (phaseName !== undefined) names.add(phaseName);
      attempt(() => name(phase.lightBand, `${at}.lightBand`));
      const start = phase.startMs;
      if (
        typeof start !== "bigint" ||
        start < 0n ||
        (dayLength !== undefined && start >= dayLength)
      )
        return fail(`${at}.startMs`, "expected a bigint start offset below the day length");
      const before = previous;
      previous = start;
      if (index === 0 && start !== 0n) fail(`${at}.startMs`, "the first phase must start at 0");
      if (start <= before) fail(`${at}.startMs`, "phase starts must strictly increase");
    });
  const segments =
    root.weatherSegments === undefined
      ? []
      : (attempt(() => entries(root.weatherSegments, `${path}.weatherSegments`)) ?? []);
  for (const [index, entry] of segments.entries())
    attempt(() => {
      const at = `${path}.weatherSegments[${index}]`;
      const fields = ["durationMs", "temperatureBand"];
      const segment = exactObject(entry, fields, at, ["rainIntensity", "chills"], attempt);
      if (
        segment.chills !== undefined &&
        segment.chills !== "cold" &&
        segment.chills !== "freezing"
      )
        attempt(() => fail(`${at}.chills`, "expected cold or freezing"));
      attempt(() => duration(segment.durationMs, `${at}.durationMs`));
      if (Object.hasOwn(segment, "rainIntensity"))
        attempt(() => basisPoints(segment.rainIntensity, `${at}.rainIntensity`, 0));
      attempt(() => name(segment.temperatureBand, `${at}.temperatureBand`));
    });
  const threshold = (key: string) => attempt(() => basisPoints(root[key], `${path}.${key}`, 1));
  if (Object.hasOwn(root, "wetThreshold") || Object.hasOwn(root, "discomfortThreshold")) {
    threshold("wetThreshold");
    threshold("discomfortThreshold");
  }
  if (Object.hasOwn(root, "shelterReflexThreshold")) threshold("shelterReflexThreshold");
}

/** Wetness in basis points at which growth and exposure count an object as wet. */
export function wetThreshold(environment: Pick<EnvironmentPolicy, "wetThreshold">): number {
  return environment.wetThreshold ?? 3000;
}

/** Wetness in basis points at which exposure causes discomfort. */
export function discomfortThreshold(
  environment: Pick<EnvironmentPolicy, "discomfortThreshold">,
): number {
  return environment.discomfortThreshold ?? 6000;
}

const DEFAULT_SHELTER_REFLEX_THRESHOLD = 9000n;

/** The wetness at which an actor drops everything to seek shelter; 9000 when the pack declares none. */
export function shelterReflexThreshold(environment: EnvironmentPolicy | undefined): bigint {
  const declared = environment?.shelterReflexThreshold;
  return declared === undefined ? DEFAULT_SHELTER_REFLEX_THRESHOLD : BigInt(declared);
}

/** Validates an untrusted environment state record; throws `EnvironmentValidationError`. */
export function validateEnvironmentState(
  value: unknown,
  path = "state.environment",
): asserts value is EnvironmentState {
  const root = exactObject(
    value,
    [
      "phase",
      "lightBand",
      "nextPhaseBoundary",
      "segmentIndex",
      "temperatureBand",
      "nextWeatherBoundary",
    ],
    path,
  );
  name(root.phase, `${path}.phase`);
  name(root.lightBand, `${path}.lightBand`);
  name(root.temperatureBand, `${path}.temperatureBand`);
  for (const key of ["nextPhaseBoundary", "nextWeatherBoundary"] as const) {
    const time = root[key];
    if (typeof time !== "bigint" || time < 1n || time > MAX_BOUNDARY)
      fail(`${path}.${key}`, "expected a positive bigint boundary time");
  }
  const index = root.segmentIndex;
  if (
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    Object.is(index, -0) ||
    index < 0 ||
    index >= MAX_ENVIRONMENT_ENTRIES
  )
    fail(`${path}.segmentIndex`, "expected a segment index from 0 through 63");
}

// Missing cycles keep the state shape but never reach a boundary within simulation time.
const INACTIVE_BOUNDARY = MAX_BOUNDARY as SimTimeMs;

/** The record the policy derives at simulation time `time` (both cycles anchored at 0). */
export function deriveEnvironmentState(policy: EnvironmentPolicy, time: bigint): EnvironmentState {
  const { phases, dayLengthMs, weatherSegments } = policy;
  let phase: EnvironmentPhase | undefined;
  let nextPhaseBoundary = INACTIVE_BOUNDARY;
  if (phases && dayLengthMs) {
    const offset = time % dayLengthMs;
    const next = phases.findIndex((entry) => entry.startMs > offset);
    phase = phases[(next < 0 ? phases.length : next) - 1];
    nextPhaseBoundary = (time - offset + (phases[next]?.startMs ?? dayLengthMs)) as SimTimeMs;
  }
  let segmentIndex = 0;
  let nextWeatherBoundary = INACTIVE_BOUNDARY;
  if (weatherSegments) {
    const cycle = weatherSegments.reduce((total, segment) => total + segment.durationMs, 0n);
    let end = time - (time % cycle);
    for (const [index, segment] of weatherSegments.entries()) {
      end += segment.durationMs;
      if (time < end) {
        segmentIndex = index;
        nextWeatherBoundary = end as SimTimeMs;
        break;
      }
    }
  }
  return Object.freeze({
    phase: phase?.name ?? "none",
    lightBand: phase?.lightBand ?? "none",
    nextPhaseBoundary,
    segmentIndex,
    temperatureBand: weatherSegments?.[segmentIndex]?.temperatureBand ?? "none",
    nextWeatherBoundary,
  });
}

/** Classifies a rain change from the intensity in force to the intensity the segment authors. */
export function classifyRainChange(before: number, after: number): RainChange {
  if (before === after) return "unchanged";
  if (before === 0) return "began";
  if (after === 0) return "ended";
  return "changed";
}

/**
 * Returns the offending canonical path when the state record and the policy disagree at the
 * state's simulation time, or `undefined` when they agree. A policy without `environment`
 * requires a state without one, and vice versa.
 */
export function environmentDisagreement(
  policy: Readonly<{ environment?: EnvironmentPolicy }>,
  state: Readonly<{ simulationTime: SimTimeMs; environment?: EnvironmentState }>,
): string | undefined {
  const declared = policy.environment;
  const record = state.environment;
  if (declared === undefined) return record === undefined ? undefined : "state.environment";
  if (record === undefined) return "state.environment";
  const derived = deriveEnvironmentState(declared, state.simulationTime);
  for (const key of [
    "phase",
    "lightBand",
    "nextPhaseBoundary",
    "segmentIndex",
    "temperatureBand",
    "nextWeatherBoundary",
  ] as const)
    if (record[key] !== derived[key]) return `state.environment.${key}`;
  return undefined;
}
