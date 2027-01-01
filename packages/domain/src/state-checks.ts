import type { ObjectId } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";
import type { EcologyState } from "./ecology/ecology.js";
import { findEntity } from "./entity-list.js";
import { LIFECYCLE_MAX_ENTRIES, livesKept } from "./lifecycle/lifecycle.js";
import { sameCoordinates } from "./spatial/reduce.js";
import type { WellbeingEntry, WellbeingState } from "./wellbeing/wellbeing.js";
import type { WorldEntity, WorldState } from "./world.js";

// What the world and its sections check with. Nothing here reads `world.ts` as it loads, so a
// section may import it.

export const MAX_SIM_TIME = (1n << 63n) - 1n;

/** The state's own deep-frozen copies: what was checked of one stays true. */
export const ownedFrozenValues = new WeakSet<object>();
export const isOwnedFrozen = (value: object): boolean => ownedFrozenValues.has(value);
const validatedParts = new WeakMap<object, WeakSet<object>>();

let checkedRecords = 0;
/**
 * How many things, bindings, relationships, promises and records of a state this process has
 * checked so far. The difference over a call is what the call checked, whatever the machine.
 */
export function checkedStateRecords(): number {
  return checkedRecords;
}
/** Adds records a check read to `checkedStateRecords`. */
export function countRecords(count: number): void {
  checkedRecords += count;
}

export function requireEntity(state: WorldState, objectId: ObjectId): WorldEntity {
  const entity = findEntity(state.entities, objectId);
  if (entity === undefined)
    throw new DomainValidationError("objectId", "does not reference a declared entity");
  return entity;
}

/**
 * Whether a shelter covers an object's position, rather than protecting itself: exact coordinates,
 * or anywhere within `coverRadius` (squared Euclidean distance) when the shelter declares one.
 */
export function shelterMatches(
  entity: {
    readonly objectId: string;
    readonly spaceId: string;
    readonly pose: {
      readonly frameId: string;
      readonly frameVersion: number;
      readonly coordinates: readonly bigint[];
    };
  },
  shelter: WorldEntity,
  position: readonly bigint[] = entity.pose.coordinates,
): boolean {
  return (
    shelter.shelter !== undefined &&
    shelter.objectId !== entity.objectId &&
    (shelter.lifecycle === undefined || shelter.lifecycle.status === "active") &&
    shelter.movement?.status !== "active" &&
    shelter.spaceId === entity.spaceId &&
    shelter.pose.frameId === entity.pose.frameId &&
    shelter.pose.frameVersion === entity.pose.frameVersion &&
    covers(shelter, position)
  );
}

function covers(shelter: WorldEntity, position: readonly bigint[]): boolean {
  const radius = shelter.shelter?.coverRadius;
  if (radius === undefined) return sameCoordinates(shelter.pose.coordinates, position);
  const centre = shelter.pose.coordinates;
  if (centre.length !== position.length) return false;
  let squared = 0n;
  for (const [index, value] of centre.entries()) {
    const delta = position[index]! - value;
    squared += delta * delta;
  }
  return squared <= radius * radius;
}

export function requireShelter(state: WorldState, entity: WorldEntity, objectId: ObjectId): void {
  const shelter = requireEntity(state, objectId);
  if (
    shelter.shelter === undefined ||
    shelter.spaceId !== entity.spaceId ||
    shelter.pose.frameId !== entity.pose.frameId ||
    shelter.pose.frameVersion !== entity.pose.frameVersion
  ) {
    throw new DomainValidationError(
      "shelter",
      "must reference a shelter in the entity's space and semantic frame",
    );
  }
}

export function requireVersion(version: number, path: string): void {
  if (version !== 1) throw new DomainValidationError(path, "unsupported schema version");
}

export function requireName(name: string, path: string): void {
  if (typeof name !== "string" || name.length === 0 || name.trim() !== name)
    throw new DomainValidationError(path, "must be a nonempty name without outer whitespace");
}

export function requireBasisPoints(value: number, path: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000)
    throw new DomainValidationError(path, "must be integer basis points from zero through 10000");
}

export function requireTime(value: bigint, path: string): void {
  if (typeof value !== "bigint" || value < 0n || value > MAX_SIM_TIME)
    throw new DomainValidationError(
      path,
      "must be nonnegative signed-64-bit simulation milliseconds",
    );
}

export function uniqueNames(names: readonly string[], path: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    requireName(name, path);
    if (seen.has(name)) throw new DomainValidationError(path, "names must be unique");
    seen.add(name);
  }
}

export function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function withEcology(ecology: EcologyState | undefined): { ecology?: EcologyState } {
  return ecology === undefined ? {} : { ecology };
}

export function requireEcology(state: WorldState): EcologyState {
  if (state.ecology === undefined)
    throw new DomainValidationError("state.ecology", "the state has no ecology record");
  return state.ecology;
}

export function requireWellbeingEntry(
  state: WorldState,
  objectId: ObjectId,
): { wellbeing: WellbeingState; entry: WellbeingEntry } {
  if (state.wellbeing === undefined)
    throw new DomainValidationError("state.wellbeing", "the state has no wellbeing record");
  const entry = state.wellbeing.entries.find((candidate) => candidate.objectId === objectId);
  if (entry === undefined)
    throw new DomainValidationError("event.objectId", "entity has no wellbeing entry");
  return { wellbeing: state.wellbeing, entry };
}

export function validateOwnedPart<T>(value: T, validate: (value: T) => unknown): void {
  const known = validatedParts.get(validate);
  if (value !== null && typeof value === "object" && known?.has(value)) return;
  validate(value);
  checkedRecords += recordCount(value);
  if (value !== null && typeof value === "object" && ownedFrozenValues.has(value)) {
    if (known !== undefined) known.add(value);
    else validatedParts.set(validate, new WeakSet([value]));
  }
}

/** The records in a part of the state: the entries of its lists, or itself when it has none. */
function recordCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value === null || typeof value !== "object") return 1;
  const lists = Object.values(value).filter(Array.isArray);
  return lists.length === 0 ? 1 : lists.reduce((count, list) => count + list.length, 0);
}

/** A part of the state whose records are checked apart: its check, record id and longest list. */
interface StatePart {
  readonly validate: (value: never) => unknown;
  readonly id: (record: never) => unknown;
  readonly limit: number;
  readonly householdLimit: number;
  readonly neighbours: boolean;
}
export const byObjectId = (record: { readonly objectId: string } | string) =>
  typeof record === "string" ? record : record.objectId;

/**
 * The check of what a change made of a field whose records are checked apart: `validate` is given
 * those that changed, with neighbours unless the validator checks records independently.
 */
export function listPart<Item>(
  key: keyof WorldState,
  validate: (value: unknown) => unknown,
  id: (record: Item) => unknown,
  limit: number,
  {
    householdLimit = limit,
    neighbours = true,
  }: { householdLimit?: number; neighbours?: boolean } = {},
): (before: WorldState, next: WorldState) => void {
  const part: StatePart = { validate, id, limit, householdLimit, neighbours };
  return (before, next) => {
    if (next[key] !== before[key] && Object.hasOwn(next, key))
      validateChangedPart(before[key], next[key], part);
  };
}

/**
 * The checks of a list of lives, whole and as changed. A place of a world takes back whoever another
 * turned away even where it has filled up since, so its list may outgrow the limit on lives.
 */
export function livesPart(
  key: "lifecycle" | "wellbeing",
  validate: (value: unknown, path: undefined, limit?: number, householdLimit?: number) => void,
) {
  const checks = (limit: number, householdLimit = limit): LivesPart => {
    const checked = (value: unknown) => validate(value, undefined, limit, householdLimit);
    return {
      check: (state) => validateOwnedPart<unknown>(state[key], checked),
      change: listPart(key, checked, byObjectId, limit, { householdLimit }),
    };
  };
  const normal = checks(LIFECYCLE_MAX_ENTRIES);
  // Departures keep household IDs. A place can see arbitrarily many distinct
  // households over time, even if it never holds more than one resident at once.
  const place = key === "lifecycle" ? checks(LIFECYCLE_MAX_ENTRIES, Infinity) : normal;
  const of = (state: WorldState) => {
    if (state.place === undefined) return normal;
    const limit = livesKept(state);
    return limit === LIFECYCLE_MAX_ENTRIES ? place : checks(limit, Infinity);
  };
  return {
    check: (state: WorldState) => of(state).check(state),
    change: (before: WorldState, next: WorldState) => of(next).change(before, next),
  };
}
interface LivesPart {
  readonly check: (state: WorldState) => void;
  readonly change: (before: WorldState, next: WorldState) => void;
}

/**
 * The records of `after` that `before` did not hold, with neighbours when needed, so a check of the
 * order they stand in still sees every pair the change made. Throws when a new record's id is
 * already taken or the list outgrew its limit.
 */
function changedRecords(
  before: unknown,
  after: readonly unknown[],
  part: StatePart,
  limit = part.limit,
): unknown[] {
  if (before === after) return [];
  const held = new Set(Array.isArray(before) ? before : []);
  if (after.length > limit && after.length > held.size)
    throw new DomainValidationError("state", "too many records");
  const changed = after.map((record) => !held.has(record));
  const id = part.id as (record: unknown) => unknown;
  const ids = new Set(after.filter((_, index) => changed[index]).map(id));
  let named = 0;
  for (const record of after) if (ids.has(id(record))) named += 1;
  if (named !== changed.filter(Boolean).length)
    throw new DomainValidationError("state", "record ids must be unique");
  return after.filter(
    (_, at) => changed[at] || (part.neighbours && (changed[at - 1] || changed[at + 1])),
  );
}

/** Checks the records of one part of the state that changed. */
function validateChangedPart(before: unknown, after: unknown, part: StatePart): void {
  const validate = part.validate as (value: unknown) => unknown;
  let changed: unknown = after;
  if (Array.isArray(after)) changed = changedRecords(before, after, part);
  else if (after !== null && typeof after === "object")
    changed = Object.fromEntries(
      Object.entries(after).map(([key, value]) => {
        const prior = (before as Readonly<Record<string, unknown>> | undefined)?.[key];
        // The dead of the lineage are sealed once checked; a new lineage is checked whole.
        return [
          key,
          Array.isArray(value) && key !== "lineage"
            ? changedRecords(
                prior,
                value,
                part,
                key === "households" ? part.householdLimit : part.limit,
              )
            : value,
        ];
      }),
    );
  validate(changed);
  checkedRecords += recordCount(changed);
}
