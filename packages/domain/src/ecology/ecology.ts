import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import { findEntity } from "../entity-list.js";
import { type EnvironmentPolicy, EnvironmentValidationError } from "../environment/environment.js";
import { type Attempt, stopAtFirst, together } from "../faults.js";
import type { WorldEntity } from "../world.js";

/** Material kinds retained for historical journal decoding. */
export type EcologyResourceKind = "food" | "water";

export interface EcologyPerishable {
  readonly objectId: ObjectId;
  /** Positive shelf life of the food the holder holds, in simulation milliseconds. */
  readonly shelfLifeMs: bigint;
}

export interface EcologyStage {
  /** Pack data, unique within the plant. */
  readonly name: string;
  /** Growing milliseconds at which the stage begins; the first stage's threshold is 0. */
  readonly thresholdMs: bigint;
  /** Food produced once when this noninitial stage is reached, held by the plant. */
  readonly yield?: Readonly<{ quantity: number }>;
  /** On entering this noninitial stage, all food the plant holds is removed; never with `yield`. */
  readonly spoils?: true;
}

export interface EcologyPlant {
  readonly objectId: ObjectId;
  /** Light band names of the environment under which the plant grows. */
  readonly growingLightBands: readonly string[];
  readonly stages: readonly EcologyStage[];
}

/** A bounded water holder with an explicit weather cause. */
export interface EcologyWaterHolder {
  readonly objectId: ObjectId;
  readonly capacity: number;
  /** Units/hour at full rain and no shelter. */
  readonly catchment: number;
  /** Units/hour removed independently of rain. */
  readonly evaporationPerHour: number;
}

export interface EcologyWaterState {
  readonly objectId: ObjectId;
  readonly collectionRemainder: bigint;
  readonly evaporationRemainder: bigint;
  readonly integratedAt: SimTimeMs;
}

/** Versioned, optional world-behavior policy record; it requires an `environment` record. */
export interface EcologyPolicy {
  readonly waterHolders?: readonly EcologyWaterHolder[];
  readonly schemaVersion: 1;
  readonly perishables: readonly EcologyPerishable[];
  readonly plants: readonly EcologyPlant[];
}

export interface EcologyPerishableState {
  readonly objectId: ObjectId;
  /** The time the holder's current food arrived, or `null` when it is empty. */
  readonly arrivedAt: SimTimeMs | null;
}

export interface EcologyPlantState {
  readonly objectId: ObjectId;
  readonly stage: number;
  readonly growingMs: bigint;
  readonly wetness: number;
  readonly wetnessRemainder: bigint;
  readonly integratedAt: SimTimeMs;
}

/** Present on `WorldState` exactly when the policy has an `ecology`; entries are in policy order. */
export interface EcologyState {
  readonly waterHolders?: readonly EcologyWaterState[];
  readonly perishables: readonly EcologyPerishableState[];
  readonly plants: readonly EcologyPlantState[];
}

export type EcologyEventData =
  | Readonly<{
      type: "resource.weather-integrated";
      payload: EcologyWaterState & Readonly<{ collected: number; evaporated: number }>;
    }>
  | Readonly<{
      type: "resource.appeared";
      payload: Readonly<{ objectId: ObjectId; kind: EcologyResourceKind; quantity: number }>;
    }>
  | Readonly<{
      type: "resource.spoiled";
      payload: Readonly<{ objectId: ObjectId; kind: "food"; quantity: number }>;
    }>
  | Readonly<{
      type: "growth.stage-changed";
      payload: Readonly<{
        objectId: ObjectId;
        stageIndex: number;
        stageName: string;
        yield?: Readonly<{ quantity: number }>;
        /** The food a spoiling stage removed; absent when the plant held none. */
        spoiled?: Readonly<{ quantity: number }>;
      }>;
    }>
  | Readonly<{
      type: "growth.integrated";
      payload: Readonly<{
        objectId: ObjectId;
        growingMs: bigint;
        wetness: number;
        wetnessRemainder: bigint;
        integratedAt: SimTimeMs;
      }>;
    }>;

export const ECOLOGY_POLICY_VERSION = 1;
export const MAX_ECOLOGY_ENTRIES = 64;
export const MIN_PLANT_STAGES = 2;
export const MAX_PLANT_STAGES = 16;
/** Durations, first times and growth thresholds are bigints of at most 2^53. */
export const MAX_ECOLOGY_DURATION_MS = 1n << 53n;
const MAX_SIM_TIME = (1n << 63n) - 1n;
const MAX_WETNESS_REMAINDER = MAX_SIM_TIME * 100_000_000n;

/** Validation failure whose `path` is the full canonical path (`policy.ecology...` or `state.ecology...`). */
export class EcologyValidationError extends EnvironmentValidationError {
  constructor(path: string, message: string) {
    super(path, message);
    this.name = "EcologyValidationError";
  }
}

function fail(path: string, message: string): never {
  throw new EcologyValidationError(path, message);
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

function list(value: unknown, path: string, minimum: number, maximum: number): readonly unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
    return fail(path, "expected an array");
  if (Reflect.ownKeys(value).length !== value.length + 1)
    return fail(path, "expected a dense array");
  if (value.length < minimum || value.length > maximum)
    return fail(path, `expected ${minimum} to ${maximum} entries`);
  return value as readonly unknown[];
}

function positive(value: unknown, path: string): bigint {
  if (typeof value !== "bigint" || value <= 0n || value > MAX_ECOLOGY_DURATION_MS)
    return fail(path, "expected a positive bigint within range");
  return value;
}

function safeInteger(value: unknown, path: string, minimum: number, maximum: number): number {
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

/**
 * Validates an untrusted ecology policy record; throws `EcologyValidationError`. Ecology is allowed
 * only with an environment record, whose phases declare every growing light band.
 */
export function validateEcologyPolicy(
  value: unknown,
  environment: EnvironmentPolicy | undefined,
  path = "policy.ecology",
  /** False when the environment is refused itself: no light band is then unknown. */
  environmentRead = true,
): asserts value is EcologyPolicy {
  together<void>((attempt) => {
    const root = exactObject(
      value,
      ["schemaVersion", "perishables", "plants"],
      path,
      ["waterHolders"],
      attempt,
    );
    if (root.schemaVersion !== ECOLOGY_POLICY_VERSION)
      attempt(() => fail(`${path}.schemaVersion`, "unsupported ecology schema version"));
    if (environment === undefined)
      attempt(() => fail(path, "ecology requires an environment record"));
    const bands =
      environment && environmentRead
        ? new Set(environment.phases?.map((phase) => phase.lightBand))
        : undefined;
    const items = (key: string) =>
      (attempt(() => list(root[key], `${path}.${key}`, 0, MAX_ECOLOGY_ENTRIES)) ?? []).entries();
    const perishableIds = new Set<string>();
    const plantIds = new Set<string>();
    for (const [index, entry] of items("perishables"))
      attempt(() => {
        const at = `${path}.perishables[${index}]`;
        const holder = exactObject(entry, ["objectId", "shelfLifeMs"], at, [], attempt);
        attempt(() => {
          const id = name(holder.objectId, `${at}.objectId`);
          if (perishableIds.has(id))
            fail(`${at}.objectId`, "perishable holder object ids must be unique");
          perishableIds.add(id);
        });
        positive(holder.shelfLifeMs, `${at}.shelfLifeMs`);
      });
    const waterIds = new Set<string>();
    if (root.waterHolders !== undefined)
      for (const [index, entry] of items("waterHolders"))
        attempt(() => {
          const at = `${path}.waterHolders[${index}]`;
          const fields = ["objectId", "capacity", "catchment", "evaporationPerHour"];
          const holder = exactObject(entry, fields, at, [], attempt);
          attempt(() => {
            const id = name(holder.objectId, `${at}.objectId`);
            if (waterIds.has(id) || perishableIds.has(id))
              fail(
                `${at}.objectId`,
                "weather holders must be unique and separate from perishables",
              );
            waterIds.add(id);
          });
          const amount = (key: string, minimum: number) =>
            attempt(() =>
              safeInteger(holder[key], `${at}.${key}`, minimum, Number.MAX_SAFE_INTEGER),
            );
          amount("capacity", 1);
          amount("catchment", 0);
          amount("evaporationPerHour", 0);
        });
    for (const [index, entry] of items("plants"))
      attempt(() => {
        const at = `${path}.plants[${index}]`;
        const fields = ["objectId", "growingLightBands", "stages"];
        const plant = exactObject(entry, fields, at, [], attempt);
        attempt(() => {
          const id = name(plant.objectId, `${at}.objectId`);
          if (plantIds.has(id)) fail(`${at}.objectId`, "plant object ids must be unique");
          plantIds.add(id);
          if (perishableIds.has(id) || waterIds.has(id))
            fail(`${at}.objectId`, "a plant is never also a perishable or weather holder");
        });
        attempt(() => checkBands(plant.growingLightBands, `${at}.growingLightBands`, bands));
        checkStages(plant.stages, `${at}.stages`);
      });
  });
}

function checkBands(value: unknown, path: string, known: ReadonlySet<string> | undefined): void {
  const seen = new Set<string>();
  together<void>((attempt) => {
    for (const [index, band] of list(value, path, 1, MAX_ECOLOGY_ENTRIES).entries())
      attempt(() => {
        const label = name(band, `${path}[${index}]`);
        if (seen.has(label)) fail(`${path}[${index}]`, "light bands must be unique");
        seen.add(label);
        if (known?.has(label) === false)
          fail(`${path}[${index}]`, "no environment phase declares the light band");
      });
  });
}

function checkStages(value: unknown, path: string): void {
  const names = new Set<string>();
  let previous = -1n;
  let totalYield = 0n;
  together<void>((attempt) => {
    for (const [index, entry] of list(value, path, MIN_PLANT_STAGES, MAX_PLANT_STAGES).entries())
      attempt(() => {
        const at = `${path}[${index}]`;
        const fields = ["name", "thresholdMs"];
        const stage = exactObject(entry, fields, at, ["yield", "spoils"], attempt);
        if (stage.spoils !== undefined)
          attempt(() => {
            if (stage.spoils !== true) fail(`${at}.spoils`, "expected true when present");
            if (index === 0) fail(`${at}.spoils`, "the initial stage cannot spoil");
            if (stage.yield !== undefined) fail(`${at}.spoils`, "a stage cannot yield and spoil");
          });
        if (stage.yield !== undefined) {
          if (index === 0) attempt(() => fail(`${at}.yield`, "the initial stage cannot yield"));
          attempt(() => {
            const { quantity } = exactObject(stage.yield, ["quantity"], `${at}.yield`, [], attempt);
            totalYield += BigInt(
              safeInteger(quantity, `${at}.yield.quantity`, 1, Number.MAX_SAFE_INTEGER),
            );
            if (totalYield > BigInt(Number.MAX_SAFE_INTEGER))
              fail(`${at}.yield.quantity`, "total plant yield exceeds the material quantity range");
          });
        }
        attempt(() => {
          const label = name(stage.name, `${at}.name`);
          if (names.has(label)) fail(`${at}.name`, "stage names must be unique");
          names.add(label);
        });
        const threshold = stage.thresholdMs;
        if (typeof threshold !== "bigint" || threshold < 0n || threshold > MAX_ECOLOGY_DURATION_MS)
          return fail(`${at}.thresholdMs`, "expected a nonnegative bigint threshold within range");
        const before = previous;
        previous = threshold;
        if (index === 0 && threshold !== 0n)
          fail(`${at}.thresholdMs`, "the first stage threshold must be 0");
        if (threshold <= before) fail(`${at}.thresholdMs`, "thresholds must strictly increase");
      });
  });
}

// Entries frozen before they were read that passed; their fields are primitives, so they cannot
// change or fail later.
const validWaterStates = new WeakSet<object>();
const validPerishableStates = new WeakSet<object>();
const validPlantStates = new WeakSet<object>();

/** Validates the shape of an untrusted ecology state record; throws `EcologyValidationError`. */
export function validateEcologyState(
  value: unknown,
  path = "state.ecology",
): asserts value is EcologyState {
  const root = exactObject(value, ["perishables", "plants"], path, ["waterHolders"]);
  if (root.waterHolders !== undefined)
    for (const [index, value] of list(
      root.waterHolders,
      `${path}.waterHolders`,
      0,
      MAX_ECOLOGY_ENTRIES,
    ).entries()) {
      if (validWaterStates.has(value as object)) continue;
      const frozen = Object.isFrozen(value);
      const at = `${path}.waterHolders[${index}]`;
      const entry = exactObject(
        value,
        ["objectId", "collectionRemainder", "evaporationRemainder", "integratedAt"],
        at,
      );
      name(entry.objectId, `${at}.objectId`);
      for (const [key, limit] of [
        ["collectionRemainder", 360_000_000_000_000n],
        ["evaporationRemainder", 3_600_000n],
        ["integratedAt", MAX_SIM_TIME + 1n],
      ] as const)
        if (typeof entry[key] !== "bigint" || entry[key] < 0n || entry[key] >= limit)
          fail(`${at}.${key}`, "expected a nonnegative bigint within range");
      if (frozen) validWaterStates.add(value as object);
    }
  for (const [index, entry] of list(
    root.perishables,
    `${path}.perishables`,
    0,
    MAX_ECOLOGY_ENTRIES,
  ).entries()) {
    if (validPerishableStates.has(entry as object)) continue;
    const frozen = Object.isFrozen(entry);
    const at = `${path}.perishables[${index}]`;
    const holder = exactObject(entry, ["objectId", "arrivedAt"], at);
    name(holder.objectId, `${at}.objectId`);
    const arrived = holder.arrivedAt;
    if (arrived !== null && (typeof arrived !== "bigint" || arrived < 0n || arrived > MAX_SIM_TIME))
      fail(`${at}.arrivedAt`, "expected null or a nonnegative bigint time");
    if (frozen) validPerishableStates.add(entry as object);
  }
  for (const [index, entry] of list(
    root.plants,
    `${path}.plants`,
    0,
    MAX_ECOLOGY_ENTRIES,
  ).entries()) {
    if (validPlantStates.has(entry as object)) continue;
    const frozen = Object.isFrozen(entry);
    const at = `${path}.plants[${index}]`;
    const plant = exactObject(
      entry,
      ["objectId", "stage", "growingMs", "wetness", "wetnessRemainder", "integratedAt"],
      at,
    );
    name(plant.objectId, `${at}.objectId`);
    safeInteger(plant.stage, `${at}.stage`, 0, MAX_PLANT_STAGES - 1);
    if (
      typeof plant.growingMs !== "bigint" ||
      plant.growingMs < 0n ||
      plant.growingMs > MAX_SIM_TIME
    )
      fail(`${at}.growingMs`, "expected a nonnegative bigint");
    safeInteger(plant.wetness, `${at}.wetness`, 0, 10_000);
    if (
      typeof plant.wetnessRemainder !== "bigint" ||
      plant.wetnessRemainder < 0n ||
      plant.wetnessRemainder >= MAX_WETNESS_REMAINDER
    )
      fail(`${at}.wetnessRemainder`, "expected a nonnegative bigint within range");
    if (
      typeof plant.integratedAt !== "bigint" ||
      plant.integratedAt < 0n ||
      plant.integratedAt > MAX_SIM_TIME
    )
      fail(`${at}.integratedAt`, "expected a nonnegative bigint time");
    if (frozen) validPlantStates.add(entry as object);
  }
}

/** The stage index a plant is at after `growingMs` growing milliseconds (the last stage stays). */
export function plantStageIndex(plant: EcologyPlant, growingMs: bigint): number {
  let index = 0;
  for (const [stageIndex, stage] of plant.stages.entries())
    if (stage.thresholdMs <= growingMs) index = stageIndex;
  return index;
}

/** Whether a holder is active: no lifecycle component means active. */
export function entityIsActive(entity: Pick<WorldEntity, "lifecycle">): boolean {
  return entity.lifecycle === undefined || entity.lifecycle.status === "active";
}

/**
 * Derived freshness reading in basis points: `floor(10000 × remaining shelf life / shelf life)`
 * for a holder that holds food, reaching 0 at `arrivedAt + shelfLifeMs`; `null` for an empty holder.
 */
export function foodFreshnessBasisPoints(
  holder: Readonly<{ shelfLifeMs: bigint; arrivedAt: SimTimeMs | null; quantity: number }>,
  now: SimTimeMs,
): number | null {
  if (holder.quantity <= 0 || holder.arrivedAt === null) return null;
  let remaining = holder.arrivedAt + holder.shelfLifeMs - now;
  if (remaining < 0n) remaining = 0n;
  if (remaining > holder.shelfLifeMs) remaining = holder.shelfLifeMs;
  return Number((10_000n * remaining) / holder.shelfLifeMs);
}

export type ResourceAvailability = "available" | "unavailable";

/** Derived availability: `available` for a positive quantity, `unavailable` otherwise. */
export function resourceAvailability(
  resource: Readonly<{ quantity: number }> | undefined,
): ResourceAvailability {
  return resource !== undefined && resource.quantity > 0 ? "available" : "unavailable";
}

/**
 * Recomputes perishable arrival times after a quantity change: cleared when a holder is empty, set
 * (to `inherit` for the named holder, else `time`) when it goes from empty to holding food.
 */
export function settleArrivals(
  ecology: EcologyState | undefined,
  before: readonly WorldEntity[],
  after: readonly WorldEntity[],
  time: SimTimeMs,
  inherit?: Readonly<{ objectId: string; arrivedAt: SimTimeMs }>,
): EcologyState | undefined {
  if (ecology === undefined) return undefined;
  const quantity = (entities: readonly WorldEntity[], id: string): number =>
    findEntity(entities, id)?.resource?.quantity ?? 0;
  return {
    ...ecology,
    perishables: ecology.perishables.map((entry) => {
      const next = quantity(after, entry.objectId);
      if (next === 0) return entry.arrivedAt === null ? entry : { ...entry, arrivedAt: null };
      if (quantity(before, entry.objectId) > 0) return entry;
      return {
        ...entry,
        arrivedAt: inherit?.objectId === entry.objectId ? inherit.arrivedAt : time,
      };
    }),
  };
}

type EcologyPolicyHost = Readonly<{ environment?: EnvironmentPolicy; ecology?: EcologyPolicy }>;
type EcologyStateHost = Readonly<{
  /** In one place of a world, which lists its records by id: those who come and go keep no order. */
  place?: unknown;
  simulationTime: SimTimeMs;
  ecology?: EcologyState;
  entities: readonly WorldEntity[];
}>;

/**
 * Returns the offending canonical path when the ecology state record and the policy disagree at the
 * state's simulation time, or `undefined` when they agree. A policy without `ecology` requires a
 * state without one, and vice versa.
 */
export function ecologyDisagreement(
  policy: EcologyPolicyHost,
  state: EcologyStateHost,
): string | undefined {
  const declared = policy.ecology;
  const record = state.ecology;
  if (declared === undefined) return record === undefined ? undefined : "state.ecology";
  if (record === undefined) return "state.ecology";
  if (
    (declared.waterHolders === undefined) !== (record.waterHolders === undefined) ||
    (declared.waterHolders?.length ?? 0) !== (record.waterHolders?.length ?? 0)
  )
    return "state.ecology.waterHolders";
  for (const [index, holder] of (declared.waterHolders ?? []).entries()) {
    const problem = waterDisagreement(holder, index, record.waterHolders![index]!, state);
    if (problem !== undefined) return problem;
  }
  if (record.perishables.length !== declared.perishables.length) return "state.ecology.perishables";
  if (record.plants.length !== declared.plants.length) return "state.ecology.plants";
  for (const [index, holder] of declared.perishables.entries()) {
    const problem = perishableDisagreement(holder, index, record.perishables[index]!, state);
    if (problem !== undefined) return problem;
  }
  for (const [index, plant] of declared.plants.entries()) {
    const problem = plantDisagreement(plant, index, record.plants[index]!, state);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

type Declarations = Readonly<{
  waterHolders: ReadonlyMap<string, number>;
  perishables: ReadonlyMap<string, number>;
  plants: ReadonlyMap<string, number>;
  /** Whether a declared plant has a stage that spoils. */
  spoiling: boolean;
}>;

const declarationIndexes = new WeakMap<EcologyPolicy, Declarations>();

/**
 * Each declared object id's index in its list, and whether any plant spoils, built once per
 * policy. `prepareEcologyPolicy` builds them when a world is born or opened, so no act pays for it.
 */
function declarationsOf(declared: EcologyPolicy): Declarations {
  let found = declarationIndexes.get(declared);
  if (found === undefined) {
    const indexOf = (items: readonly { readonly objectId: string }[] | undefined) =>
      new Map((items ?? []).map((item, index) => [item.objectId as string, index]));
    found = Object.freeze({
      waterHolders: indexOf(declared.waterHolders),
      perishables: indexOf(declared.perishables),
      plants: indexOf(declared.plants),
      spoiling: declared.plants.some((plant) =>
        plant.stages.some((stage) => stage.spoils === true),
      ),
    });
    declarationIndexes.set(declared, found);
  }
  return found;
}

/**
 * Prepares what an act on a place reads of an ecology policy (its declarations by id, whether a
 * plant spoils) once, from the whole policy, so an act never traverses the declarations (#1964).
 * The policy is immutable once validated.
 */
export function prepareEcologyPolicy(declared: EcologyPolicy | undefined): void {
  if (declared !== undefined) declarationsOf(declared);
}

/**
 * The declared plants among `ids`, in declared order, found through the prepared policy's index:
 * the cost is that of `ids`, never of the declarations (#1964).
 */
export function declaredPlantsAmong(
  declared: EcologyPolicy,
  ids: Iterable<string>,
): readonly EcologyPolicy["plants"][number][] {
  const index = declarationsOf(declared).plants;
  const at: number[] = [];
  for (const id of ids) {
    const found = index.get(id);
    if (found !== undefined) at.push(found);
  }
  return at.sort((left, right) => left - right).map((found) => declared.plants[found]!);
}

/** Whether a declared plant has a stage that spoils, from the prepared policy. */
export function ecologySpoils(declared: EcologyPolicy | undefined): boolean {
  return declared === undefined ? false : declarationsOf(declared).spoiling;
}

/**
 * `ecologyDisagreement` for part of a world (#1964): the records `state` holds are compared with
 * their declarations, in declared order, and every declared thing `state` holds must have its record.
 * Declarations whose things `state` does not hold are not read, so the cost is the part's, not the
 * world's. A path names the declared index, which is the record's index in the whole state. Over a
 * whole state it agrees with `ecologyDisagreement` except that it does not ask every declared thing
 * to be there; that is asked whole when a world is born or restarted.
 */
export function ecologyPlaceDisagreement(
  policy: EcologyPolicyHost,
  state: EcologyStateHost,
): string | undefined {
  const declared = policy.ecology;
  const record = state.ecology;
  if (declared === undefined) return record === undefined ? undefined : "state.ecology";
  if (record === undefined) return "state.ecology";
  if ((declared.waterHolders === undefined) !== (record.waterHolders === undefined))
    return "state.ecology.waterHolders";
  const indexes = declarationsOf(declared);
  const lists = [
    ["waterHolders", declared.waterHolders ?? [], record.waterHolders ?? [], waterDisagreement],
    ["perishables", declared.perishables, record.perishables, perishableDisagreement],
    ["plants", declared.plants, record.plants, plantDisagreement],
  ] as const;
  for (const [name, items, entries, disagreement] of lists) {
    const index = indexes[name];
    let previous = -1;
    for (const [position, entry] of entries.entries()) {
      const at = index.get(entry.objectId);
      if (at === undefined || (state.place === undefined && at <= previous))
        return `state.ecology.${name}[${at ?? position}].objectId`;
      previous = at;
      const problem = (
        disagreement as (
          item: (typeof items)[number],
          at: number,
          entry: (typeof entries)[number],
          state: EcologyStateHost,
        ) => string | undefined
      )(items[at]!, at, entry, state);
      if (problem !== undefined) return problem;
    }
  }
  // Every declared thing the part holds keeps its record.
  for (const entity of state.entities)
    for (const [name, , entries] of lists) {
      const at = indexes[name].get(entity.objectId);
      if (
        at !== undefined &&
        !(entries as readonly { readonly objectId: string }[]).some(
          (entry) => entry.objectId === entity.objectId,
        )
      )
        return `state.ecology.${name}[${at}].objectId`;
    }
  return undefined;
}

function waterDisagreement(
  holder: NonNullable<EcologyPolicy["waterHolders"]>[number],
  index: number,
  entry: NonNullable<EcologyState["waterHolders"]>[number],
  state: EcologyStateHost,
): string | undefined {
  const at = `state.ecology.waterHolders[${index}]`;
  const entity = findEntity(state.entities, holder.objectId);
  if (entry.objectId !== holder.objectId || entity?.resource?.kind !== "water")
    return `${at}.objectId`;
  if (entity.resource.quantity > holder.capacity)
    return `policy.ecology.waterHolders[${index}].capacity`;
  if (entry.integratedAt !== state.simulationTime) return `${at}.integratedAt`;
  return undefined;
}

function perishableDisagreement(
  holder: EcologyPolicy["perishables"][number],
  index: number,
  entry: EcologyState["perishables"][number],
  state: EcologyStateHost,
): string | undefined {
  const at = `state.ecology.perishables[${index}]`;
  if (entry.objectId !== holder.objectId) return `${at}.objectId`;
  const entity = findEntity(state.entities, holder.objectId);
  if (entity === undefined) return `${at}.objectId`;
  if (entity.resource?.kind !== "food") return `${at}.objectId`;
  const holds = entity.resource.quantity > 0;
  if (!holds && entry.arrivedAt !== null) return `${at}.arrivedAt`;
  if (holds && entry.arrivedAt === null) return `${at}.arrivedAt`;
  if (entry.arrivedAt !== null) {
    if (entry.arrivedAt > state.simulationTime) return `${at}.arrivedAt`;
    if (entry.arrivedAt + holder.shelfLifeMs <= state.simulationTime && entityIsActive(entity))
      return `${at}.arrivedAt`;
  }
  return undefined;
}

function plantDisagreement(
  plant: EcologyPolicy["plants"][number],
  index: number,
  entry: EcologyState["plants"][number],
  state: EcologyStateHost,
): string | undefined {
  const at = `state.ecology.plants[${index}]`;
  if (entry.objectId !== plant.objectId) return `${at}.objectId`;
  const entity = findEntity(state.entities, plant.objectId);
  if (entity === undefined) return `${at}.objectId`;
  if (plant.stages.some((stage) => stage.yield !== undefined)) {
    if (entity.resource?.kind !== "food") return `policy.ecology.plants[${index}].objectId`;
    const remaining = plant.stages.reduce(
      (sum, stage, stageIndex) =>
        sum + (stageIndex > entry.stage ? BigInt(stage.yield?.quantity ?? 0) : 0n),
      0n,
    );
    if (BigInt(entity.resource.quantity) + remaining > BigInt(Number.MAX_SAFE_INTEGER))
      return `${at}.stage`;
  }
  if (entry.integratedAt > state.simulationTime) return `${at}.integratedAt`;
  if (entry.stage !== plantStageIndex(plant, entry.growingMs)) return `${at}.stage`;
  return undefined;
}
