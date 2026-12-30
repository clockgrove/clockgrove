import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import type { AmountLoss } from "../amounts.js";
import { entitiesMentioning, findEntity, withEntities } from "../entity-list.js";
import { EnvironmentValidationError } from "../environment/environment.js";
import { type Attempt, stopAtFirst, together } from "../faults.js";
import type { WellbeingPolicy, WellbeingState } from "../wellbeing/wellbeing.js";
import type { WorldEntity } from "../world.js";
import { isSealedLifecycleLineage } from "./sealed-lineage.js";

export type LifecycleCause = "lifespan" | "health";
export type LifecycleCoParent = "required" | "none";

export interface LifecycleStage {
  readonly name: string;
  /** Age at which the stage starts; the first stage starts at 0n and starts strictly increase. */
  readonly startsAtAgeMs: bigint;
}

export interface GestationMilestone {
  readonly name: string;
  /** Strictly between 0n and `gestationMs`, strictly increasing. */
  readonly atMs: bigint;
}

export interface ReproductionPolicy {
  readonly fertileStages: readonly string[];
  /** Conception is attempted at every positive multiple of this interval, anchored at time 0. */
  readonly conceptionIntervalMs: bigint;
  /** 0..10000 basis points. */
  readonly conceptionChance: number;
  readonly coParent: LifecycleCoParent;
  readonly gestationMs: bigint;
  readonly gestationMilestones: readonly GestationMilestone[];
  readonly cooldownMs: bigint;
  /** 1..12,800 living actors. */
  readonly maxPopulation: number;
}

export interface LifecycleSeason {
  readonly name: string;
  readonly startMs: bigint;
}

/** Optional seasonal hook: it only restricts the seasons in which conception may be attempted. */
export interface LifecycleSeasonalHook {
  readonly schemaVersion: 1;
  readonly yearLengthMs: bigint;
  readonly seasons: readonly LifecycleSeason[];
  readonly conceptionSeasons: readonly string[];
}

/** What one kind of actor follows: its stages, lifespan, death, reproduction and successor rule. */
export interface LifecycleKind {
  /** 2..16 stages. */
  readonly stages: readonly LifecycleStage[];
  /** Age at which an actor dies of old age; greater than the last stage start, at most 2^53. */
  readonly lifespanMs: bigint;
  /** Health at or below this value is death; 0..10000 and below `wellbeing.criticalHealth`. */
  readonly deathHealth: number;
  readonly reproduction: ReproductionPolicy;
  /** Null disables successor intents; otherwise the rule name carried by each intent. */
  readonly successorRule: string | null;
  readonly seasonal?: LifecycleSeasonalHook;
}

/** A lifecycle shared by the listed pinned archetypes (`id@version`), each in at most one kind. */
export interface LifecycleKindPolicy extends LifecycleKind {
  readonly archetypes: readonly string[];
}

/**
 * Versioned, optional world-behavior policy record; it requires a `wellbeing` record. An actor
 * whose archetype is in no kind has no lifecycle.
 */
export interface LifecyclePolicy {
  readonly schemaVersion: 2;
  /** 1..16 kinds. */
  readonly kinds: readonly LifecycleKindPolicy[];
}

export interface LifecycleGestation {
  readonly conceivedAt: SimTimeMs;
  readonly dueAt: SimTimeMs;
  readonly coParentId: ObjectId | null;
  readonly childId: ObjectId;
  /** Number of declared gestation milestones already passed. */
  readonly milestoneIndex: number;
}

export interface LifecycleDeath {
  /** The branch override in force at death, independent of later edits. */
  readonly authoredSuccessorRule?: string | null;
  readonly diedAt: SimTimeMs;
  readonly cause: LifecycleCause;
}

export interface LifecycleEntry {
  readonly objectId: ObjectId;
  readonly householdId: string;
  /**
   * 0..2 sorted unique parent object ids. A dead parent keeps a lineage entry until a full lineage
   * drops it (`moveDeadToLineage`); the id stays recorded here.
   */
  readonly parentIds: readonly ObjectId[];
  readonly generation: number;
  /** Signed birth time; founders may be born before time zero. */
  readonly bornAt: bigint;
  readonly stageIndex: number;
  readonly conceptions: number;
  readonly lastBirthAt: SimTimeMs | null;
  readonly gestation: LifecycleGestation | null;
  readonly death: LifecycleDeath | null;
}

/** A dead actor moved out of the counted state: its entry as it died, with its archetype. */
export interface LifecycleLineageEntry extends LifecycleEntry {
  readonly archetypeId: string;
  readonly gestation: null;
  readonly death: LifecycleDeath;
}

/** Present on `WorldState` exactly when the policy has a `lifecycle`; one entry per needs actor. */
export interface LifecycleState {
  readonly households: readonly string[];
  readonly entries: readonly LifecycleEntry[];
  /**
   * The dead moved out of `entries` and `state.entities` (sorted by object id, at most
   * `LIFECYCLE_MAX_LINEAGE`); absent until the first move, so earlier states keep their bytes.
   */
  readonly lineage?: readonly LifecycleLineageEntry[];
}

export type LifecycleEventData =
  | Readonly<{
      type: "lifecycle.conceived";
      payload: Readonly<{
        objectId: ObjectId;
        coParentId: ObjectId | null;
        childId: ObjectId;
        dueAt: SimTimeMs;
      }>;
    }>
  | Readonly<{
      type: "lifecycle.gestation-milestone";
      payload: Readonly<{
        objectId: ObjectId;
        childId: ObjectId;
        milestoneIndex: number;
        milestoneName: string;
      }>;
    }>
  | Readonly<{
      type: "lifecycle.born";
      payload: Readonly<{
        childId: ObjectId;
        gestatingParentId: ObjectId;
        coParentId: ObjectId | null;
      }>;
    }>
  | Readonly<{
      type: "lifecycle.stage-changed";
      payload: Readonly<{ objectId: ObjectId; stageIndex: number; stageName: string }>;
    }>
  | Readonly<{
      type: "lifecycle.died";
      /** `lost` is how many died, when the dead is a group of a declared kind. */
      payload: Readonly<{
        objectId: ObjectId;
        cause: LifecycleCause;
        health: number;
        lost?: AmountLoss;
      }>;
    }>
  | Readonly<{
      type: "lifecycle.successor-intended";
      payload: Readonly<{ objectId: ObjectId; successorId: ObjectId; rule: string }>;
    }>;

export const LIFECYCLE_POLICY_VERSION = 2;
export const LIFECYCLE_MAX_STAGES = 16;
export const LIFECYCLE_MAX_KINDS = 16;

/**
 * The most things one running world holds, whatever they are and pending births included (#1964): the
 * one place that says so.
 */
export const WORLD_MAX_THINGS = 12_800;
/** #1965 permits every slot to hold a resident. */
export const LIFECYCLE_MAX_ENTRIES = WORLD_MAX_THINGS;
/**
 * The most lives a state's records may hold. A place takes back whoever another turned away even when
 * it has filled up since, so only what enters or is made there is held to `LIFECYCLE_MAX_ENTRIES`.
 */
export const livesKept = ({
  place,
  entities,
}: {
  readonly place?: unknown;
  readonly entities?: readonly unknown[];
}): number =>
  place === undefined ? LIFECYCLE_MAX_ENTRIES : Math.max(WORLD_MAX_THINGS, entities?.length ?? 0);
/**
 * Decision (#358): eight full populations of the actor cap. Past it the earliest dead that no
 * entry names as a parent or co-parent leave the state; the journal keeps every life's events.
 */
export const LIFECYCLE_MAX_LINEAGE = 8 * LIFECYCLE_MAX_ENTRIES;
const MAX_SIM_TIME = (1n << 63n) - 1n;
const MIN_SIM_TIME = -(1n << 63n);
const MAX_DURATION = 1n << 53n;

/** Validation failure whose `path` is the full canonical path (`policy.lifecycle...` or `state.lifecycle...`). */
export class LifecycleValidationError extends EnvironmentValidationError {
  constructor(path: string, message: string) {
    super(path, message);
    this.name = "LifecycleValidationError";
  }
}

function fail(path: string, message: string): never {
  throw new LifecycleValidationError(path, message);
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
    if (typeof key !== "string" || (!keys.includes(key) && !optional.includes(key))) {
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

function array(value: unknown, path: string, minimum: number, maximum: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
    return fail(path, "expected an array");
  if (Reflect.ownKeys(value).length !== value.length + 1)
    return fail(path, "expected a dense array");
  if (value.length < minimum || value.length > maximum)
    return fail(path, `expected ${minimum} through ${maximum} entries`);
  return value as unknown[];
}

function name(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value
  )
    return fail(path, "expected a nonempty name without outer whitespace");
  return value;
}

function integer(value: unknown, path: string, minimum: number, maximum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < minimum ||
    value > maximum
  )
    return fail(path, `expected an integer from ${minimum} through ${maximum}`);
  return value;
}

function duration(value: unknown, path: string, minimum: bigint): bigint {
  if (typeof value !== "bigint" || value < minimum || value > MAX_DURATION)
    return fail(path, `expected a bigint duration from ${minimum} through 2^53`);
  return value;
}

function time(value: unknown, path: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > MAX_SIM_TIME)
    return fail(path, "expected nonnegative signed-64-bit simulation milliseconds");
  return value;
}

const KIND_KEYS = ["stages", "lifespanMs", "deathHealth", "reproduction", "successorRule"];

/** Validates an untrusted lifecycle policy record; throws `LifecycleValidationError`. */
export function validateLifecyclePolicy(
  value: unknown,
  wellbeing: WellbeingPolicy | undefined,
  path = "policy.lifecycle",
  /** False when the wellbeing record is refused itself: nothing is held to its critical health. */
  wellbeingRead = true,
): asserts value is LifecyclePolicy {
  // The version is checked first, so a record of another version is refused for it, not its fields.
  if (
    value !== null &&
    typeof value === "object" &&
    (value as { schemaVersion?: unknown }).schemaVersion !== LIFECYCLE_POLICY_VERSION
  )
    fail(`${path}.schemaVersion`, "unsupported lifecycle schema version");
  together<void>((attempt) => {
    const root = exactObject(value, ["schemaVersion", "kinds"], path, [], attempt);
    if (wellbeing === undefined) attempt(() => fail(path, "lifecycle requires a wellbeing record"));
    const claimed = new Set<string>();
    for (const [index, kind] of array(
      root.kinds,
      `${path}.kinds`,
      1,
      LIFECYCLE_MAX_KINDS,
    ).entries())
      attempt(() => {
        const at = `${path}.kinds[${index}]`;
        const fields = [...KIND_KEYS, "archetypes"];
        const record = exactObject(kind, fields, at, ["seasonal"], attempt);
        const archetypes = attempt(() =>
          array(record.archetypes, `${at}.archetypes`, 1, LIFECYCLE_MAX_ENTRIES),
        );
        for (const [position, archetype] of (archetypes ?? []).entries())
          attempt(() => {
            const id = name(archetype, `${at}.archetypes[${position}]`);
            if (claimed.has(id))
              fail(`${at}.archetypes[${position}]`, "an archetype is in one kind only");
            claimed.add(id);
          });
        validateKind(record, wellbeingRead ? wellbeing?.criticalHealth : undefined, at);
      });
  });
}

function validateKind(
  root: Record<string, unknown>,
  criticalHealth: number | undefined,
  path: string,
): void {
  together<void>((attempt) => {
    const stages = attempt(() => {
      const names = new Set<string>();
      const last = validateStarts(root.stages, `${path}.stages`, names);
      return { names, last };
    });
    attempt(() => {
      const lifespan = duration(root.lifespanMs, `${path}.lifespanMs`, 1n);
      if (stages && lifespan <= stages.last)
        fail(`${path}.lifespanMs`, "the lifespan must exceed the last stage start");
    });
    attempt(() => {
      const deathHealth = integer(root.deathHealth, `${path}.deathHealth`, 0, 10_000);
      if (criticalHealth !== undefined && deathHealth >= criticalHealth)
        fail(`${path}.deathHealth`, "must be below the wellbeing critical health");
    });
    attempt(() => validateReproduction(root.reproduction, stages?.names, `${path}.reproduction`));
    if (root.successorRule !== null)
      attempt(() => name(root.successorRule, `${path}.successorRule`));
    if (Object.hasOwn(root, "seasonal")) validateSeasonal(root.seasonal, `${path}.seasonal`);
  });
}

/** Checks the stages, collecting their names, and gives the last one's start. */
function validateStarts(value: unknown, path: string, names: Set<string>): bigint {
  let previousStart = -1n;
  together<void>((attempt) => {
    for (const [index, stage] of array(value, path, 2, LIFECYCLE_MAX_STAGES).entries())
      attempt(() => {
        const at = `${path}[${index}]`;
        const record = exactObject(stage, ["name", "startsAtAgeMs"], at, [], attempt);
        attempt(() => {
          const stageName = name(record.name, `${at}.name`);
          if (names.has(stageName)) fail(`${at}.name`, "stage names must be unique");
          names.add(stageName);
        });
        const start = duration(record.startsAtAgeMs, `${at}.startsAtAgeMs`, 0n);
        const before = previousStart;
        previousStart = start;
        if (index === 0 && start !== 0n)
          fail(`${at}.startsAtAgeMs`, "the first stage starts at age 0");
        if (start <= before) fail(`${at}.startsAtAgeMs`, "stage starts must strictly increase");
      });
  });
  return previousStart;
}

/** The lifecycle an actor of this pinned archetype follows; `undefined` when its kind declares none. */
export function lifecycleForKind(
  policy: LifecyclePolicy,
  archetypeId: string,
): LifecycleKind | undefined {
  return policy.kinds.find((kind) => kind.archetypes.includes(archetypeId));
}

function validateReproduction(
  value: unknown,
  /** Absent when the stages could not be read: no stage is undeclared. */
  stageNames: ReadonlySet<string> | undefined,
  path: string,
): void {
  together<void>((attempt) => {
    const root = exactObject(
      value,
      [
        "fertileStages",
        "conceptionIntervalMs",
        "conceptionChance",
        "coParent",
        "gestationMs",
        "gestationMilestones",
        "cooldownMs",
        "maxPopulation",
      ],
      path,
      [],
      attempt,
    );
    attempt(() =>
      validateNamed(
        array(root.fertileStages, `${path}.fertileStages`, 1, LIFECYCLE_MAX_STAGES),
        `${path}.fertileStages`,
        stageNames,
        ["names an undeclared stage", "fertile stages must be unique"],
      ),
    );
    attempt(() => duration(root.conceptionIntervalMs, `${path}.conceptionIntervalMs`, 1n));
    attempt(() => integer(root.conceptionChance, `${path}.conceptionChance`, 0, 10_000));
    if (root.coParent !== "required" && root.coParent !== "none")
      attempt(() => fail(`${path}.coParent`, "expected required or none"));
    const gestation = attempt(() => duration(root.gestationMs, `${path}.gestationMs`, 1n));
    const milestones = attempt(() =>
      array(root.gestationMilestones, `${path}.gestationMilestones`, 0, 8),
    );
    const milestoneNames = new Set<string>();
    let previous = 0n;
    for (const [index, milestone] of (milestones ?? []).entries())
      attempt(() => {
        const at = `${path}.gestationMilestones[${index}]`;
        const record = exactObject(milestone, ["name", "atMs"], at, [], attempt);
        attempt(() => {
          const milestoneName = name(record.name, `${at}.name`);
          if (milestoneNames.has(milestoneName))
            fail(`${at}.name`, "milestone names must be unique");
          milestoneNames.add(milestoneName);
        });
        const atMs = duration(record.atMs, `${at}.atMs`, 0n);
        const before = previous;
        previous = atMs;
        if (atMs <= before || (gestation !== undefined && atMs >= gestation))
          fail(
            `${at}.atMs`,
            "milestones must lie strictly inside the gestation and strictly increase",
          );
      });
    attempt(() => duration(root.cooldownMs, `${path}.cooldownMs`, 0n));
    attempt(() => integer(root.maxPopulation, `${path}.maxPopulation`, 1, LIFECYCLE_MAX_ENTRIES));
  });
}

/** Checks a list of names, each once and one of `known`. */
function validateNamed(
  values: readonly unknown[],
  path: string,
  known: ReadonlySet<string> | undefined,
  [undeclared, repeated]: readonly [string, string],
): void {
  const seen = new Set<string>();
  together<void>((attempt) => {
    for (const [index, value] of values.entries())
      attempt(() => {
        const at = `${path}[${index}]`;
        const found = name(value, at);
        if (known?.has(found) === false) fail(at, undeclared);
        if (seen.has(found)) fail(at, repeated);
        seen.add(found);
      });
  });
}

function validateSeasonal(value: unknown, path: string): void {
  together<void>((attempt) => {
    const root = exactObject(
      value,
      ["schemaVersion", "yearLengthMs", "seasons", "conceptionSeasons"],
      path,
      [],
      attempt,
    );
    if (root.schemaVersion !== 1)
      attempt(() => fail(`${path}.schemaVersion`, "unsupported seasonal schema version"));
    const year = attempt(() => duration(root.yearLengthMs, `${path}.yearLengthMs`, 1n));
    const names = attempt(() => validateSeasons(root.seasons, `${path}.seasons`, year));
    validateNamed(
      array(root.conceptionSeasons, `${path}.conceptionSeasons`, 1, 16),
      `${path}.conceptionSeasons`,
      names,
      ["names an undeclared season", "conception seasons must be unique"],
    );
  });
}

function validateSeasons(value: unknown, path: string, year: bigint | undefined): Set<string> {
  const names = new Set<string>();
  let previous = -1n;
  together<void>((attempt) => {
    for (const [index, season] of array(value, path, 1, 16).entries())
      attempt(() => {
        const at = `${path}[${index}]`;
        const record = exactObject(season, ["name", "startMs"], at, [], attempt);
        attempt(() => {
          const seasonName = name(record.name, `${at}.name`);
          if (names.has(seasonName)) fail(`${at}.name`, "season names must be unique");
          names.add(seasonName);
        });
        const start = duration(record.startMs, `${at}.startMs`, 0n);
        const before = previous;
        previous = start;
        if (index === 0 && start !== 0n) fail(`${at}.startMs`, "the first season starts at 0");
        if (start <= before) fail(`${at}.startMs`, "season starts must strictly increase");
        if (year !== undefined && start >= year)
          fail(`${at}.startMs`, "season starts must lie inside the year");
      });
  });
  return names;
}

/** Validates an untrusted lifecycle state record; throws `LifecycleValidationError`. */
export function validateLifecycleState(
  value: unknown,
  path = "state.lifecycle",
  limit = LIFECYCLE_MAX_ENTRIES,
  householdLimit = limit,
): asserts value is LifecycleState {
  const root = exactObject(value, ["households", "entries"], path, ["lineage"]);
  const households = array(root.households, `${path}.households`, 0, householdLimit);
  let previousHousehold: string | undefined;
  for (const [index, household] of households.entries()) {
    const id = name(household, `${path}.households[${index}]`);
    if (previousHousehold !== undefined && !(previousHousehold < id))
      fail(`${path}.households`, "households must be unique and sorted");
    previousHousehold = id;
  }
  validateEntries(array(root.entries, `${path}.entries`, 0, limit), `${path}.entries`, false);
  // A lineage the previous state already validated is shared, frozen, and skipped (sealed-lineage.ts).
  if (Object.hasOwn(root, "lineage") && !isSealedLifecycleLineage(root.lineage))
    validateEntries(
      array(root.lineage, `${path}.lineage`, 1, LIFECYCLE_MAX_LINEAGE),
      `${path}.lineage`,
      true,
    );
}

const ENTRY_KEYS = [
  "objectId",
  "householdId",
  "parentIds",
  "generation",
  "bornAt",
  "stageIndex",
  "conceptions",
  "lastBirthAt",
  "gestation",
  "death",
];

function validateEntries(entries: readonly unknown[], path: string, lineage: boolean): void {
  let previous: string | undefined;
  for (const [index, entry] of entries.entries()) {
    const at = `${path}[${index}]`;
    const record = exactObject(entry, lineage ? [...ENTRY_KEYS, "archetypeId"] : ENTRY_KEYS, at);
    const id = name(record.objectId, `${at}.objectId`);
    if (previous !== undefined && !(previous < id))
      fail(path, "entries must be unique and in object id order");
    previous = id;
    if (lineage) {
      name(record.archetypeId, `${at}.archetypeId`);
      if (record.death === null) fail(`${at}.death`, "a lineage entry is dead");
      if (record.gestation !== null) fail(`${at}.gestation`, "a lineage entry does not gestate");
    }
    name(record.householdId, `${at}.householdId`);
    const parents = array(record.parentIds, `${at}.parentIds`, 0, 2);
    let previousParent: string | undefined;
    for (const [parentIndex, parent] of parents.entries()) {
      const parentId = name(parent, `${at}.parentIds[${parentIndex}]`);
      if (parentId === id)
        fail(`${at}.parentIds[${parentIndex}]`, "an object is not its own parent");
      if (previousParent !== undefined && !(previousParent < parentId))
        fail(`${at}.parentIds`, "parent ids must be unique and sorted");
      previousParent = parentId;
    }
    integer(record.generation, `${at}.generation`, 0, 1_000_000);
    if (
      typeof record.bornAt !== "bigint" ||
      record.bornAt < MIN_SIM_TIME ||
      record.bornAt > MAX_SIM_TIME
    )
      fail(`${at}.bornAt`, "expected a signed-64-bit simulation time bigint");
    integer(record.stageIndex, `${at}.stageIndex`, 0, LIFECYCLE_MAX_STAGES - 1);
    integer(record.conceptions, `${at}.conceptions`, 0, Number.MAX_SAFE_INTEGER);
    if (record.lastBirthAt !== null) time(record.lastBirthAt, `${at}.lastBirthAt`);
    if (record.gestation !== null) {
      const gestationPath = `${at}.gestation`;
      const gestation = exactObject(
        record.gestation,
        ["conceivedAt", "dueAt", "coParentId", "childId", "milestoneIndex"],
        gestationPath,
      );
      const conceivedAt = time(gestation.conceivedAt, `${gestationPath}.conceivedAt`);
      const dueAt = time(gestation.dueAt, `${gestationPath}.dueAt`);
      if (dueAt <= conceivedAt) fail(`${gestationPath}.dueAt`, "must lie after the conception");
      if (gestation.coParentId !== null) name(gestation.coParentId, `${gestationPath}.coParentId`);
      name(gestation.childId, `${gestationPath}.childId`);
      integer(gestation.milestoneIndex, `${gestationPath}.milestoneIndex`, 0, 8);
    }
    if (record.death !== null) {
      const deathPath = `${at}.death`;
      const death = exactObject(record.death, ["diedAt", "cause"], deathPath, [
        "authoredSuccessorRule",
      ]);
      if (death.authoredSuccessorRule != null)
        name(death.authoredSuccessorRule, `${deathPath}.authoredSuccessorRule`);
      time(death.diedAt, `${deathPath}.diedAt`);
      if (death.cause !== "lifespan" && death.cause !== "health")
        fail(`${deathPath}.cause`, "unsupported cause of death");
    }
  }
}

/** The index of the stage reached at `atTime` for an actor born at `bornAt`; stage 0 before birth. */
export function deriveLifecycleStage(
  policy: Pick<LifecycleKind, "stages">,
  bornAt: bigint,
  atTime: bigint,
): number {
  const age = atTime - bornAt;
  let stage = 0;
  for (const [index, candidate] of policy.stages.entries())
    if (candidate.startsAtAgeMs <= age) stage = index;
  return stage;
}

/** The index of the season in force at `atTime`, anchored at simulation time 0. */
export function deriveLifecycleSeason(
  hook: Pick<LifecycleSeasonalHook, "yearLengthMs" | "seasons">,
  atTime: bigint,
): number {
  const into = ((atTime % hook.yearLengthMs) + hook.yearLengthMs) % hook.yearLengthMs;
  let season = 0;
  for (const [index, candidate] of hook.seasons.entries())
    if (candidate.startMs <= into) season = index;
  return season;
}

type LifecyclePolicyHost = Readonly<{
  wellbeing?: WellbeingPolicy;
  lifecycle?: LifecyclePolicy;
}>;
type LifecycleStateHost = Readonly<{
  /** In one place of a world, whose people may have kin in another. */
  place?: unknown;
  simulationTime: SimTimeMs;
  wellbeing?: WellbeingState;
  lifecycle?: LifecycleState;
  entities: readonly WorldEntity[];
}>;

/**
 * Returns the offending canonical path when the lifecycle state record and the policy disagree, or
 * `undefined` when they agree. Entries are exactly one per needs actor in object id order; each
 * stage is the one its age reaches (frozen at death), parents and households resolve, the death
 * record agrees with the entity's Lifecycle status, and nobody living is past a death condition.
 */
export function lifecycleDisagreement(
  policy: LifecyclePolicyHost,
  state: LifecycleStateHost,
): string | undefined {
  const declared = policy.lifecycle;
  const record = state.lifecycle;
  if (declared === undefined) return record === undefined ? undefined : "state.lifecycle";
  if (record === undefined) return "state.lifecycle";
  const actors = state.entities.filter((entity) => entity.actor !== undefined);
  if (record.entries.length !== actors.length) return "state.lifecycle.entries";
  for (const [index, actor] of actors.entries())
    if (record.entries[index]!.objectId !== actor.objectId) return "state.lifecycle.entries";
  const lineage = record.lineage ?? [];
  const known = new Set(record.entries.map((entry) => entry.objectId));
  const households = new Set(record.households);
  const entityIds = lineage.length === 0 ? known : new Set(state.entities.map((e) => e.objectId));
  for (const [index, dead] of lineage.entries()) {
    const at = `state.lifecycle.lineage[${index}]`;
    if (known.has(dead.objectId) || entityIds.has(dead.objectId)) return `${at}.objectId`;
    if (!households.has(dead.householdId)) return `${at}.householdId`;
  }
  for (const dead of lineage) known.add(dead.objectId);
  const now = state.simulationTime;
  for (const [index, entry] of record.entries.entries()) {
    const at = `state.lifecycle.entries[${index}]`;
    const actor = actors[index]!;
    const dead = actor.lifecycle?.status === "dead";
    if ((entry.death !== null) !== dead) return `${at}.death`;
    const kind = lifecycleForKind(declared, actor.archetypeId);
    // The dead are frozen at the millisecond before they died: a death precedes a same-time stage change.
    const stageTime =
      entry.death === null || entry.death.diedAt > now ? now : entry.death.diedAt - 1n;
    if (
      entry.stageIndex !==
      (kind === undefined ? 0 : deriveLifecycleStage(kind, entry.bornAt, stageTime))
    )
      return `${at}.stageIndex`;
    if (state.place === undefined && entry.parentIds.some((parentId) => !known.has(parentId)))
      return `${at}.parentIds`;
    if (!households.has(entry.householdId)) return `${at}.householdId`;
    if (kind === undefined) {
      if (entry.death !== null || entry.gestation !== null) return `${at}.death`;
      continue;
    }
    if (entry.death !== null) {
      if (entry.gestation !== null) return `${at}.gestation`;
      continue;
    }
    if (entry.bornAt + kind.lifespanMs <= now) return `${at}.death`;
    // Both records are in actor order. Keep matching by identity even for malformed inputs.
    const needs = policy.wellbeing === undefined ? undefined : state.wellbeing?.entries;
    const paired = needs?.[index];
    const health =
      paired?.objectId === entry.objectId
        ? paired.health
        : needs?.find((candidate) => candidate.objectId === entry.objectId)?.health;
    if (health !== undefined && health <= kind.deathHealth) return `${at}.death`;
    const gestation = entry.gestation;
    if (gestation !== null) {
      const reproduction = kind.reproduction;
      if (gestation.dueAt !== gestation.conceivedAt + reproduction.gestationMs)
        return `${at}.gestation.dueAt`;
      if (gestation.dueAt <= now || gestation.conceivedAt > now) return `${at}.gestation.dueAt`;
      if (gestation.coParentId !== null && !known.has(gestation.coParentId))
        return `${at}.gestation.coParentId`;
      let passed = 0;
      for (const milestone of reproduction.gestationMilestones)
        if (gestation.conceivedAt + milestone.atMs <= now) passed += 1;
      if (gestation.milestoneIndex !== passed) return `${at}.gestation.milestoneIndex`;
    }
  }
  return undefined;
}

/** One life in the lifecycle record: a counted entry or a lineage entry. */
export type LifecycleLife = LifecycleEntry | LifecycleLineageEntry;

/** A recorded parent whose lineage entry a full lineage dropped (`moveDeadToLineage`). */
export interface EvictedLifecycleParent {
  readonly objectId: ObjectId;
  readonly status: "evicted";
}

export interface LifecycleLinks {
  /** The object's entity; `undefined` once it has moved to the lineage. */
  readonly entity: WorldEntity | undefined;
  readonly entry: LifecycleLife;
  /** Parent lives in parent id order, living or dead; `evicted` once the lineage dropped one. */
  readonly parents: readonly (LifecycleLife | EvictedLifecycleParent)[];
  readonly householdId: string;
  /** Every object id with the same household, in object id order, living or dead. */
  readonly householdMembers: readonly ObjectId[];
}

/** The entry of a living or dead object, in `entries` or the lineage; `undefined` if unknown. */
export function findLifecycleLife(
  lifecycle: LifecycleState | undefined,
  objectId: string,
): LifecycleLife | undefined {
  return (
    lifecycle?.entries.find((candidate) => candidate.objectId === objectId) ??
    lifecycle?.lineage?.find((candidate) => candidate.objectId === objectId)
  );
}

/**
 * Resolves an object's lifecycle entry, parents and household from `entries` and the lineage, so
 * links resolve after a parent has died and left the counted state. A parent a full lineage
 * dropped resolves as `evicted`. Returns `undefined` for an unknown object or an unknown household.
 */
export function resolveLifecycleLinks(
  state: Readonly<{ entities: readonly WorldEntity[]; lifecycle?: LifecycleState }>,
  objectId: ObjectId,
): LifecycleLinks | undefined {
  const lifecycle = state.lifecycle;
  if (lifecycle === undefined) return undefined;
  const entry = findLifecycleLife(lifecycle, objectId);
  if (entry === undefined) return undefined;
  const entity = findEntity(state.entities, objectId);
  if (entity === undefined && !("archetypeId" in entry)) return undefined;
  const parents = entry.parentIds.map(
    (parentId): LifecycleLife | EvictedLifecycleParent =>
      findLifecycleLife(lifecycle, parentId) ??
      Object.freeze({ objectId: parentId, status: "evicted" }),
  );
  if (!lifecycle.households.includes(entry.householdId)) return undefined;
  const householdMembers = [...lifecycle.entries, ...(lifecycle.lineage ?? [])]
    .filter((candidate) => candidate.householdId === entry.householdId)
    .map((candidate) => candidate.objectId)
    .sort((left, right) => (left === right ? 0 : left < right ? -1 : 1));
  return Object.freeze({
    entity,
    entry,
    parents: Object.freeze(parents),
    householdId: entry.householdId,
    householdMembers: Object.freeze(householdMembers),
  });
}

type CompactableState = Readonly<{
  entities: readonly WorldEntity[];
  wellbeing?: WellbeingState;
  lifecycle?: LifecycleState;
}>;

/** What a world holds outside the part of it a state is; nothing, for a whole state. */
export interface Elsewhere {
  readonly things: number;
  readonly assetBindings: number;
  /** How many of those things an act made. */
  readonly made: number;
  /** Whether a thing outside the part has this id. */
  readonly holds: (objectId: string) => boolean;
  /** Whether a record outside the part names this id anywhere in it. */
  readonly names: (objectId: string) => boolean;
  /** Whether two different players have ever been in the whole world. */
  readonly shared: boolean;
  /** Whether an individual outside the part has this name. */
  readonly individual: (name: string) => boolean;
}
export const NOTHING_ELSEWHERE: Elsewhere = Object.freeze({
  things: 0,
  assetBindings: 0,
  made: 0,
  shared: false,
  holds: () => false,
  names: () => false,
  individual: () => false,
});

function collectStrings(value: unknown, into: Set<string>): void {
  if (typeof value === "string") into.add(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
  else if (value !== null && typeof value === "object")
    for (const item of Object.values(value)) collectStrings(item, into);
}

/**
 * The dead that can leave the counted state: a needs actor with a death record and Lifecycle
 * status `dead` whose object id no other part of the state names (outside its own entity, its
 * wellbeing entry and the lifecycle record). One question of the things' index and of `elsewhere`
 * for each; sorted by object id.
 */
export function removableLifecycleDead<S extends CompactableState>(
  state: S,
  elsewhere: Elsewhere = NOTHING_ELSEWHERE,
): readonly ObjectId[] {
  const lifecycle = state.lifecycle;
  if (lifecycle === undefined) return [];
  const dead = new Set<string>();
  for (const entry of lifecycle.entries) if (entry.death !== null) dead.add(entry.objectId);
  for (const id of dead) {
    const entity = findEntity(state.entities, id);
    if (entity !== undefined && entity.lifecycle?.status !== "dead") dead.delete(id);
  }
  if (dead.size === 0) return [];
  const named = new Set<string>();
  for (const [key, value] of Object.entries(state)) {
    if (key === "lifecycle" || key === "entities") continue;
    if (key === "wellbeing") {
      for (const entry of state.wellbeing?.entries ?? [])
        if (!dead.has(entry.objectId)) collectStrings(entry, named);
    } else collectStrings(value, named);
  }
  return [...dead]
    .filter(
      (id) =>
        !named.has(id) &&
        ![...entitiesMentioning(state.entities, id)].some((by) => !dead.has(by)) &&
        !elsewhere.names(id),
    )
    .sort() as ObjectId[];
}

/**
 * Moves every removable dead actor (`removableLifecycleDead`) out of `entities`, `wellbeing` and
 * `lifecycle.entries` into `lifecycle.lineage`, then keeps the lineage within
 * `LIFECYCLE_MAX_LINEAGE` by dropping the earliest dead of the earlier lineage (by death time,
 * then object id) that no remaining entry names as a parent or gestating co-parent. Returns the state unchanged when
 * nothing can move. Pure and deterministic.
 */
export function moveDeadToLineage<S extends CompactableState>(
  state: S,
  elsewhere: Elsewhere = NOTHING_ELSEWHERE,
): S {
  const lifecycle = state.lifecycle;
  const removable = new Set<string>(removableLifecycleDead(state, elsewhere));
  if (lifecycle === undefined || removable.size === 0) return state;
  const entries = lifecycle.entries.filter((entry) => !removable.has(entry.objectId));
  const moved = lifecycle.entries
    .filter((entry) => removable.has(entry.objectId))
    .map(
      (entry): LifecycleLineageEntry => ({
        ...entry,
        gestation: null,
        death: entry.death!,
        archetypeId: findEntity(state.entities, entry.objectId)!.archetypeId,
      }),
    );
  const earlier = lifecycle.lineage ?? [];
  let lineage = [...earlier, ...moved];
  if (lineage.length > LIFECYCLE_MAX_LINEAGE) {
    const pinned = new Set<string>();
    for (const entry of entries) {
      for (const parentId of entry.parentIds) pinned.add(parentId);
      if (entry.gestation?.coParentId != null) pinned.add(entry.gestation.coParentId);
    }
    // Only earlier lineage entries leave: an entity never disappears in the same step it moves.
    const evict = new Set(
      earlier
        .filter((dead) => !pinned.has(dead.objectId))
        .sort((left, right) =>
          left.death.diedAt !== right.death.diedAt
            ? left.death.diedAt < right.death.diedAt
              ? -1
              : 1
            : left.objectId < right.objectId
              ? -1
              : 1,
        )
        .slice(0, lineage.length - LIFECYCLE_MAX_LINEAGE)
        .map((dead) => dead.objectId),
    );
    lineage = lineage.filter((dead) => !evict.has(dead.objectId));
  }
  lineage.sort((left, right) => (left.objectId < right.objectId ? -1 : 1));
  return {
    ...state,
    entities: withEntities(
      state.entities,
      [...removable].map((id) => [id, undefined]),
    ),
    ...(state.wellbeing === undefined
      ? {}
      : {
          wellbeing: {
            ...state.wellbeing,
            entries: state.wellbeing.entries.filter((entry) => !removable.has(entry.objectId)),
          },
        }),
    lifecycle: { ...lifecycle, entries, lineage },
  };
}
