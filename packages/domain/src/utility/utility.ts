import { decodeOpaqueId, type ObjectId, type SimTimeMs } from "@clockgrove/contracts";
import { type ActivityCondition, activityConditionSchema } from "../activity-condition.js";
import { THING_WANTS, type ThingWant } from "../belief-acts.js";
import { findEntity } from "../entity-list.js";
import { EnvironmentValidationError } from "../environment/environment.js";
import { type Attempt, stopAtFirst, together } from "../faults.js";
import { isIntrinsicAction } from "../intrinsic-action.js";
import { LIFECYCLE_MAX_KINDS, LIFECYCLE_MAX_STAGES } from "../lifecycle/lifecycle.js";
import { FIXED_POINT_LIMIT } from "../spatial/parse.js";
import type { WellbeingPolicy } from "../wellbeing/wellbeing.js";
import type { WorkPolicy } from "../work.js";
import type { WorldEntity } from "../world.js";

export const UTILITY_POLICY_VERSION = 1;
export const UTILITY_SCORER = "clockgrove.routine-utility";
export const UTILITY_SCORER_VERSION = 1;
export const SCRIPTED_COGNITION_VERSION = 1;
export const SCRIPTED_REF_PREFIX = "scripted:";
export const MAX_SCRIPTED_ENTRIES = 64;
export const LEARNED_COGNITION_VERSION = 1;
export const LEARNED_REF_PREFIX = "learned:";
/** The only admitted ambiguity declaration version. */
export const AMBIGUITY_DECLARATION_VERSION = 2;
/** The closed set of ambiguity conditions, in their canonical (sorted) order. */
export const AMBIGUITY_CONDITION_KINDS = Object.freeze([
  "score-margin",
  "unperceived-target",
] as const);
export const DECISION_POINTS_VERSION = 1;
export const MAX_DECISION_POINTS = 8;
export const MAX_DECISION_POINT_FEATURES = 16;
/** The closed set of decision-point triggers. */
export const DECISION_TRIGGER_KINDS = Object.freeze([
  "declared-ambiguity",
  "score-margin",
] as const);
const DECISION_POINT_ID = /^[a-z][a-z0-9.-]{0,63}$/;
const DECISION_MODEL_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const DECISION_FEATURE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const MAX_SIM_TIME = (1n << 63n) - 1n;

export type AmbiguityConditionKind = (typeof AMBIGUITY_CONDITION_KINDS)[number];

/**
 * One ambiguity condition. `score-margin` holds when `best - second <= best * maxMarginBp /
 * 10000`: the margin is basis points (0..10000) of the best candidate's score, so the same
 * near-tie holds at any need level, and `maxMarginBp: 0` holds on exact ties only.
 * `unperceived-target` (novelty) holds only when the actor has no evidence about the selected
 * seek's target: its `perceived`, `remembered` and `expectation` features are all zero, scripted
 * and learned entries alike. A remembered or believed target out of view, such as the actor's own
 * den, is not novel.
 */
export type AmbiguityCondition =
  | Readonly<{ kind: "score-margin"; maxMarginBp: number }>
  | Readonly<{ kind: "unperceived-target" }>;

/** Versioned, bounded declaration of the routine choices a later planner may take up. */
export type AmbiguityDeclaration = Readonly<{
  schemaVersion: 2;
  /** One condition per kind at most, sorted by kind. */
  conditions: readonly AmbiguityCondition[];
}>;

/**
 * When a decision point fires on a planning request: `score-margin` when the request's margin is
 * within `maxMargin`; `declared-ambiguity` on any request the ambiguity declaration raised.
 */
export type DecisionTrigger =
  | Readonly<{ kind: "score-margin"; maxMargin: bigint }>
  | Readonly<{ kind: "declared-ambiguity" }>;

/**
 * One decision-model decision point (the decision ladder's fourth tier). It runs in shadow mode
 * only: the model picks among the kernel's own valid candidates beside the utility choice and
 * never changes it. `fallback` is the deterministic choice taken whenever the model abstains.
 */
export interface DecisionPointDeclaration {
  readonly id: string;
  readonly trigger: DecisionTrigger;
  /** Omitted means every actor; supplied selectors match by actor id OR archetype. */
  readonly scope?: Readonly<{
    actorIds?: readonly string[];
    archetypes?: readonly string[];
  }>;
  /** Always the kernel's valid (eligible) candidate set; the model never adds an option. */
  readonly candidates: "kernel-valid";
  /** Whose repeats share a signature: the actor itself, or every actor of its archetype. */
  readonly signatureScope: "actor" | "archetype";
  /**
   * Top-two score gap buckets for the repeat signature: a gap up to `noneMax` is `none`, up to
   * `smallMax` is `small`, anything wider is `large`.
   */
  readonly marginBuckets: Readonly<{ noneMax: bigint; smallMax: bigint }>;
  /** Feature names shown to the model, sorted and unique. */
  readonly features: readonly string[];
  /** A configured model alias; the model behind it is configuration, never code. */
  readonly modelAlias: string;
  /** Basis points, 0..10000: a pick below it abstains to the fallback. */
  readonly confidenceThreshold: number;
  /** Per run: at most `maxCalls` model calls and `maxMicrousd` of spend. */
  readonly budget: Readonly<{ maxCalls: number; maxMicrousd: number }>;
  readonly fallback: "utility-top-pick";
}

export interface DecisionPointsDeclaration {
  readonly schemaVersion: 1;
  /** One to `MAX_DECISION_POINTS`, sorted by unique id. */
  readonly points: readonly DecisionPointDeclaration[];
}

export interface GroupSafety {
  readonly kind: string;
  readonly words: string;
  readonly members?: readonly ObjectId[];
  readonly dependentStages?: readonly string[];
  readonly maxParentDistance?: bigint;
  readonly refugeObjectId: ObjectId;
  readonly rainIntensityAtLeast?: number;
  readonly when?: ActivityCondition;
}

export interface RoutineRepertoire {
  readonly schemaVersion: 1;
  readonly choiceStream: string;
  readonly timingStream: string;
  readonly timingJitterMs: bigint;
  readonly routines: readonly Readonly<{
    kind: string;
    words: string;
    where: "here" | "place" | "outside" | "shelter" | { readonly objectId: ObjectId };
    weight: number;
    durationMs: bigint;
  }>[];
}

/**
 * Versioned, optional world-behavior policy record; it requires a `wellbeing` record. Weights and
 * rates are integer basis points, `unitsPerSecond` and `perceptionRange` fixed-point bigints.
 */
export interface UtilityPolicy {
  readonly schemaVersion: 1;
  readonly scorer: "clockgrove.routine-utility";
  readonly scorerVersion: 1;
  /** 0..10000. */
  readonly expectationWeight: number;
  readonly scaleExpectationByNeed?: boolean;
  /** 0..10000. */
  readonly travelWeight: number;
  /** Positive fixed-point speed of routine movements. */
  readonly unitsPerSecond: bigint;
  /** Nonnegative fixed-point perception range. */
  readonly perceptionRange: bigint;
  /** Positive safe integer: material units taken at one arrival. */
  readonly biteQuantity: number;
  /** Optional: absent keeps the canonical encoding and emits no planning request. */
  readonly ambiguity?: AmbiguityDeclaration;
  /** Optional, requires `ambiguity`: absent keeps the canonical encoding and runs no shadow tier. */
  readonly decisionPoints?: DecisionPointsDeclaration;
  /** Authored routine choices and named streams; declaration does not itself execute routines. */
  readonly repertoire?: RoutineRepertoire;
  readonly familySafety?: readonly GroupSafety[];
  /** What characters want done with things, 1 to 64, sorted by unique actor and thing. */
  readonly wants?: readonly ThingWant[];
  /** The residents' working day ([work](../../docs/work.md)); `validateWorkPolicy` checks it. */
  readonly work?: WorkPolicy;
}

export type ScriptedKind = "belief" | "memory";

/** A scripted (never production) belief or memory about one target of one resident. */
export interface ScriptedEntry {
  /** Always begins `scripted:`. */
  readonly ref: string;
  readonly kind: ScriptedKind;
  readonly actorId: ObjectId;
  readonly targetObjectId: ObjectId;
  /** 0..10000. */
  readonly value: number;
  readonly effectiveAt: SimTimeMs;
  /**
   * Optional: the resident this evidence came from. Only for kind `belief`, never the entry's own
   * actor. It is never effective when `effectiveAt` is after that actor's death.
   */
  readonly attributedTo?: ObjectId;
}

/** Present on `WorldState` only with a `utility` policy; every entry is marked `source: "scripted"`. */
export interface ScriptedCognitionState {
  readonly schemaVersion: 1;
  readonly source: "scripted";
  /** At most 64 entries, sorted by unique `ref`. */
  readonly entries: readonly ScriptedEntry[];
}

/**
 * A learned belief or memory of one resident about one target, settled outside the kernel.
 * Refs are `learned:belief:<id>@<revision>` or `learned:episode:<id>`.
 */
export interface LearnedEntry {
  /** Always begins `learned:`. */
  readonly ref: string;
  readonly kind: ScriptedKind;
  readonly actorId: ObjectId;
  readonly targetObjectId: ObjectId;
  /** 0..10000. */
  readonly value: number;
  readonly effectiveAt: SimTimeMs;
}

/** A learned belief of one actor about where a thing is: a place, or whoever holds it. */
export interface LearnedWhereabouts {
  /** Always begins `learned:`. */
  readonly ref: string;
  readonly actorId: ObjectId;
  readonly thingId: ObjectId;
  readonly placeId: ObjectId;
  /** 0..10000. */
  readonly value: number;
  readonly effectiveAt: SimTimeMs;
  /** The actor's latest evidence is its own; false when it was told, or memory has faded since. */
  readonly seen: boolean;
}

/**
 * Learned decision input, never world state; the 64-entry bound applies per decision, with scripted
 * entries. `assumedFreshness` and `contradicted` are present together exactly when the world's belief
 * policy learns: the scorer then judges an unseen food holder by the actor's belief about it.
 */
export interface LearnedCognition {
  readonly schemaVersion: 1;
  readonly source: "learned";
  /** Sorted by unique `ref`. */
  readonly entries: readonly LearnedEntry[];
  /** The belief policy's `freshness` for unseen food the actor believes in; 0..10000. */
  readonly assumedFreshness?: number;
  /**
   * Each belief whose latest revision is `contradicted`, kind `belief`, valued at its confidence.
   * Never part of `entries`: it adds no expectation. Sorted by unique `ref`, at most 64 per actor.
   */
  readonly contradicted?: readonly LearnedEntry[];
  /**
   * Each `is-at` belief still held, apart from `entries`: a thing's place is no expectation of food
   * or shelter there. Present only when nonempty; sorted by unique `ref`, at most 64 per actor.
   */
  readonly whereabouts?: readonly LearnedWhereabouts[];
}

/** Name of a meter declared on the consuming actor. */
export type UtilityNeed = string;

export type UtilityEventData =
  | Readonly<{
      type: "location.changed";
      payload: Readonly<{
        objectId: ObjectId;
        locationId: ObjectId | null;
        planId: string;
      }>;
    }>
  | Readonly<{
      type: "needs.relieved";
      payload: Readonly<{
        objectId: ObjectId;
        need: UtilityNeed;
        sourceObjectId: ObjectId;
        quantity: number;
        value: number;
        planId: string;
      }>;
    }>;

/** Validation failure whose `path` is the full canonical path (`policy.utility...` or `state.scriptedCognition...`). */
export class UtilityValidationError extends EnvironmentValidationError {
  constructor(path: string, message: string) {
    super(path, message);
    this.name = "UtilityValidationError";
  }
}

function fail(path: string, message: string): never {
  throw new UtilityValidationError(path, message);
}

function exactObject(
  value: unknown,
  keys: readonly string[],
  path: string,
  attempt: Attempt = stopAtFirst,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return fail(path, "expected an object");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    return fail(path, "expected a plain object");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string" || !keys.includes(key)) {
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

/** Validates an untrusted utility policy record; throws `UtilityValidationError`. */
export function validateUtilityPolicy(
  value: unknown,
  wellbeing: WellbeingPolicy | undefined,
  path = "policy.utility",
): asserts value is UtilityPolicy {
  together<void>((attempt) => checkUtilityPolicy(value, wellbeing, path, attempt));
}

function checkUtilityPolicy(
  value: unknown,
  wellbeing: WellbeingPolicy | undefined,
  path: string,
  attempt: Attempt,
): void {
  const hasScaling =
    value !== null && typeof value === "object" && Object.hasOwn(value, "scaleExpectationByNeed");
  const hasAmbiguity =
    value !== null && typeof value === "object" && Object.hasOwn(value, "ambiguity");
  const hasRepertoire =
    value !== null && typeof value === "object" && Object.hasOwn(value, "repertoire");
  const hasFamilySafety =
    value !== null && typeof value === "object" && Object.hasOwn(value, "familySafety");
  const hasWork = value !== null && typeof value === "object" && Object.hasOwn(value, "work");
  const hasPoints =
    value !== null && typeof value === "object" && Object.hasOwn(value, "decisionPoints");
  const hasWants = value !== null && typeof value === "object" && Object.hasOwn(value, "wants");
  const root = exactObject(
    value,
    [
      "schemaVersion",
      "scorer",
      "scorerVersion",
      "expectationWeight",
      "travelWeight",
      "unitsPerSecond",
      "perceptionRange",
      "biteQuantity",
      ...(hasScaling ? ["scaleExpectationByNeed"] : []),
      ...(hasAmbiguity ? ["ambiguity"] : []),
      ...(hasPoints ? ["decisionPoints"] : []),
      ...(hasRepertoire ? ["repertoire"] : []),
      ...(hasFamilySafety ? ["familySafety"] : []),
      ...(hasWants ? ["wants"] : []),
      ...(hasWork ? ["work"] : []),
    ],
    path,
    attempt,
  );
  if (root.schemaVersion !== UTILITY_POLICY_VERSION)
    attempt(() => fail(`${path}.schemaVersion`, "unsupported utility schema version"));
  if (root.scorer !== UTILITY_SCORER)
    attempt(() => fail(`${path}.scorer`, "unsupported utility scorer"));
  if (root.scorerVersion !== UTILITY_SCORER_VERSION)
    attempt(() => fail(`${path}.scorerVersion`, "unsupported utility scorer version"));
  if (wellbeing === undefined) attempt(() => fail(path, "utility requires a wellbeing record"));
  for (const key of ["expectationWeight", "travelWeight"] as const)
    attempt(() => basisPoints(root[key], `${path}.${key}`, 0));
  if (hasScaling && typeof root.scaleExpectationByNeed !== "boolean")
    attempt(() => fail(`${path}.scaleExpectationByNeed`, "expected a boolean"));
  const speed = root.unitsPerSecond;
  if (typeof speed !== "bigint" || speed <= 0n || speed > FIXED_POINT_LIMIT)
    attempt(() => fail(`${path}.unitsPerSecond`, "expected a positive fixed-point bigint"));
  const range = root.perceptionRange;
  if (typeof range !== "bigint" || range < 0n || range > FIXED_POINT_LIMIT)
    attempt(() => fail(`${path}.perceptionRange`, "expected a nonnegative fixed-point bigint"));
  const bite = root.biteQuantity;
  if (typeof bite !== "number" || !Number.isSafeInteger(bite) || bite < 1)
    attempt(() => fail(`${path}.biteQuantity`, "expected a positive safe integer"));
  if (hasRepertoire)
    attempt(() => validateRoutineRepertoire(root.repertoire, `${path}.repertoire`));
  if (hasFamilySafety) {
    attempt(() => validateFamilySafety(root.familySafety, `${path}.familySafety`));
  }
  if (hasWants) attempt(() => validateThingWants(root.wants, `${path}.wants`));
  if (hasAmbiguity)
    attempt(() => validateAmbiguityDeclaration(root.ambiguity, `${path}.ambiguity`));
  if (hasPoints) {
    if (!hasAmbiguity)
      attempt(() =>
        fail(`${path}.decisionPoints`, "decision points require an ambiguity declaration"),
      );
    attempt(() => validateDecisionPoints(root.decisionPoints, `${path}.decisionPoints`));
  }
}

function validateThingWants(value: unknown, path: string): void {
  together<void>((attempt) => checkThingWants(value, path, attempt));
}

function checkThingWants(value: unknown, path: string, attempt: Attempt): void {
  if (!isDense(value) || value.length === 0 || value.length > MAX_SCRIPTED_ENTRIES)
    return fail(path, `expected one to ${MAX_SCRIPTED_ENTRIES} dense wants`);
  let previous: readonly [string, string] | undefined;
  for (const [index, entry] of value.entries())
    attempt(() => {
      const at = `${path}[${index}]`;
      const puts =
        entry !== null &&
        typeof entry === "object" &&
        Object.getOwnPropertyDescriptor(entry, "want")?.value === "put";
      const want = exactObject(
        entry,
        ["actorId", "thingId", "want", ...(puts ? ["placeId"] : []), "weight"],
        at,
        attempt,
      );
      if (!(THING_WANTS as readonly unknown[]).includes(want.want))
        attempt(() => fail(`${at}.want`, "expected look, take or put"));
      const ids = ["actorId", "thingId", ...(puts ? ["placeId"] : [])].map((key) =>
        attempt(() => objectId(want[key], `${at}.${key}`)),
      );
      const read = ids.filter((id) => id !== undefined);
      if (new Set(read).size !== read.length)
        attempt(() =>
          fail(at, "the actor, the thing and the place must be three different objects"),
        );
      const [actorId, thingId] = ids;
      const before = previous;
      if (actorId !== undefined && thingId !== undefined) {
        previous = [actorId, thingId];
        if (before && (before[0] > actorId || (before[0] === actorId && before[1] >= thingId)))
          attempt(() => fail(at, "wants must be sorted by unique actor and thing"));
      }
      basisPoints(want.weight, `${at}.weight`, 1);
    });
}

const isDense = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value) &&
  Object.getPrototypeOf(value) === Array.prototype &&
  Reflect.ownKeys(value).length === value.length + 1;

function objectId(value: unknown, path: string): string {
  try {
    return decodeOpaqueId(value, "ObjectId", path);
  } catch {
    return fail(path, "expected an object id");
  }
}

/** An own item of an array, never read through an accessor. */
function ownItem(items: readonly unknown[], index: number, path: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(items, String(index));
  if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor))
    return fail(path, "expected an own enumerable data property");
  return descriptor.value;
}

function activityName(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.trim() !== value ||
    isIntrinsicAction(value)
  )
    return fail(path, "expected a nonempty authored name distinct from intrinsic actions");
  return value;
}
function checkWords(value: unknown, path: string): void {
  if (typeof value !== "string" || !value.length || value.trim() !== value)
    fail(path, "expected nonempty activity words");
}

function validateFamilySafety(value: unknown, path: string): void {
  if (!isDense(value) || !value.length || value.length > MAX_SCRIPTED_ENTRIES)
    return fail(path, "expected a bounded array of groups");
  together<void>((attempt) => {
    for (let index = 0; index < value.length; index++)
      attempt(() => {
        const at = `${path}[${index}]`;
        checkFamilySafety(ownItem(value, index, at), at, attempt);
      });
  });
}

function checkFamilySafety(value: unknown, path: string, attempt: Attempt): void {
  const optional = [
    "dependentStages",
    "members",
    "maxParentDistance",
    "rainIntensityAtLeast",
    "when",
  ].filter((key) => value !== null && typeof value === "object" && Object.hasOwn(value, key));
  const root = exactObject(value, ["kind", "words", "refugeObjectId", ...optional], path, attempt);
  attempt(() => activityName(root.kind, `${path}.kind`));
  attempt(() => checkWords(root.words, `${path}.words`));
  if (root.members === undefined && root.dependentStages === undefined)
    attempt(() => fail(path, "name members or dependent stages"));
  if (
    root.when === undefined &&
    root.maxParentDistance === undefined &&
    root.rainIntensityAtLeast === undefined
  )
    attempt(() => fail(path, "specify a trigger"));
  if (
    root.dependentStages === undefined &&
    (root.maxParentDistance !== undefined || root.rainIntensityAtLeast !== undefined)
  )
    attempt(() => fail(path, "family triggers need dependent stages"));
  if (root.when !== undefined && !activityConditionSchema.safeParse(root.when).success)
    attempt(() => fail(`${path}.when`, "invalid activity condition"));
  if (root.members !== undefined)
    attempt(() => {
      const members = root.members;
      if (!isDense(members) || !members.length)
        return fail(`${path}.members`, "expected a nonempty array");
      for (let i = 0; i < members.length; i++) {
        const at = `${path}.members[${i}]`;
        objectId(ownItem(members, i, at), at);
      }
    });
  if (root.dependentStages !== undefined)
    attempt(() => {
      const stages = root.dependentStages;
      if (
        !isDense(stages) ||
        stages.length === 0 ||
        stages.length > LIFECYCLE_MAX_KINDS * LIFECYCLE_MAX_STAGES
      )
        return fail(`${path}.dependentStages`, "expected a nonempty dense stage-name array");
      let previous: string | undefined;
      for (let i = 0; i < stages.length; i++)
        attempt(() => {
          const at = `${path}.dependentStages[${i}]`;
          const stage = ownItem(stages, i, at);
          const before = previous;
          if (typeof stage === "string") previous = stage;
          if (
            typeof stage !== "string" ||
            stage.length === 0 ||
            stage.length > 512 ||
            stage.trim() !== stage ||
            (before !== undefined && before >= stage)
          )
            fail(at, "expected sorted unique nonempty stage names");
        });
    });
  if (
    root.maxParentDistance !== undefined &&
    (typeof root.maxParentDistance !== "bigint" ||
      root.maxParentDistance < 0n ||
      root.maxParentDistance > FIXED_POINT_LIMIT)
  )
    attempt(() => fail(`${path}.maxParentDistance`, "expected a nonnegative fixed-point bigint"));
  attempt(() => objectId(root.refugeObjectId, `${path}.refugeObjectId`));
  if (root.rainIntensityAtLeast !== undefined)
    attempt(() => basisPoints(root.rainIntensityAtLeast, `${path}.rainIntensityAtLeast`, 1));
}

function validateRoutineRepertoire(value: unknown, path: string): void {
  together<void>((attempt) => checkRoutineRepertoire(value, path, attempt));
}

function checkRoutineRepertoire(value: unknown, path: string, attempt: Attempt): void {
  const root = exactObject(
    value,
    ["schemaVersion", "choiceStream", "timingStream", "timingJitterMs", "routines"],
    path,
    attempt,
  );
  if (root.schemaVersion !== 1)
    attempt(() => fail(`${path}.schemaVersion`, "unsupported routine repertoire schema version"));
  for (const field of ["choiceStream", "timingStream"] as const) {
    const name = root[field];
    if (typeof name !== "string" || name.length === 0 || name.length > 128)
      attempt(() => fail(`${path}.${field}`, "expected a stream name of 1 to 128 characters"));
  }
  if (typeof root.choiceStream === "string" && root.choiceStream === root.timingStream)
    attempt(() => fail(`${path}.timingStream`, "timing and choice streams must be distinct"));
  const jitter = attempt(() =>
    simulationDuration(
      root.timingJitterMs,
      0n,
      `${path}.timingJitterMs`,
      "expected a nonnegative signed-64-bit simulation duration",
    ),
  );
  const routines = root.routines;
  if (!isDense(routines) || !routines.length || routines.length > MAX_SCRIPTED_ENTRIES)
    return fail(`${path}.routines`, "expected a bounded nonempty dense array of routines");
  let previous: string | undefined;
  for (let i = 0; i < routines.length; i++)
    attempt(() => {
      const at = `${path}.routines[${i}]`;
      const fields = ["kind", "words", "where", "weight", "durationMs"];
      const routine = exactObject(ownItem(routines, i, at), fields, at, attempt);
      attempt(() => {
        const kind =
          routine.kind === "rest" && routine.where === "here"
            ? routine.kind
            : activityName(routine.kind, `${at}.kind`);
        if (previous !== undefined && kind <= previous)
          fail(`${at}.kind`, "expected uniquely sorted names");
        previous = kind;
      });
      attempt(() => checkWords(routine.words, `${at}.words`));
      attempt(() => {
        const where = routine.where;
        if (where === "here" || where === "place" || where === "shelter" || where === "outside")
          return;
        const place = exactObject(where, ["objectId"], `${at}.where`);
        objectId(place.objectId, `${at}.where.objectId`);
      });
      attempt(() => basisPoints(routine.weight, `${at}.weight`, 1));
      const lasts = simulationDuration(
        routine.durationMs,
        1n,
        `${at}.durationMs`,
        "expected a positive signed-64-bit simulation duration",
      );
      if (jitter !== undefined && lasts + jitter > MAX_SIM_TIME)
        fail(`${at}.durationMs`, "duration plus timing jitter exceeds simulation-time range");
    });
}

function simulationDuration(
  value: unknown,
  minimum: bigint,
  path: string,
  message: string,
): bigint {
  if (typeof value !== "bigint" || value < minimum || value > MAX_SIM_TIME)
    return fail(path, message);
  return value;
}

function boundedInteger(value: unknown, path: string, minimum: number, maximum: number): void {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < minimum ||
    value > maximum
  )
    fail(path, `expected an integer from ${minimum} through ${maximum}`);
}

/** Validates an untrusted decision-points declaration; throws `UtilityValidationError`. */
function validateDecisionPoints(value: unknown, path: string): void {
  together<void>((attempt) => checkDecisionPoints(value, path, attempt));
}

function checkDecisionPoints(value: unknown, path: string, attempt: Attempt): void {
  const root = exactObject(value, ["schemaVersion", "points"], path, attempt);
  if (root.schemaVersion !== DECISION_POINTS_VERSION)
    attempt(() => fail(`${path}.schemaVersion`, "unsupported decision points schema version"));
  const points = root.points;
  if (!Array.isArray(points) || Object.getPrototypeOf(points) !== Array.prototype)
    return fail(`${path}.points`, "expected an array");
  if (Reflect.ownKeys(points).length !== points.length + 1)
    return fail(`${path}.points`, "expected a dense array");
  if (points.length === 0 || points.length > MAX_DECISION_POINTS)
    return fail(`${path}.points`, `expected one to ${MAX_DECISION_POINTS} points`);
  let previous: string | undefined;
  for (const [index, point] of (points as unknown[]).entries())
    attempt(() => {
      const at = `${path}.points[${index}]`;
      const record = exactObject(
        point,
        [
          "id",
          ...(point !== null && typeof point === "object" && Object.hasOwn(point, "scope")
            ? ["scope"]
            : []),
          "trigger",
          "candidates",
          "signatureScope",
          "marginBuckets",
          "features",
          "modelAlias",
          "confidenceThreshold",
          "budget",
          "fallback",
        ],
        at,
        attempt,
      );
      if (record.scope !== undefined)
        attempt(() => validatePointScope(record.scope, `${at}.scope`));
      attempt(() => {
        const id = record.id;
        if (typeof id !== "string" || !DECISION_POINT_ID.test(id))
          return fail(`${at}.id`, "expected a lowercase identifier of at most 64 characters");
        const before = previous;
        previous = id;
        if (before !== undefined && id <= before)
          fail(`${at}.id`, "points must be unique and sorted by id");
      });
      attempt(() => validatePointTrigger(record.trigger, `${at}.trigger`));
      if (record.candidates !== "kernel-valid")
        attempt(() =>
          fail(
            `${at}.candidates`,
            'expected "kernel-valid": the model only chooses among valid options',
          ),
        );
      if (record.signatureScope !== "actor" && record.signatureScope !== "archetype")
        attempt(() => fail(`${at}.signatureScope`, 'expected "actor" or "archetype"'));
      attempt(() => validateMarginBuckets(record.marginBuckets, `${at}.marginBuckets`));
      attempt(() => {
        const features = record.features;
        if (
          !isDense(features) ||
          features.length === 0 ||
          features.length > MAX_DECISION_POINT_FEATURES
        )
          return fail(
            `${at}.features`,
            `expected one to ${MAX_DECISION_POINT_FEATURES} feature names`,
          );
        validateSortedNames(
          features,
          `${at}.features`,
          (feature) => DECISION_FEATURE.test(feature),
          ["expected a feature name", "features must be unique and sorted"],
        );
      });
      if (typeof record.modelAlias !== "string" || !DECISION_MODEL_ALIAS.test(record.modelAlias))
        attempt(() => fail(`${at}.modelAlias`, "expected a model alias"));
      attempt(() =>
        boundedInteger(record.confidenceThreshold, `${at}.confidenceThreshold`, 0, 10_000),
      );
      attempt(() => {
        const fields = ["maxCalls", "maxMicrousd"];
        const budget = exactObject(record.budget, fields, `${at}.budget`, attempt);
        attempt(() => boundedInteger(budget.maxCalls, `${at}.budget.maxCalls`, 1, 1_000_000));
        boundedInteger(budget.maxMicrousd, `${at}.budget.maxMicrousd`, 1, 1_000_000_000);
      });
      if (record.fallback !== "utility-top-pick")
        fail(`${at}.fallback`, 'expected "utility-top-pick"');
    });
}

function validateSortedNames(
  values: readonly unknown[],
  path: string,
  allowed: (name: string) => boolean,
  [unnamed, unsorted]: readonly [string, string],
): void {
  together<void>((attempt) => {
    for (const [index, value] of values.entries())
      attempt(() => {
        if (typeof value !== "string" || !allowed(value)) return fail(`${path}[${index}]`, unnamed);
        const before = values[index - 1];
        if (typeof before === "string" && value <= before) fail(`${path}[${index}]`, unsorted);
      });
  });
}

function validatePointScope(value: unknown, path: string): void {
  together<void>((attempt) => {
    const keys =
      value !== null && typeof value === "object"
        ? ["actorIds", "archetypes"].filter((key) => Object.hasOwn(value, key))
        : [];
    const scope = exactObject(value, keys, path, attempt);
    if (keys.length === 0) fail(path, "expected actorIds or archetypes");
    for (const key of keys)
      attempt(() => {
        const selectors = scope[key];
        if (!isDense(selectors) || selectors.length === 0)
          return fail(`${path}.${key}`, "expected a nonempty dense array");
        validateSortedNames(
          selectors,
          `${path}.${key}`,
          (selector) =>
            selector.length > 0 && selector.length <= 256 && selector.trim() === selector,
          [
            "expected a nonempty identifier of at most 256 characters",
            "selectors must be unique and sorted",
          ],
        );
      });
  });
}

function validatePointTrigger(value: unknown, path: string): void {
  together<void>((attempt) => {
    const kind: unknown =
      typeof value === "object" && value !== null
        ? Object.getOwnPropertyDescriptor(value, "kind")?.value
        : undefined;
    if (!DECISION_TRIGGER_KINDS.includes(kind as never))
      fail(`${path}.kind`, "unsupported decision trigger");
    const scored = kind === "score-margin";
    const trigger = exactObject(value, scored ? ["kind", "maxMargin"] : ["kind"], path, attempt);
    if (scored) margin(trigger.maxMargin, `${path}.maxMargin`);
  });
}

function margin(value: unknown, path: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > FIXED_POINT_LIMIT)
    return fail(path, "expected a nonnegative fixed-point bigint");
  return value;
}

function validateMarginBuckets(value: unknown, path: string): void {
  together<void>((attempt) => {
    const buckets = exactObject(value, ["noneMax", "smallMax"], path, attempt);
    const none = attempt(() => margin(buckets.noneMax, `${path}.noneMax`));
    const small = attempt(() => margin(buckets.smallMax, `${path}.smallMax`));
    if (none !== undefined && small !== undefined && none >= small)
      fail(path, "noneMax must be below smallMax");
  });
}

/** Validates an untrusted ambiguity declaration; throws `UtilityValidationError`. */
function validateAmbiguityDeclaration(value: unknown, path: string): void {
  together<void>((attempt) => checkAmbiguityDeclaration(value, path, attempt));
}

function checkAmbiguityDeclaration(value: unknown, path: string, attempt: Attempt): void {
  const root = exactObject(value, ["schemaVersion", "conditions"], path, attempt);
  if (root.schemaVersion !== AMBIGUITY_DECLARATION_VERSION)
    attempt(() => fail(`${path}.schemaVersion`, "unsupported ambiguity schema version"));
  const conditions = root.conditions;
  if (!Array.isArray(conditions) || Object.getPrototypeOf(conditions) !== Array.prototype)
    return fail(`${path}.conditions`, "expected an array");
  if (Reflect.ownKeys(conditions).length !== conditions.length + 1)
    return fail(`${path}.conditions`, "expected a dense array");
  // Bounded by the closed set: at most one condition per kind.
  if (conditions.length === 0 || conditions.length > AMBIGUITY_CONDITION_KINDS.length)
    return fail(`${path}.conditions`, "expected one condition per declared kind at most");
  let previous = -1;
  for (const [index, condition] of (conditions as unknown[]).entries())
    attempt(() => {
      const at = `${path}.conditions[${index}]`;
      if (condition === null || typeof condition !== "object" || Array.isArray(condition))
        return fail(at, "expected an object");
      const kind: unknown = Object.getOwnPropertyDescriptor(condition, "kind")?.value;
      const order = AMBIGUITY_CONDITION_KINDS.indexOf(kind as AmbiguityConditionKind);
      if (order < 0) fail(`${at}.kind`, "unsupported ambiguity condition");
      const before = previous;
      previous = order;
      if (order <= before)
        attempt(() => fail(`${at}.kind`, "conditions must be unique and sorted by kind"));
      const scored = kind === "score-margin";
      const record = exactObject(
        condition,
        scored ? ["kind", "maxMarginBp"] : ["kind"],
        at,
        attempt,
      );
      if (scored) basisPoints(record.maxMarginBp, `${at}.maxMarginBp`, 0);
    });
}

const KINDS: readonly unknown[] = ["belief", "memory"];

/**
 * Validates the structure of an untrusted scripted-cognition record; throws `UtilityValidationError`.
 * Its dependency on the policy and on the state's entities is `scriptedCognitionDisagreement`.
 */
export function validateScriptedCognition(
  value: unknown,
  path = "state.scriptedCognition",
): asserts value is ScriptedCognitionState {
  const root = exactObject(value, ["schemaVersion", "source", "entries"], path);
  if (root.schemaVersion !== SCRIPTED_COGNITION_VERSION)
    fail(`${path}.schemaVersion`, "unsupported scripted cognition schema version");
  if (root.source !== "scripted") fail(`${path}.source`, 'expected the source "scripted"');
  const entries = root.entries;
  if (!Array.isArray(entries) || Object.getPrototypeOf(entries) !== Array.prototype)
    return fail(`${path}.entries`, "expected an array");
  if (Reflect.ownKeys(entries).length !== entries.length + 1)
    return fail(`${path}.entries`, "expected a dense array");
  if (entries.length > MAX_SCRIPTED_ENTRIES)
    return fail(`${path}.entries`, "expected at most 64 entries");
  let previous: string | undefined;
  for (const [index, entry] of (entries as unknown[]).entries()) {
    const at = `${path}.entries[${index}]`;
    const hasAttribution =
      entry !== null && typeof entry === "object" && Object.hasOwn(entry, "attributedTo");
    const record = exactObject(
      entry,
      [
        "ref",
        "kind",
        "actorId",
        "targetObjectId",
        "value",
        "effectiveAt",
        ...(hasAttribution ? ["attributedTo"] : []),
      ],
      at,
    );
    const ref = record.ref;
    if (typeof ref !== "string" || ref.length > 512 || !ref.startsWith(SCRIPTED_REF_PREFIX))
      fail(`${at}.ref`, "expected a ref beginning scripted:");
    if (previous !== undefined && !(previous < ref))
      fail(`${at}.ref`, "refs must be unique and sorted");
    previous = ref;
    if (!KINDS.includes(record.kind)) fail(`${at}.kind`, "expected belief or memory");
    for (const key of ["actorId", "targetObjectId"] as const) {
      const id = record[key];
      if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.trim() !== id)
        fail(`${at}.${key}`, "expected a nonempty name without outer whitespace");
    }
    if (hasAttribution) {
      const source = record.attributedTo;
      if (
        typeof source !== "string" ||
        source.length === 0 ||
        source.length > 512 ||
        source.trim() !== source
      )
        fail(`${at}.attributedTo`, "expected an object id");
      if (source === record.actorId)
        fail(`${at}.attributedTo`, "evidence cannot be attributed to its own actor");
      if (record.kind === "memory")
        fail(`${at}.attributedTo`, "attributed evidence is never a copied firsthand memory");
    }
    basisPoints(record.value, `${at}.value`, 0);
    const time = record.effectiveAt;
    if (typeof time !== "bigint" || time < 0n || time > MAX_SIM_TIME)
      fail(`${at}.effectiveAt`, "expected nonnegative signed-64-bit simulation milliseconds");
  }
}

/**
 * Validates the structure of an untrusted learned-cognition record, at most `MAX_SCRIPTED_ENTRIES`
 * entries per actor; throws `UtilityValidationError`.
 */
export function validateLearnedCognition(
  value: unknown,
  path = "learnedCognition",
): asserts value is LearnedCognition {
  const judged =
    value !== null &&
    typeof value === "object" &&
    (Object.hasOwn(value, "assumedFreshness") || Object.hasOwn(value, "contradicted"));
  const placed = value !== null && typeof value === "object" && Object.hasOwn(value, "whereabouts");
  const root = exactObject(
    value,
    [
      "schemaVersion",
      "source",
      "entries",
      ...(judged ? ["assumedFreshness", "contradicted"] : []),
      ...(placed ? ["whereabouts"] : []),
    ],
    path,
  );
  if (root.schemaVersion !== LEARNED_COGNITION_VERSION)
    fail(`${path}.schemaVersion`, "unsupported learned cognition schema version");
  if (root.source !== "learned") fail(`${path}.source`, 'expected the source "learned"');
  validateLearnedEntries(root.entries, `${path}.entries`);
  if (judged) {
    basisPoints(root.assumedFreshness, `${path}.assumedFreshness`, 0);
    validateLearnedEntries(root.contradicted, `${path}.contradicted`, "belief");
  }
  if (placed) validateLearnedEntries(root.whereabouts, `${path}.whereabouts`, "whereabouts");
}

function validateLearnedEntries(
  entries: unknown,
  path: string,
  only?: "belief" | "whereabouts",
): void {
  if (!Array.isArray(entries) || Object.getPrototypeOf(entries) !== Array.prototype)
    return fail(path, "expected an array");
  if (Reflect.ownKeys(entries).length !== entries.length + 1)
    return fail(path, "expected a dense array");
  let previous: string | undefined;
  const perActor = new Map<unknown, number>();
  for (const [index, entry] of (entries as unknown[]).entries()) {
    const at = `${path}[${index}]`;
    const ids =
      only === "whereabouts" ? ["actorId", "thingId", "placeId"] : ["actorId", "targetObjectId"];
    const record = exactObject(
      entry,
      ["ref", only === "whereabouts" ? "seen" : "kind", ...ids, "value", "effectiveAt"],
      at,
    );
    const count = (perActor.get(record.actorId) ?? 0) + 1;
    if (count > MAX_SCRIPTED_ENTRIES)
      fail(`${at}.actorId`, `at most ${MAX_SCRIPTED_ENTRIES} learned entries per actor`);
    perActor.set(record.actorId, count);
    const ref = record.ref;
    if (typeof ref !== "string" || ref.length > 512 || !ref.startsWith(LEARNED_REF_PREFIX))
      fail(`${at}.ref`, "expected a ref beginning learned:");
    if (previous !== undefined && !(previous < ref))
      fail(`${at}.ref`, "refs must be unique and sorted");
    previous = ref;
    if (only === "whereabouts") {
      if (typeof record.seen !== "boolean") fail(`${at}.seen`, "expected a boolean");
    } else {
      if (!KINDS.includes(record.kind)) fail(`${at}.kind`, "expected belief or memory");
      if (only !== undefined && record.kind !== only) fail(`${at}.kind`, `expected ${only}`);
    }
    for (const key of ids) {
      const id = record[key];
      if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.trim() !== id)
        fail(`${at}.${key}`, "expected a nonempty name without outer whitespace");
    }
    basisPoints(record.value, `${at}.value`, 0);
    const time = record.effectiveAt;
    if (typeof time !== "bigint" || time < 0n || time > MAX_SIM_TIME)
      fail(`${at}.effectiveAt`, "expected nonnegative signed-64-bit simulation milliseconds");
  }
}

/** The record without the entries about a thing that is gone: they were fixed at birth and it broke since. */
// package-export
export function scriptedAbout(
  record: ScriptedCognitionState,
  present: (objectId: string) => boolean,
): ScriptedCognitionState {
  const entries = record.entries.filter(({ targetObjectId }) => present(targetObjectId));
  return entries.length === record.entries.length ? record : { ...record, entries };
}

type ScriptedPolicyHost = Pick<import("../world.js").WorldBehaviorPolicy, "utility" | "shops">;
type ScriptedStateHost = Readonly<{
  place?: unknown;
  scriptedCognition?: ScriptedCognitionState;
  entities: readonly WorldEntity[];
}>;

function entityActive(entity: WorldEntity): boolean {
  return entity.lifecycle === undefined || entity.lifecycle.status === "active";
}

/** Whether an entity can be the target of a seek: an active food or water holder, or a shelter. */
export function isUtilityTarget(entity: WorldEntity): boolean {
  return (
    entityActive(entity) &&
    (entity.shelter !== undefined ||
      entity.resource?.kind === "food" ||
      entity.resource?.kind === "water")
  );
}

/**
 * Returns the offending canonical path when the scripted record and the policy or entities
 * disagree, or `undefined` when they agree. A record needs a `utility` policy; every entry names a
 * resident and an active utility target or its own pricing input. An entry whose actor has died no
 * longer applies and never disagrees.
 */
export function scriptedCognitionDisagreement(
  policy: ScriptedPolicyHost,
  state: ScriptedStateHost,
): string | undefined {
  const record = state.scriptedCognition;
  if (record === undefined) return undefined;
  if (policy.utility === undefined) return "state.scriptedCognition";
  for (const [index, entry] of record.entries.entries()) {
    const at = `state.scriptedCognition.entries[${index}]`;
    const actor = findEntity(state.entities, entry.actorId);
    // In one place of a world, an entry waits for its actor and its target to be here together.
    if (
      state.place !== undefined &&
      (actor === undefined ||
        findEntity(state.entities, entry.targetObjectId) === undefined ||
        (entry.attributedTo !== undefined &&
          findEntity(state.entities, entry.attributedTo) === undefined))
    )
      continue;
    if (actor === undefined || actor.actor === undefined) return `${at}.actorId`;
    // A dead actor never decides again, so its entries no longer apply and are not checked further.
    if (actor.lifecycle?.status === "dead") continue;
    if (!entityActive(actor)) return `${at}.actorId`;
    const target = findEntity(state.entities, entry.targetObjectId);
    if (
      target === undefined ||
      (!isUtilityTarget(target) &&
        !(
          entry.kind === "belief" &&
          entityActive(target) &&
          target.resource &&
          policy.shops?.listings.some(
            ({ actorId, pricing }) =>
              actorId === entry.actorId &&
              pricing?.inputId === entry.targetObjectId &&
              pricing.beliefRef === entry.ref,
          )
        ))
    )
      return `${at}.targetObjectId`;
    if (entry.attributedTo !== undefined) {
      const source = findEntity(state.entities, entry.attributedTo);
      if (source === undefined || source.actor === undefined) return `${at}.attributedTo`;
    }
  }
  return undefined;
}
