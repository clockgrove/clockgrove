// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import {
  advanceWorldClock,
  carriedAlong,
  createWorldState,
  type Elsewhere,
  type Fastening,
  PRIVATE_STATE_FIELDS,
  physicalWorldState,
  reducePlaceEvent,
  reduceWorldEvent,
  taskThings,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { isBroughtArchetype } from "../brought.js";
import { byId, possessionOf, type WorldVisitors } from "../visitor/bodies.js";
import { beforeDeadline } from "../world/idle.js";
import { fingerprintOfRows } from "./fingerprint.js";
import {
  componentIdsOf,
  derivedComponentHost,
  type IndexSteps,
  PlaceIndexes,
  type PlaceIndexName,
  sortsAsItsKey,
} from "./indexes.js";
import { residentIndexes } from "./residents.js";
import {
  type RowAccessReport,
  type RowChange,
  type RowObserver,
  type RowSteps,
  RowStore,
  RowStoreError,
  type RowTransaction,
  readBefore,
  StagingFailed,
} from "./rows.js";

/** A world's per-thing collection kept one row per item, keyed by what makes the item unique. */
interface RowedCollection {
  readonly table: string;
  /** Where the collection sits in a `WorldState`: a top-level field, or a field of one. */
  readonly path: readonly [string] | readonly [string, string];
  /** The item's row key, or `undefined` when it has none. */
  readonly key: (item: unknown) => string | undefined;
  /**
   * How a thing's rows are found: keyed by the thing's id, or through a place index. Those of
   * `"material"` are keyed so too, but rules also ask for some whose things are not in the place.
   * `"dead"` belong to no thing, and each place holds all of them. Those of `"persona"` are visitors,
   * and a place holds the ones its seeds name.
   */
  readonly of: "self" | "material" | "thing" | "household" | PlaceIndexName;
  /** The collection is a record, whose names are its rows' keys. */
  readonly record?: true;
  /** Its items' order means nothing: a rowed world keeps them in key order, never ranked. */
  readonly unranked?: true;
}

/** The table holding the one header row: everything in a state outside the rowed collections. */
export const WORLD_HEADER_TABLE = "world";
export const WORLD_HEADER_KEY = "header";

const field =
  (name: string) =>
  (item: unknown): string | undefined => {
    const value = isRecord(item) ? item[name] : undefined;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };

/** A carried record is unique by its holder and channel; the key is exact for any two strings. */
const carriedKey = (item: unknown): string | undefined => {
  const objectId = field("objectId")(item);
  const channel = field("channel")(item);
  return objectId === undefined || channel === undefined
    ? undefined
    : JSON.stringify([objectId, channel]);
};

const visitorRowKey = (item: unknown): string | undefined => {
  const ids = ["principalId", "worldMembershipId", "personaId"].map((name) => field(name)(item));
  return ids.includes(undefined) ? undefined : visitorKey(item as unknown as VisitorIdentity);
};

/** The per-thing collections of a `WorldState`, each with the table its rows live in. */
export const WORLD_ROW_COLLECTIONS: readonly RowedCollection[] = Object.freeze([
  { table: "thing", path: ["entities"], key: field("objectId"), of: "thing" },
  { table: "wellbeing", path: ["wellbeing", "entries"], key: field("objectId"), of: "self" },
  { table: "plant", path: ["ecology", "plants"], key: field("objectId"), of: "self" },
  { table: "perishable", path: ["ecology", "perishables"], key: field("objectId"), of: "self" },
  { table: "water", path: ["ecology", "waterHolders"], key: field("objectId"), of: "self" },
  { table: "lifecycle", path: ["lifecycle", "entries"], key: field("objectId"), of: "self" },
  { table: "lineage", path: ["lifecycle", "lineage"], key: field("objectId"), of: "dead" },
  {
    table: "household",
    path: ["lifecycle", "households"],
    key: (item: unknown) => (typeof item === "string" && item.length ? item : undefined),
    of: "household",
  },
  { table: "asset-binding", path: ["assetBindings"], key: field("bindingId"), of: "subject" },
  { table: "surface-carried", path: ["surfaces", "carried"], key: carriedKey, of: "holder" },
  { table: "visitor", path: ["visitors"], key: visitorRowKey, of: "persona" },
  { table: "fuel", path: ["elements", "fuels"], key: field("id"), of: "material", unranked: true },
  {
    table: "reading",
    path: ["elements", "things"],
    key: () => undefined,
    of: "material",
    record: true,
    unranked: true,
  },
  {
    table: "mass",
    path: ["elements", "masses"],
    key: (item: unknown) => (Array.isArray(item) ? field("id")({ id: item[0] }) : undefined),
    of: "material",
    unranked: true,
  },
]);

const ROWED_TABLES: ReadonlySet<string> = new Set(WORLD_ROW_COLLECTIONS.map(({ table }) => table));

/**
 * The table beside a collection a policy orders: one rank row per item, keyed like the item, whose
 * value is the item's position in the collection.
 */
export const rankTable = (table: string): string => `${table}-rank`;

/**
 * The header row's value: the state with each rowed collection taken out, the tables those
 * collections went to, and which of them a policy orders (their items are not in ascending key
 * order, so each item has a rank row). A collection whose items lack a unique key stays in the
 * header.
 */
interface WorldHeader {
  readonly state: Record<string, unknown>;
  readonly rowed: readonly string[];
  readonly ordered: readonly string[];
}

type Row = readonly [table: string, key: string, value: unknown];

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface Keyed {
  readonly items: readonly (readonly [string, unknown])[];
  /** Whether the items are in strictly ascending key order. */
  readonly ascending: boolean;
}

/** The collection's items keyed, or `undefined` when it is absent or must stay in the header. */
function itemsOf(
  state: Readonly<Record<string, unknown>>,
  collection: RowedCollection,
): Keyed | undefined {
  const [first, second] = collection.path;
  const parent = second === undefined ? state : state[first];
  if (!isRecord(parent)) return undefined;
  const items = parent[second ?? first];
  if (collection.record)
    return isRecord(items)
      ? { items: inKeyOrder(Object.entries(items)), ascending: true }
      : undefined;
  if (!Array.isArray(items)) return undefined;
  const keyed: (readonly [string, unknown])[] = [];
  const seen = new Set<string>();
  let ascending = true;
  for (const item of items) {
    const key = collection.key(item);
    if (key === undefined || seen.has(key)) return undefined;
    const previous = keyed.at(-1)?.[0];
    if (previous !== undefined && compare(previous, key) >= 0) ascending = false;
    seen.add(key);
    keyed.push([key, item]);
  }
  return collection.unranked && !ascending
    ? { items: inKeyOrder(keyed), ascending: true }
    : { items: keyed, ascending };
}

const inKeyOrder = (items: (readonly [string, unknown])[]) =>
  items.sort(([left], [right]) => compare(left, right));

interface SplitState {
  readonly header: WorldHeader;
  readonly collections: ReadonlyMap<string, readonly (readonly [string, unknown])[]>;
}

// Recorded reference worlds have one or two homes. Bound the original header
// at that size. A slice of a rowed world must keep its parent's layout even
// when the slice contains only one home.
const inlineHouseholdsOf = (state: WorldState) => (state.lifecycle?.households.length ?? 0) <= 2;

/** Up to this many materials stay in the header, as recorded worlds have them. */
const INLINE_MATERIALS = 32;
const inlineMaterialsOf = ({ elements }: WorldState) =>
  Math.max(elements?.fuels.length ?? 0, elements?.masses?.length ?? 0) <= INLINE_MATERIALS;

/** The small collections a layout leaves in the header. */
interface Inline {
  readonly households: boolean;
  readonly materials: boolean;
}

const inlineOf = (state: WorldState): Inline => ({
  households: inlineHouseholdsOf(state),
  materials: inlineMaterialsOf(state),
});

/**
 * `state` with its rowed materials in the order their rows give them, so that a world never read back
 * from its rows holds the same lists as one that was.
 */
function inRowOrder(state: WorldState): WorldState {
  const { elements } = state;
  if (elements === undefined || inlineMaterialsOf(state)) return state;
  const sorted = <T>(items: readonly T[], key: (item: T) => string): readonly T[] =>
    items.every((item, at) => at === 0 || compare(key(items[at - 1]!), key(item)) < 0)
      ? items
      : [...items].sort((left, right) => compare(key(left), key(right)));
  const fuels = sorted(elements.fuels, ({ id }) => id);
  const masses = elements.masses && sorted(elements.masses, ([id]) => id);
  if (fuels === elements.fuels && masses === elements.masses) return state;
  return Object.freeze({
    ...state,
    elements: Object.freeze({ ...elements, fuels, ...(masses && { masses }) }),
  });
}

function split(state: WorldState, inline = inlineOf(state)): SplitState {
  const rest: Record<string, unknown> = { ...state };
  const collections = new Map<string, readonly (readonly [string, unknown])[]>();
  const rowed: string[] = [];
  const ordered: string[] = [];
  for (const collection of WORLD_ROW_COLLECTIONS) {
    if (inline.households && collection.table === "household") continue;
    if (inline.materials && collection.of === "material") continue;
    const keyed = itemsOf(state as unknown as Record<string, unknown>, collection);
    if (keyed === undefined) continue;
    rowed.push(collection.table);
    collections.set(collection.table, keyed.items);
    if (!keyed.ascending) {
      ordered.push(collection.table);
      collections.set(
        rankTable(collection.table),
        keyed.items.map(([key], index) => [key, index] as const),
      );
    }
    const [first, second] = collection.path;
    if (second === undefined) delete rest[first];
    else {
      const parent: Record<string, unknown> = { ...(rest[first] as Record<string, unknown>) };
      delete parent[second];
      rest[first] = Object.freeze(parent);
    }
  }
  return {
    header: Object.freeze({
      state: Object.freeze(rest),
      rowed: Object.freeze(rowed),
      ordered: Object.freeze(ordered),
    }),
    collections,
  };
}

/** The header row checked: a state, known distinct rowed tables, and distinct ordered ones of those. */
function decodeHeader(value: unknown): WorldHeader {
  const fail = (): never => {
    throw new RowStoreError("the world header row is malformed");
  };
  if (
    !isRecord(value) ||
    !isRecord(value.state) ||
    !Array.isArray(value.rowed) ||
    !Array.isArray(value.ordered)
  )
    return fail();
  const rowed = value.rowed as unknown[];
  const ordered = value.ordered as unknown[];
  if (
    rowed.some((table) => typeof table !== "string" || !ROWED_TABLES.has(table)) ||
    new Set(rowed).size !== rowed.length ||
    ordered.some((table) => !rowed.includes(table)) ||
    new Set(ordered).size !== ordered.length
  )
    return fail();
  return value as unknown as WorldHeader;
}

/**
 * The keys of a collection a policy orders, sorted by their rank rows. Each item must have exactly
 * one rank, the ranks must be the positions 0 to n - 1, and the order must not be ascending (that
 * collection would have no ranks), so a state has exactly one set of rows.
 */
function rankedKeys(
  table: string,
  held: ReadonlyMap<string, unknown>,
  ranks: ReadonlyMap<string, unknown>,
): readonly string[] {
  const fail = (): never => {
    throw new RowStoreError(`the ranks of ${table} do not match its rows`);
  };
  if (ranks.size !== held.size) return fail();
  const keys: (string | undefined)[] = Array.from({ length: held.size });
  for (const [key, rank] of ranks) {
    if (!held.has(key) || !Number.isInteger(rank)) return fail();
    const at = rank as number;
    if (at < 0 || at >= keys.length || keys[at] !== undefined) return fail();
    keys[at] = key;
  }
  const sorted = keys as string[];
  if (sorted.every((key, index) => index === 0 || compare(sorted[index - 1]!, key) < 0))
    return fail();
  return sorted;
}

/** A state's rows: its header, then one per item of each rowed collection. Whole-state. */
export function* worldRows(state: WorldState): Generator<Row> {
  yield* splitRows(split(state));
}

function* splitRows({ header, collections }: SplitState): Generator<Row> {
  yield [WORLD_HEADER_TABLE, WORLD_HEADER_KEY, header];
  for (const [table, items] of collections)
    for (const [key, item] of items) yield [table, key, item];
}

/**
 * The exact row layouts of recorded simulator artifacts and older partition hashes: materials in the
 * header, and before 2737 households too.
 */
export function recordedFingerprints(state: WorldState): readonly string[] {
  const physical = physicalWorldState(state);
  return [true, inlineHouseholdsOf(state)].map((households) =>
    fingerprintOfRows(splitRows(split(physical, { households, materials: true }))),
  );
}

/** The tables a state's rows go to. Whole-state. */
export const rowedTables = (state: WorldState): readonly string[] => split(state).header.rowed;

/** A header row's value without the private members `physicalWorldState` leaves out. */
function physicalHeader(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.state)) return value;
  const state = value.state;
  if (!PRIVATE_STATE_FIELDS.some((member) => Object.hasOwn(state, member))) return value;
  const physical: Record<string, unknown> = { ...state };
  for (const member of PRIVATE_STATE_FIELDS) delete physical[member];
  return { ...value, state: physical };
}

/**
 * A state's hash, from scratch: the fingerprint of the rows of its physical part (without private
 * cognition). Whole-state; a live world keeps the same value running as `LiveWorld.stateHash`.
 */
export function worldStateFingerprint(state: WorldState): string {
  return fingerprintOfRows(worldRows(physicalWorldState(state)));
}

/**
 * The state value a set of rows holds, put together but not validated as a `WorldState`: for a
 * store that verifies it by its hash. Refuses a row whose key is not the one its item gives.
 * Whole-state.
 */
export function worldValueFromRows(rows: Iterable<Row>): WorldState {
  let header: WorldHeader | undefined;
  let headers = 0;
  const tables = new Map<string, Map<string, unknown>>();
  for (const [table, key, value] of rows) {
    if (table === WORLD_HEADER_TABLE) {
      if (key !== WORLD_HEADER_KEY) throw new RowStoreError("a world has exactly one header row");
      headers += 1;
      header = decodeHeader(value);
      continue;
    }
    let items = tables.get(table);
    if (items === undefined) tables.set(table, (items = new Map()));
    if (items.has(key)) throw new RowStoreError("repeated row address");
    items.set(key, value);
  }
  if (header === undefined || headers !== 1)
    throw new RowStoreError("a world has exactly one header row");
  const state: Record<string, unknown> = { ...header.state };
  const known = new Set([...header.rowed, ...header.ordered.map(rankTable)]);
  for (const table of tables.keys())
    if (!known.has(table)) throw new RowStoreError(`rows of an unknown table ${table}`);
  for (const collection of WORLD_ROW_COLLECTIONS) {
    if (!header.rowed.includes(collection.table)) continue;
    const held = tables.get(collection.table) ?? new Map<string, unknown>();
    // The state drops the keys, so its hash cannot vouch for them.
    // A record keeps them.
    for (const [key, item] of collection.record ? [] : held)
      if (collection.key(item) !== key)
        throw new RowStoreError(`a row of ${collection.table} is not keyed by its item`);
    const keys = header.ordered.includes(collection.table)
      ? rankedKeys(
          collection.table,
          held,
          tables.get(rankTable(collection.table)) ?? new Map<string, unknown>(),
        )
      : [...held.keys()].sort(compare);
    put(state, collection, keys, held);
  }
  return state as unknown as WorldState;
}

/**
 * The `WorldState` a set of rows holds, validated as a new state. Whole-state: for restarts and
 * full checks only.
 */
export function worldStateFromRows(rows: Iterable<Row>): WorldState {
  return createWorldState(worldValueFromRows(rows));
}

/**
 * Writes into `transaction` the rows that differ between `before`, whose rows the store holds, and
 * `after`: the header, each item whose value is not the very value it was, and each rank that
 * changed. Each row written is read first, and a store that does not hold `before` is refused.
 */
export function writeWorldRows(
  transaction: RowTransaction,
  before: WorldState,
  after: WorldState,
): void {
  if (before === after) return;
  const previous = split(before);
  const next = split(after);
  transaction.read(WORLD_HEADER_TABLE, WORLD_HEADER_KEY);
  transaction.write(WORLD_HEADER_TABLE, WORLD_HEADER_KEY, next.header);
  const tables = new Set([...previous.collections.keys(), ...next.collections.keys()]);
  for (const table of tables) {
    const old = previous.collections.get(table) ?? [];
    const now = next.collections.get(table) ?? [];
    if (old === now) continue;
    const left = new Map(old);
    const put = (key: string, value: unknown): void => {
      if (transaction.read(table, key) !== left.get(key))
        throw new RowStoreError("the live rows do not hold the live state");
      transaction.write(table, key, value);
    };
    for (const [key, item] of now) {
      if (left.get(key) !== item) put(key, item);
      left.delete(key);
    }
    for (const key of left.keys()) put(key, undefined);
  }
}

/** One act's rows, written but not yet kept: the executor keeps them or puts them back. */
export interface StagedRows {
  readonly commit: () => RowAccessReport;
  readonly rollback: () => RowAccessReport;
  /** The access so far, leaving the rows staged. */
  readonly report: () => RowAccessReport;
}

/** What an act names, for the place it runs on: things, and whole spaces. */
export interface PlaceSeeds {
  readonly [beforeDeadline]?: boolean;
  /** A room interaction outside the executor, with no queue or scripted decision checks. */
  readonly localInteraction?: true;
  /** A visitor speaking at the canonical room origin. Weather can only reduce this radius. */
  readonly speechRange?: bigint;
  /** Policy ties may exist even when the world has no material rules. */
  readonly fastenings?: readonly Fastening[] | undefined;
  /** Things read with their whole space. */
  readonly things?: readonly string[];
  readonly spaces?: readonly string[];
  /**
   * Things read with what is in them, but not their spaces: of what holds or shelters one, only that
   * thing is read, never what else is there.
   */
  readonly named?: readonly string[];
  /** Things a rule only asks about: read with what holds or shelters them, never what is in them. */
  readonly referenced?: readonly string[];
  /** Personas whose visitors an act reads or places. No other visitor is in the place. */
  readonly personas?: readonly string[];
  readonly allVisitors?: true;
  /**
   * Read what time alone can change, wherever it is: every plant, perishable and water holder, and
   * the covers a walking actor may pass under. Every actor, and so every life, is read anyway.
   */
  readonly timed?: true;
  /** Read every material, as `timed` does, but not the things themselves. */
  readonly materials?: true;
  /** A visitor can notice exposed flames outside their own room. */
  readonly flames?: true;
  /** Component ids: the things that hold them are read as `things` are. */
  readonly components?: readonly string[];
  /** Asset binding ids: the things they bind are read as `referenced` are. */
  readonly bindings?: readonly string[];
  /** Read the food, water and shelters a decision's trace lists wherever they are. */
  readonly sought?: true;
  /** Read each thing a change to the world's regions is checked against, wherever it is. */
  readonly regions?: true;
}

/** The place indexes that list the things time alone changes. */
const TIMED_INDEXES = ["plant", "perishable", "water"] as const;

/** A place's changed rows, written but not yet kept, and the whole state they make, on demand. */
export interface StagedPlace<TState> extends StagedRows {
  readonly state: () => TState;
}

/**
 * Part of the live state: the header and the rows an act on its seeds reads, read in a
 * transaction that `stage` writes into and `release` closes.
 */
export interface LivePlace<TState> {
  readonly state: TState;
  /**
   * The place is the whole state: the seeds' place could not be read as a state of its own, so the
   * act sees everything, read in the same transaction, which keeps what the attempt read.
   */
  readonly whole?: boolean;
  /** What the world holds outside the place. */
  readonly elsewhere?: Elsewhere;
  /** The spaces the place holds all of. */
  readonly rooms?: ReadonlySet<string>;
  /** Whether it holds what a decision's trace lists. */
  readonly sought?: boolean;
  /** Writes the rows `next` changed; once per place, so two candidates never share its rows. */
  readonly stage: (next: TState) => StagedPlace<TState>;
  readonly release: () => RowAccessReport;
}

/** A state an owner keeps live between acts, with the rows that hold it. */
export interface LiveRows<TState> {
  readonly state: TState;
  /**
   * Whether `state` is the live state, without putting the whole state together; without it, a
   * state is the live one when it is `state` itself.
   */
  readonly holds?: (state: TState) => boolean;
  /** The running fingerprint of the live rows, those an open act staged with them. */
  readonly fingerprint?: string | undefined;
  /** Writes the rows that differ between the live state and `next`, in one open transaction. */
  readonly stage: (next: TState) => StagedRows;
  /** The place an act on `seeds` runs on, or `undefined` (or a `whole` place) for the whole state. */
  readonly place?: (seeds: PlaceSeeds) => LivePlace<TState> | undefined;
  /** The live state as it stands, to read whole after it has moved on; without it, `state` is read. */
  readonly version?: () => { readonly state: () => TState };
  /** The report of an act that read the whole state and was refused before it wrote anything. */
  readonly wholeRead?: () => RowAccessReport;
}

/** A live world's counted work: its rows', its indexes', and whole states put together. */
export interface LiveWorldSteps extends RowSteps, IndexSteps {
  /** Items put together into a whole `WorldState` from rows, each time someone asked for one. */
  readonly materialized: number;
  /** Row keys sorted to put a place's items in order. */
  readonly sorted: number;
  /** Rows noted so that an earlier version can still be read, as acts were staged or undone. */
  readonly noted: number;
}

type Changes = ReadonlyMap<string, ReadonlyMap<string, unknown>>;

function itemsAt(
  state: Readonly<Record<string, unknown>>,
  collection: RowedCollection,
): readonly (readonly [string | undefined, unknown])[] {
  const [first, second] = collection.path;
  const parent = second === undefined ? state : state[first];
  const items = isRecord(parent) ? parent[second ?? first] : undefined;
  if (collection.record) return isRecord(items) ? Object.entries(items) : [];
  return Array.isArray(items) ? items.map((item) => [collection.key(item), item] as const) : [];
}

function put(
  state: Record<string, unknown>,
  collection: RowedCollection,
  keys: readonly string[],
  rows: ReadonlyMap<string, unknown>,
): void {
  const [first, second] = collection.path;
  const items = collection.record
    ? Object.fromEntries(keys.map((key) => [key, rows.get(key)]))
    : keys.map((key) => rows.get(key));
  if (second === undefined) state[first] = items;
  else state[first] = { ...(state[first] as Record<string, unknown>), [second]: items };
}

/** One version of a live world, which stays what it was when the world moves on. */
export interface WorldVersion {
  /** The whole state once it is put together, else a stand-in holding only the header's fields. */
  readonly current: () => WorldState;
  /** The whole state, put together the first time it is read. */
  readonly state: () => WorldState;
  /**
   * One item of a rowed collection (`WORLD_ROW_COLLECTIONS`) by its table and key, without putting the
   * state together; `undefined` when there is none.
   */
  readonly item: (table: string, key: string) => unknown;
  /** The ids of the materials alight, in ascending order, without putting the state together. */
  readonly alight: () => readonly string[];
}

type Reading = NonNullable<WorldState["elements"]>["things"][string];

/** A thing by id, with the same version's passage placements and materials when reading a world. */
export type ThingLookup = Pick<WorldState, "fastenings" | "environment"> & {
  /** What the elements made of a thing. */
  readonly reading?: (objectId: string) => Reading | undefined;
  readonly alight?: () => readonly string[];
} & ((objectId: string) => WorldState["entities"][number] | undefined);

/** What the elements made of a thing, in a state or a version read thing by thing. */
export const readingOf = (
  state: Pick<WorldState, "elements"> | ThingLookup | undefined,
  objectId: string,
): Reading | undefined =>
  typeof state === "function" ? state.reading?.(objectId) : state?.elements?.things[objectId];

export function thingsOf(
  version: Pick<WorldVersion, "item"> & Partial<Pick<WorldVersion, "current" | "alight">>,
): ThingLookup {
  const lookup = (objectId: string) => version.item("thing", objectId) as ReturnType<ThingLookup>;
  // Fastenings live in the header. Reading them needs no entity scan or state assembly.
  const { fastenings, elements, environment } = version.current?.() ?? {};
  return Object.assign(lookup, {
    ...(environment && { environment }),
    ...(fastenings && { fastenings }),
    ...(elements && {
      reading: (objectId: string) => version.item("reading", objectId) as Reading | undefined,
      ...(version.alight && { alight: version.alight }),
    }),
  });
}

/** The items of one collection in a state, by key. Walks the collection. */
function itemsIn(state: WorldState, table: string): ReadonlyMap<string, unknown> {
  const collection = WORLD_ROW_COLLECTIONS.find((candidate) => candidate.table === table);
  if (collection === undefined) throw new RowStoreError(`rows of an unknown table ${table}`);
  return new Map(
    itemsAt(state as unknown as Record<string, unknown>, collection).flatMap(([key, item]) =>
      key === undefined ? [] : [[key, item] as const],
    ),
  );
}

const isAlight = (reading: unknown): boolean => isRecord(reading) && reading.heat === "burning";
const alightIn = ({ elements }: Partial<WorldState>): string[] =>
  Object.entries(elements?.things ?? {})
    .flatMap(([id, reading]) => (isAlight(reading) ? [id] : []))
    .sort(compare);

/** A state no live world holds, read as a version: the first look in a collection indexes it. */
export function versionOf(state: WorldState): WorldVersion {
  const tables = new Map<string, ReadonlyMap<string, unknown>>();
  return Object.freeze({
    current: () => state,
    state: () => state,
    item: (table: string, key: string) => {
      let items = tables.get(table);
      if (items === undefined) tables.set(table, (items = itemsIn(state, table)));
      return items.get(key);
    },
    alight: () => alightIn(state),
  });
}

/** Where a live world stood when it was held; see `LiveWorld.hold`. */
export interface WorldHold {
  readonly changes: () => readonly RowChange[];
  readonly keep: () => void;
  readonly undo: () => void;
}

/**
 * A state of a live world's lineage. The store's rows are the current version's; every other version
 * points one step towards it and notes what it held itself in each row that step changed. So an act
 * notes only its own rows however many came before it, and a version nobody reads any more is
 * forgotten with its notes.
 */
class StateVersion {
  #state: WorldState | undefined;
  #standIn: WorldState | undefined;
  readonly #header: WorldHeader | undefined;
  #toward: { readonly next: StateVersion; readonly held: Changes } | undefined;

  private constructor(
    header: WorldHeader | undefined,
    state?: WorldState | undefined,
    standIn?: WorldState | undefined,
  ) {
    this.#header = header;
    this.#state = state;
    this.#standIn = standIn;
  }

  static of(state: WorldState): StateVersion {
    const ordered = inRowOrder(state);
    return new StateVersion(undefined, ordered, ordered === state ? undefined : state);
  }

  /** The version a place's rows made, under `header`. */
  static under(header: WorldHeader): StateVersion {
    return new StateVersion(header);
  }

  /** This version, the current one, as another store holding the same rows has it. */
  copy(): StateVersion {
    return new StateVersion(this.#header, this.#state, this.#standIn);
  }

  /** Makes `next` the version the store holds; `held` is what this one held where they differ. */
  passTo(next: StateVersion, held: Changes): void {
    next.#toward = undefined;
    this.#toward = { next, held };
  }

  /** The whole state if it is put together, else a stand-in holding only the header's fields. */
  current(): WorldState {
    if (this.#state !== undefined) return this.#state;
    this.#standIn ??= Object.freeze({ ...this.#header!.state }) as unknown as WorldState;
    return this.#standIn;
  }

  /** Whether `state` is this version: its whole state or its stand-in. */
  holds(state: unknown): boolean {
    return state !== undefined && (state === this.#state || state === this.#standIn);
  }

  /** The row this version holds at an address; `rows` holds the current version's. */
  value(rows: RowStore, table: string, key: string): unknown {
    let at: StateVersion = this;
    while (at.#toward !== undefined) {
      const held = at.#toward.held.get(table);
      if (held?.has(key)) return held.get(key);
      at = at.#toward.next;
    }
    return rows.value(table, key);
  }

  item(rows: RowStore, table: string, key: string): unknown {
    // A collection whose items lack a unique key stays in the header, so it has no rows.
    const header = decodeHeader(this.value(rows, WORLD_HEADER_TABLE, WORLD_HEADER_KEY));
    return header.rowed.includes(table)
      ? this.value(rows, table, key)
      : itemsIn(header.state as unknown as WorldState, table).get(key);
  }

  /** The materials alight in this version; `now` are those of the current one. */
  alight(rows: RowStore, now: readonly string[]): readonly string[] {
    const header = decodeHeader(this.value(rows, WORLD_HEADER_TABLE, WORLD_HEADER_KEY));
    if (!header.rowed.includes("reading")) return alightIn(header.state);
    const ids = new Set(now);
    const seen = new Set<string>();
    for (let at = this.#toward; at !== undefined; at = at.next.#toward)
      for (const [key, reading] of at.held.get("reading") ?? []) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (isAlight(reading)) ids.add(key);
        else ids.delete(key);
      }
    return [...ids].sort(compare);
  }

  state(rows: RowStore, count: (items: number) => void): WorldState {
    if (this.#state !== undefined) return this.#state;
    // What this version holds where the current one differs: the step nearest to it says.
    const held = new Map<string, Map<string, unknown>>();
    for (let at = this.#toward; at !== undefined; at = at.next.#toward)
      for (const [table, values] of at.held) {
        let into = held.get(table);
        if (into === undefined) held.set(table, (into = new Map()));
        for (const [key, value] of values) if (!into.has(key)) into.set(key, value);
      }
    this.#state = createWorldState(worldValueFromRows(overlaid(rows.entries(), held)));
    for (const collection of WORLD_ROW_COLLECTIONS)
      count(itemsAt(this.#state as unknown as Record<string, unknown>, collection).length);
    return this.#state;
  }
}

/** `rows` with those `held` names put in, or taken out where it holds `undefined`. */
function* overlaid(rows: Iterable<Row>, held: Changes): Generator<Row> {
  for (const row of rows) if (!held.get(row[0])?.has(row[1])) yield row;
  for (const [table, values] of held)
    for (const [key, value] of values) if (value !== undefined) yield [table, key, value];
}

function changesOf(rows: readonly RowChange[], side: "before" | "after"): Changes {
  const changes = new Map<string, Map<string, unknown>>();
  for (const row of rows) {
    let into = changes.get(row.table);
    if (into === undefined) changes.set(row.table, (into = new Map()));
    into.set(row.key, row[side]);
  }
  return changes;
}

/** The place's state and the rows it was made of, table by table. */
interface PlaceView {
  readonly state: WorldState;
  readonly header: WorldHeader;
  readonly rooms: ReadonlySet<string>;
  readonly sought: boolean;
  readonly elsewhere: Elsewhere;
}

/**
 * An act on a place made a change the place cannot take: to a row it did not read, or to the order
 * a policy keeps of items it did not all read. Nothing is written, and the act runs again on more.
 */
export class NotOnAPlace extends RowStoreError {}

/** The order a collection keeps whatever a place holds of it, for those that have one of their own. */
const OWN_ORDER: ReadonlyMap<string, (left: string, right: string) => number> = new Map([
  ["asset-binding", compare],
  [
    "surface-carried",
    (left: string, right: string) => {
      const [holder, channel] = JSON.parse(left) as [string, string];
      const [otherHolder, otherChannel] = JSON.parse(right) as [string, string];
      return compare(holder, otherHolder) || compare(channel, otherChannel);
    },
  ],
]);

const UNRANKED: ReadonlySet<string> = new Set(
  WORLD_ROW_COLLECTIONS.flatMap(({ table, unranked }) => (unranked ? [table] : [])),
);

/** What a change on a place asks of the rows outside it. */
interface RowsBeside {
  readonly holds: (table: string, key: string) => boolean;
  /** Every key of a table, in the collection's order. */
  readonly ordered: (table: string) => readonly string[];
  readonly count: (table: string) => number;
  readonly rank: (table: string, key: string) => unknown;
  /** Whether a new item may take the collection out of its key order. */
  readonly unordered: (table: string, added: ReadonlyMap<string, unknown>) => boolean;
  /** Whether a thing other than `objectId` holds the component id. */
  readonly holdsComponent: (componentId: string, objectId: string) => boolean;
}

/**
 * The rows that differ between a place's state and `next`, and the header to write. An item added
 * to or taken from a collection kept out of key order moves the ranks of the items after it.
 */
function placeChanges(
  view: PlaceView,
  next: WorldState,
  beside: RowsBeside,
): { readonly header: WorldHeader; readonly changes: Changes } {
  const rowedHomes = view.header.rowed.includes("household");
  const rowedMaterials = view.header.rowed.includes("fuel");
  const before = split(view.state, { households: !rowedHomes, materials: !rowedMaterials });
  const after = split(next, {
    households: !rowedHomes && inlineHouseholdsOf(next),
    materials: !rowedMaterials && inlineMaterialsOf(next),
  });
  if (view.header.rowed.some((table) => !after.header.rowed.includes(table)))
    throw new NotOnAPlace("an act on a place changed how the world is rowed");
  const total = (table: string) =>
    beside.count(table) +
    (after.collections.get(table)?.length ?? 0) -
    (before.collections.get(table)?.length ?? 0);
  if (rowedMaterials && Math.max(total("fuel"), total("mass")) <= INLINE_MATERIALS)
    throw new NotOnAPlace("an act on a place left few enough materials for the header");
  const rowed = after.header.rowed;
  const ordered: string[] = [];
  const changes = new Map<string, Map<string, unknown>>();
  for (const table of rowed) {
    const now = after.collections.get(table) ?? [];
    const was = before.collections.get(table) ?? [];
    const held = new Map(was);
    const left = new Map(was);
    const changed = new Map<string, unknown>();
    const added = new Map<string, unknown>();
    for (const [key, item] of now) {
      if (left.get(key) !== item) changed.set(key, item);
      if (!held.has(key)) {
        if (beside.holds(table, key))
          throw new NotOnAPlace("an act on a place made an item the world holds elsewhere");
        added.set(key, item);
      }
      left.delete(key);
    }
    for (const key of left.keys()) changed.set(key, undefined);
    if (table === "thing")
      for (const [key, item] of changed) {
        const ids = new Set(componentIdsOf(held.get(key)));
        for (const id of componentIdsOf(item))
          if (!ids.has(id) && beside.holdsComponent(id, key))
            throw new NotOnAPlace("an act on a place gave a component an id held elsewhere");
      }
    if (changed.size > 0) changes.set(table, changed);
    if (UNRANKED.has(table)) continue;
    const wasOrdered = view.header.ordered.includes(table);
    const kept = now.filter(([key]) => held.has(key)).map(([key]) => key);
    const same = kept.every((key, index) => key === was[index]?.[0]) && kept.length === was.length;
    if (same && added.size === 0) {
      if (wasOrdered) ordered.push(table);
      continue;
    }
    if (!wasOrdered && !beside.unordered(table, added) && !after.header.ordered.includes(table))
      continue;
    const all = beside.ordered(table);
    const own = OWN_ORDER.get(table);
    let keys: readonly string[];
    if (was.length === beside.count(table)) keys = now.map(([key]) => key);
    else if (added.size === 0 && isSubsequence(kept, was))
      keys = all.filter((key) => !left.has(key));
    else if (own !== undefined)
      keys = [...all.filter((key) => !left.has(key)), ...added.keys()].sort(own);
    else throw new NotOnAPlace("an act on a place changed the order a policy keeps");
    const inKeyOrder = keys.every(
      (key, index) => index === 0 || compare(keys[index - 1]!, key) < 0,
    );
    if (!inKeyOrder) ordered.push(table);
    const ranks = new Map<string, unknown>();
    if (!inKeyOrder)
      for (const [index, key] of keys.entries())
        if (beside.rank(table, key) !== index) ranks.set(key, index);
    if (wasOrdered)
      for (const key of all) if (inKeyOrder || left.has(key)) ranks.set(key, undefined);
    if (ranks.size > 0) changes.set(rankTable(table), ranks);
  }
  return {
    header: Object.freeze({
      state: after.header.state,
      rowed: Object.freeze([...rowed]),
      ordered: Object.freeze(ordered),
    }),
    changes,
  };
}

/** Whether `keys` stand in the order `items` has them. */
function isSubsequence(keys: readonly string[], items: readonly (readonly [string, unknown])[]) {
  let at = 0;
  for (const [key] of items) if (key === keys[at]) at += 1;
  return at === keys.length;
}

/**
 * Events whose reducer reads only the things they name, those things' place and the header, which
 * holds the clock, the weather, its environment, the surface zones, promises, orders, trades, plots,
 * claims, the commons, processes and confrontations; a birth also asks what the world holds elsewhere. The edits an
 * author makes to the world itself are not among them.
 */
const REPLAYED_ON_A_PLACE: ReadonlySet<string> = new Set([
  "object.settled",
  "object.retired",
  "object.restored",
  "ownership.passed",
  "ownership.allowed",
  "location.changed",
  "needs.changed",
  "needs.relieved",
  "needs.threshold-crossed",
  "routine.selected",
  "exposure.threshold-crossed",
  "comfort.changed",
  "health.threshold-crossed",
  "wellbeing.integrated",
  "growth.integrated",
  "growth.stage-changed",
  "lifecycle.born",
  "lifecycle.conceived",
  "lifecycle.gestation-milestone",
  "lifecycle.stage-changed",
  "lifecycle.died",
  "lifecycle.successor-intended",
  "movement.started",
  "movement.region-entered",
  "movement.region-exited",
  "movement.region-remained",
  "movement.portal-crossed",
  "movement.interrupted",
  "movement.replanned",
  "movement.completed",
  "containment.put",
  "containment.removed",
  "containment.transferred",
  "belief.acted",
  "resource.consumed",
  "resource.transferred",
  "amount.divided",
  "amount.joined",
  "amount.made",
  "amount.settled",
  "resource.spoiled",
  "resource.appeared",
  "resource.weather-integrated",
  "resource.boundary-exchanged",
  "resource.boundary-paid",
  "resource.purchase-granted",
  "resource.purchase-refunded",
  "boundary.departed",
  "boundary.returned",
  "object.created",
  "portal.opened",
  "portal.closed",
  "claim.tended",
  "claim.lapsed",
  "plot.claimed",
  "plot.released",
  "plot.granted",
  "plot.watered",
  "plot.cleared",
  "plot.planted",
  "plot.seeds-gathered",
  "shop.paid",
  "trade.offered",
  "trade.settled",
  "delivery.acted",
  "delivery.due",
  "delivery.given",
  "trade.lapsed",
  "trade.declined",
  "trade.withdrawn",
  "process.command-attempted",
  "confrontation.started",
  "confrontation.opened",
  "confrontation.resolved",
  "pursuit.found",
  "pursuit.lost",
  "pursuit.tracked",
  "resident.dropped",
  "resident.gave",
  "resident.stepped",
  "resident.took",
  "order.given",
  "order.moved",
  "order.told",
  "order.tried",
  "order.held",
  "order.stopped",
  "order.arrived",
  "order.reported",
  "character.turned",
  "character.called",
  "character.left",
  "character.arrived",
  "place.departed",
  "place.arrived",
  "place.refused",
  "place.returned",
  "fastenings.opened",
  "exchange.opened",
  "exchange.ended",
  "person.learned",
  "person.worked",
  "lift.asked",
  "lift.answered",
  "lift.raised",
  "lift.carried",
  "lift.set-down",
  "way.released",
  "social.promised",
  "social.promise-kept",
  "social.promise-broken",
  "social.promise-expired",
  "social.waited",
  "social.refused",
  "social.told",
  "social.taught",
  "social.lead-offered",
  "social.lead-followed",
  "social.demonstrated",
  "environment.phase-changed",
  "surface.band-crossed",
  "surface.interacted",
  "surface.carried-drained",
  "surface.repaired",
  "weather.changed",
  "elements.changed",
  "weather.transitioned",
]);

/** The payload fields in which those events name the things they happen to, read with their place. */
const REPLAYED_THINGS = [
  "objectId",
  "locationId",
  "containerId",
  "placeId",
  "fromContainerId",
  "toContainerId",
  "fromObjectId",
  "toObjectId",
  "portalId",
  "plantId",
  "playerId",
  "residentId",
  "playerTo",
  "residentTo",
] as const;

/**
 * The payload fields in which those events name a thing they only ask about: whether it is there, or
 * what it carries on its own record. It may be anywhere, so its room is never read.
 */
const REPLAYED_REFERENCES = [
  "consumerId",
  "sourceObjectId",
  "childId",
  "gestatingParentId",
  "coParentId",
  "actorId",
  "toActorId",
  "granteeActorId",
  "promisorId",
  "recipientId",
  "towardId",
] as const;

const HEADER_ONLY: ReadonlySet<string> = new Set([
  "confrontation.started",
  "confrontation.opened",
  "fastenings.opened",
  "character.turned",
  "character.called",
  "character.left",
]);

/** Whether an event changes the header alone, so every thing it names is only asked about. */
const asksOnly = ({ type, payload }: WorldEvent): boolean =>
  type.startsWith("social.") ||
  type === "way.released" ||
  type.startsWith("lift.") ||
  type.startsWith("exchange.") ||
  // A warning is kept on whoever gave it.
  (HEADER_ONLY.has(type) && !("warned" in payload));

/** What a replayed event reads: its things with their place, and what it only asks about. */
function replaySeeds(event: WorldEvent): PlaceSeeds {
  if (event.type === "elements.changed")
    return {
      materials: true,
      named: event.payload.changes.flatMap((change) =>
        change.kind === "burned" || change.kind === "put-out" ? [change.objectId] : [],
      ),
    };
  const payload = event.payload as Readonly<Record<string, unknown>>;
  // A routine's choice names its target, which may be anywhere, within the action chosen; and a
  // creation what holds or shelters the thing within the thing made.
  const { action, object } = payload;
  // Someone crossing a portal changes only themselves.
  const crosses = event.type === "movement.portal-crossed";
  const ids = (values: readonly unknown[]): string[] =>
    values.filter((id): id is string => typeof id === "string");
  const things = ids([
    ...(event.type === "amount.made"
      ? [...event.payload.used, event.payload.made].map(({ objectId }) => objectId)
      : []),
    ...REPLAYED_THINGS.map((name) => (name === "portalId" && crosses ? undefined : payload[name])),
    ...(isRecord(object)
      ? [
          object.objectId,
          object.locationId,
          isRecord(object.containment) ? object.containment.containerId : undefined,
        ]
      : []),
  ]);
  const referenced = ids([
    ...REPLAYED_REFERENCES.map((name) => payload[name]),
    crosses ? payload.portalId : undefined,
    isRecord(action) ? action.targetObjectId : undefined,
  ]);
  if (event.type === "shop.paid") {
    const { money } = event.payload;
    return {
      personas: ids([payload.stallOwnerId]),
      things: ids([
        money.fromObjectId,
        money.toObjectId,
        ...(event.payload.purpose === "sale"
          ? [event.payload.goods.fromObjectId, event.payload.goods.toObjectId]
          : []),
      ]),
      referenced,
    };
  }
  // What a settlement moves by hand it names itself; everything else of an offer is in the header.
  if (
    (event.type === "delivery.acted" ||
      event.type === "delivery.given" ||
      event.type === "trade.settled") &&
    event.payload.moves !== undefined
  ) {
    const { changes, hands } = event.payload.moves;
    return {
      things: ids([
        ...hands.map(({ objectId }) => objectId),
        ...changes.flatMap(({ payload: moved }) =>
          "fromObjectId" in moved
            ? [moved.fromObjectId, "toObjectId" in moved && moved.toObjectId]
            : [],
        ),
      ]),
      // A visitor stops wearing what they hand over.
      personas: ids([
        payload.offererPersonaId,
        ...hands.map(({ to }) => (to.kind === "persona" ? to.personaId : undefined)),
      ]),
      referenced,
    };
  }
  // Whoever carries an order goes with all they hold too; a thing they put down is inside them.
  if (event.type.startsWith("order."))
    return {
      named: ids([
        payload.objectId,
        payload.targetId,
        ...(Array.isArray(payload.moved) ? payload.moved : []),
      ]),
    };
  // Someone who does what they promised goes with all they carry, to a bare spot in another room.
  if (event.type === "social.promise-kept" && event.payload.task !== undefined)
    return { named: taskThings(event.payload) };
  // So does a character that goes by its own rule, with whoever it leads.
  if (event.type === "character.arrived")
    return { named: [event.payload.objectId, ...(event.payload.along ?? [])] };
  // A traveller leaves with all they carry; whoever comes is only in the room they come to.
  if (event.type === "place.departed")
    return {
      named: event.payload.cargo.entities.map(({ objectId }) => objectId),
      personas: ids([
        event.payload.cargo.visitor?.personaId,
        ...(event.payload.cargo.companions ?? []).map((one) => one.body.personaId),
      ]),
    };
  if (event.type === "place.arrived")
    return {
      spaces: [event.payload.spaceId],
      personas: ids([
        event.payload.player?.as.personaId,
        ...(event.payload.cargo.companions ?? []).map((one) => one.as.personaId),
      ]),
    };
  if (event.type === "place.returned")
    return {
      spaces: event.payload.cargo.entities.slice(0, 1).map(({ spaceId }) => spaceId),
      personas: ids([
        event.payload.cargo.visitor?.personaId,
        ...(event.payload.cargo.companions ?? []).map((one) => one.body.personaId),
      ]),
    };
  if (event.type === "place.refused") return {};
  // Those who bear something go with it, and all they hold; a visitor among them by their persona.
  if (event.type === "lift.carried")
    return {
      named: carriedAlong(event.payload),
      personas: event.payload.bearers.flatMap((one) =>
        one.kind === "persona" ? [one.personaId] : [],
      ),
    };
  if (event.type === "person.learned" || event.type === "person.worked") {
    const { person } = event.payload;
    return person.kind === "persona"
      ? { personas: [person.personaId] }
      : { named: [person.objectId] };
  }
  return asksOnly(event) ? { referenced: [...things, ...referenced] } : { things, referenced };
}

/**
 * A world's state kept live by its owner, with its rows, their running fingerprint and their place
 * indexes. Built once (a whole-state step), then handed to `executeWorldKernel` for each act, which
 * moves it on only when the act is kept. The rows are its own: nothing else can open a transaction
 * on them, so they always hold the live state. An act on a place leaves the whole state to be put
 * together from the rows when someone reads `state`.
 */
export class LiveWorld implements LiveRows<WorldState> {
  readonly #rows: RowStore;
  readonly #indexes: PlaceIndexes;
  #version: StateVersion;
  #materialized = 0;
  #noted = 0;
  #sorted = 0;
  readonly #count = (items: number): void => {
    this.#materialized += items;
  };

  private constructor(state: WorldState, indexes: PlaceIndexes, rows: RowStore) {
    this.#version = StateVersion.of(state);
    this.#indexes = indexes;
    residentIndexes.set(this, indexes.residents);
    this.#rows = rows;
  }

  /**
   * A live world holding `state`; validates it, hashes every row once and indexes it. `observe`,
   * for tests and measurements, is told of every row placed after the place indexes are.
   */
  static from(state: WorldState, observe?: RowObserver): LiveWorld {
    const created = createWorldState(state);
    const indexes = new PlaceIndexes();
    const observer: RowObserver =
      observe === undefined
        ? indexes.observe
        : (table, key, before, after) => {
            indexes.observe(table, key, before, after);
            observe(table, key, before, after);
          };
    return new LiveWorld(created, indexes, RowStore.from(worldRows(created), observer));
  }

  /** A live world rebuilt from rows, such as a snapshot's. */
  static fromRows(rows: Iterable<Row>): LiveWorld {
    return LiveWorld.from(worldStateFromRows(rows));
  }

  /** The whole live state, put together from the rows first if an act on a place changed them. */
  get state(): WorldState {
    return this.#version.state(this.#rows, this.#count);
  }

  /** The running fingerprint of the world's rows. */
  get fingerprint(): string {
    return this.#rows.fingerprint;
  }

  /**
   * The state hash of the live state, `worldStateFingerprint(state)`, kept running: the
   * fingerprint with the header row's private cognition left out, which hashes the header once.
   */
  get stateHash(): string {
    return this.#rows.fingerprintWith(WORLD_HEADER_TABLE, WORLD_HEADER_KEY, physicalHeader);
  }

  /** The work counted since the world was built. */
  steps(): LiveWorldSteps {
    return Object.freeze({
      ...this.#rows.steps(),
      ...this.#indexes.steps(),
      materialized: this.#materialized,
      noted: this.#noted,
      sorted: this.#sorted,
    });
  }

  /** Every row, sorted by table then key. Whole-state: for snapshots and full checks only. */
  rows(): Generator<Row> {
    return this.#rows.rows();
  }

  stage(next: WorldState): StagedRows {
    const before = this.state;
    const transaction = this.#rows.begin();
    try {
      transaction.readWhole();
      writeWorldRows(transaction, before, next);
    } catch (error) {
      throw new StagingFailed(error, transaction.rollback());
    }
    return this.#staged(transaction, StateVersion.of(next));
  }

  /** What an act that read the whole state read, for one refused before it staged any row. */
  wholeRead(): RowAccessReport {
    const transaction = this.#rows.begin();
    transaction.readWhole();
    return transaction.rollback();
  }

  /** The rows `transaction` wrote, which make `next`, for the executor to keep or put back. */
  #staged(transaction: RowTransaction, next: StateVersion): StagedRows {
    const base = this.#version;
    const written = transaction.written();
    this.#passTo(base, next, written, "before");
    let open = true;
    return Object.freeze({
      commit: () => {
        const report = transaction.commit();
        open = false;
        this.#version = next;
        return report;
      },
      rollback: () => {
        if (!open) return transaction.rollback();
        open = false;
        this.#passTo(next, base, written, "after");
        return transaction.rollback();
      },
      report: () => transaction.report(),
    });
  }

  /** The store's rows are now `next`'s; `from` held `side` of each row that differs. */
  #passTo(
    from: StateVersion,
    next: StateVersion,
    rows: readonly RowChange[],
    side: "before" | "after",
  ): void {
    this.#noted += rows.length;
    from.passTo(next, changesOf(rows, side));
  }

  /**
   * Moves the live world to `next`, a state an act on this world's lineage produced, such as a
   * look-ahead's result being adopted or a look-ahead being discarded back to where it began.
   * Writes only the rows that differ by reference; `next` is not validated again.
   */
  adopt(next: WorldState): RowAccessReport {
    return this.stage(next).commit();
  }

  /**
   * This version of the world, to pass as `partition.state` with this world as `options.live`: the
   * whole state once it is put together, else a stand-in holding only the header's fields, which
   * names the version without putting the whole state together. Read `state` for the whole state.
   */
  get current(): WorldState {
    return this.#version.current();
  }

  /** This version of the world, to read after the world has moved on. */
  version(): WorldVersion {
    const version = this.#version;
    return Object.freeze({
      current: () => version.current(),
      state: () => version.state(this.#rows, this.#count),
      item: (table: string, key: string) => version.item(this.#rows, table, key),
      alight: () => version.alight(this.#rows, this.#indexes.keys("alight", "alight")),
    });
  }

  /**
   * Remembers where the world stands, so its owner can put back acts the kernel kept (a trial, or an
   * act its journal then refused): `undo` restores the rows, their indexes and the version, and
   * `changes` lists the rows that differ, which are the rows to store. Holds nest, innermost first.
   */
  hold(): WorldHold {
    const version = this.#version;
    const rows = this.#rows.hold();
    return Object.freeze({
      changes: rows.changes,
      keep: rows.keep,
      undo: () =>
        rows.undo((undone) => {
          const left = this.#version;
          if (left === version) return;
          this.#passTo(left, version, undone, "after");
          this.#version = version;
        }),
    });
  }

  /**
   * Moves the clock and nothing else, as a command that runs at a later time does once a lazy
   * advance found no boundary on the way. Writes the header row alone.
   */
  moveClock(simulationTime: WorldState["simulationTime"]): void {
    this.#onHeader((state) => {
      if (simulationTime < state.simulationTime)
        throw new RowStoreError("a world's clock never moves back");
      return { simulationTime };
    });
  }

  /**
   * Changes fields of the state that belong to no thing, which their owner has validated, after an act
   * and beside it. Writes the header row alone.
   */
  amend(
    fields: Partial<
      Pick<WorldState, "games" | "revision" | "simulationTime" | "quoteRevisions">
    > & {
      readonly privateHoldings?: WorldState["privateHoldings"] | undefined;
    },
  ): void {
    this.#onHeader(() => fields as Partial<WorldState>);
  }

  /** Changes the header row's own fields, reading and writing that row alone. */
  #onHeader(change: (state: WorldState) => Partial<WorldState>): RowAccessReport {
    const transaction = this.#rows.begin();
    try {
      const held = decodeHeader(transaction.read(WORLD_HEADER_TABLE, WORLD_HEADER_KEY));
      const header: WorldHeader = Object.freeze({
        ...held,
        // A field changed to nothing is gone, as from a state put together without it.
        state: Object.freeze(
          Object.fromEntries(
            Object.entries({
              ...held.state,
              ...change(held.state as unknown as WorldState),
            }).filter(([, value]) => value !== undefined),
          ),
        ) as typeof held.state,
      });
      transaction.write(WORLD_HEADER_TABLE, WORLD_HEADER_KEY, header);
      return this.#staged(transaction, StateVersion.under(header)).commit();
    } catch (error) {
      transaction.rollback();
      throw error;
    }
  }

  /** The thing with this id as it stands, read alone; `undefined` when there is none. */
  thing(objectId: string): WorldState["entities"][number] | undefined {
    return this.#rows.value("thing", objectId) as WorldState["entities"][number] | undefined;
  }

  /** Occupants of one room, without assembling the partition. */
  occupants(room: string): readonly string[] {
    return this.#indexes.keys("space", room);
  }

  /** The visitors, what they hold and what burns, as they stand, read through the place indexes. */
  readonly visitors: WorldVisitors = {
    body: (visitor) => this.#body(visitorKey(visitor)),
    using: (personaId) => this.#indexes.keys("persona", personaId).sort().map(this.#body),
    standing: (spaceId) => this.#indexes.keys("room", spaceId).sort().map(this.#body),
    all: () => this.#indexes.keys("visitor", "visitor").sort().map(this.#body),
    instructed: () => this.#indexes.has("instructed", "active"),
    shared: () => this.#indexes.values("player") > 1,
    held: () => this.#possessions(this.#indexes.keys("held", "held")),
    heldBy: (holders) =>
      this.#possessions([...new Set(holders)].flatMap((id) => this.#indexes.keys("hands", id))),
    burning: () => this.#indexes.keys("burning", "burning").sort() as ObjectId[],
    isBrought: (objectId) => isBroughtArchetype(this.thing(objectId)?.archetypeId ?? ""),
  };

  readonly #body = (key: string) => this.#rows.value("visitor", key) as VisitorBody;

  #possessions(ids: readonly string[]) {
    return ids.flatMap((id) => possessionOf(this.thing(id)!)).sort(byId);
  }

  /** The things `objectIds` name and everything inside them, at any depth, read alone. */
  within(objectIds: Iterable<string>): readonly WorldState["entities"][number][] {
    const found = new Map<string, WorldState["entities"][number]>();
    const walk = new Set(objectIds);
    for (const id of walk) {
      const thing = this.thing(id);
      if (thing !== undefined) found.set(id, thing);
      for (const inside of this.#indexes.keys("container", id)) walk.add(inside);
    }
    return [...found.values()];
  }

  /** The header row of the physical state, as `worldRows(physicalWorldState(state))` lists it. */
  get physicalHeader(): unknown {
    return physicalHeader(this.#rows.value(WORLD_HEADER_TABLE, WORLD_HEADER_KEY));
  }

  /**
   * A live world of its own holding the same state, for another owner to change: no row is hashed
   * or validated again.
   */
  fork(): LiveWorld {
    const indexes = new PlaceIndexes();
    const fork = new LiveWorld(this.#version.current(), indexes, this.#rows.fork(indexes.observe));
    fork.#version = this.#version.copy();
    return fork;
  }

  /** Whether `state` is this world's live state: `state` or `current`. */
  holds(state: WorldState): boolean {
    return this.#version.holds(state);
  }

  /**
   * The place an act on `seeds` reads: the header; every thing in the seeds' spaces and the
   * spaces of the things named, with whatever holds, shelters or is in one of those; every actor,
   * every portal, whoever has still to cross a portal the seeds name, what is `referenced` and,
   * for `timed` seeds, what time alone changes, each with only what holds or shelters it; and their
   * per-thing records. Read in a transaction, through the place indexes, so its cost is the place's size, not the world's.
   * When those rows are not a valid state on their own, the place is the whole state (`whole`),
   * read in the same transaction.
   */
  place(seeds: PlaceSeeds): LivePlace<WorldState> {
    const transaction = this.#rows.begin();
    let view: PlaceView | undefined;
    try {
      view = this.#read(transaction, seeds);
    } catch {
      view = undefined;
    }
    return this.#open(transaction, view);
  }

  /**
   * Applies one journaled event. Without player vitals, `time.advanced` needs only the header. An event that reads
   * only the header and the things it names (`REPLAYED_ON_A_PLACE`) runs on their place and writes
   * only its changed rows. Any other, or one the place cannot take, runs on the whole state.
   */
  replay(event: WorldEvent): RowAccessReport {
    if (
      (event.type === "resident.stepped" ||
        event.type === "resident.took" ||
        event.type === "resident.dropped") &&
      event.payload.damage?.harm
    )
      return this.adopt(reduceWorldEvent(this.state, event));
    if (event.waterHarm || event.playerVitals)
      return this.adopt(reduceWorldEvent(this.state, event));
    if (event.type === "time.advanced")
      return this.#onHeader((state) => advanceWorldClock(state, event));
    if (!REPLAYED_ON_A_PLACE.has(event.type))
      return this.adopt(reduceWorldEvent(this.state, event));
    const transaction = this.#rows.begin();
    let view: PlaceView | undefined;
    let next: WorldState | undefined;
    try {
      view = this.#read(transaction, replaySeeds(event));
      if (view !== undefined) next = reducePlaceEvent(view.state, event, view.elsewhere);
    } catch {
      // The place cannot take the event: the whole state does, in the same transaction.
      view = undefined;
      next = undefined;
    }
    const place = this.#open(transaction, view);
    try {
      next ??= reduceWorldEvent(place.state, event);
    } catch (error) {
      place.release();
      throw error;
    }
    try {
      return place.stage(next).commit();
    } catch (error) {
      // An event that adds, removes or reorders items of a collection a policy orders runs whole.
      if (!(error instanceof StagingFailed && error.failure instanceof NotOnAPlace)) throw error;
      return readBefore(error.access, this.adopt(reduceWorldEvent(this.state, event)));
    }
  }

  /** The place `view` read in `transaction`; with none, the whole state, in that transaction. */
  #open(transaction: RowTransaction, view: PlaceView | undefined): LivePlace<WorldState> {
    const base = this.#version;
    let staged = false;
    if (view === undefined) transaction.readWhole();
    return Object.freeze({
      state: view === undefined ? base.state(this.#rows, this.#count) : view.state,
      ...(view === undefined
        ? { whole: true }
        : { elsewhere: view.elsewhere, rooms: view.rooms, sought: view.sought }),
      release: () => transaction.rollback(),
      stage: (next: WorldState): StagedPlace<WorldState> => {
        if (staged) throw new RowStoreError("a place is staged once");
        staged = true;
        let version: StateVersion;
        try {
          if (view === undefined) {
            writeWorldRows(transaction, base.state(this.#rows, this.#count), next);
            version = StateVersion.of(next);
          } else {
            const { header, changes } = placeChanges(view, next, this.#beside(transaction));
            for (const [table, rows] of changes)
              for (const [key, value] of rows) transaction.write(table, key, value);
            transaction.write(WORLD_HEADER_TABLE, WORLD_HEADER_KEY, header);
            version = StateVersion.under(header);
          }
        } catch (error) {
          throw new StagingFailed(error, transaction.rollback());
        }
        return Object.freeze({
          state: () => version.state(this.#rows, this.#count),
          ...this.#staged(transaction, version),
        });
      },
    });
  }

  /** What a change on a place asks of the rows outside it, read in the act's transaction. */
  #beside(transaction: RowTransaction): RowsBeside {
    const rank = (table: string, key: string): unknown => transaction.read(rankTable(table), key);
    return {
      holds: (table, key) => this.#rows.value(table, key) !== undefined,
      count: (table) => this.#rows.count(table),
      rank,
      ordered: (table) => {
        const keys = [...this.#rows.keys(table)];
        if (this.#rows.count(rankTable(table)) === 0) return keys.sort(compare);
        const ranks = new Map(keys.map((key) => [key, rank(table, key) as number]));
        return keys.sort((left, right) => ranks.get(left)! - ranks.get(right)!);
      },
      // A carried record's row key may sort apart from the record, against one held elsewhere.
      unordered: (table, added) =>
        table === "surface-carried" &&
        added.size > 0 &&
        ([...added.values()].some((item) => isRecord(item) && !sortsAsItsKey(item)) ||
          this.#indexes.has("unsorted", "unsorted")),
      holdsComponent: (componentId, objectId) => {
        const other = (key: string): boolean => key !== objectId;
        if (this.#indexes.some("component", componentId, other)) return true;
        const host = derivedComponentHost(componentId);
        return (
          host !== undefined &&
          other(host) &&
          componentIdsOf(this.#rows.value("thing", host)).includes(componentId)
        );
      },
    };
  }

  /** Whether a record of a thing outside the place names `id`. */
  #namedBeside(
    table: string,
    index: PlaceIndexName,
    owner: string,
    id: string,
    things: ReadonlyMap<string, unknown>,
  ): boolean {
    return this.#indexes.some(index, id, (key) => {
      const item = this.#rows.value(table, key);
      return isRecord(item) && !things.has(item[owner] as string);
    });
  }

  /** `keys` in ascending order, each counted. */
  #inOrder(keys: Iterable<string>): string[] {
    const sorted = [...keys].sort(compare);
    this.#sorted += sorted.length;
    return sorted;
  }

  /**
   * The ids of a place's things in ascending order. The index keeps what is sought in order, so with
   * `sought` only the other ids are sorted, and merged into it.
   */
  #thingsInOrder(ids: Iterable<string>, sought: boolean): string[] {
    if (!sought) return this.#inOrder(ids);
    const kept = this.#indexes.sought();
    const others = this.#inOrder([...ids].filter((id) => !this.#indexes.isSought(id)));
    const merged: string[] = [];
    let at = 0;
    for (const id of others) {
      while (at < kept.length && kept[at]! < id) merged.push(kept[at++]!);
      merged.push(id);
    }
    while (at < kept.length) merged.push(kept[at++]!);
    return merged;
  }

  #read(transaction: RowTransaction, seeds: PlaceSeeds): PlaceView | undefined {
    const header = decodeHeader(transaction.read(WORLD_HEADER_TABLE, WORLD_HEADER_KEY));
    if (!header.rowed.includes("thing")) return undefined;
    const things = new Map<string, Readonly<Record<string, unknown>>>();
    const queue: string[] = [];
    // The things of the act's own place, read with what is in them. Any other is there only because
    // a rule asks about it, and what else its shelter or container holds is no part of the act.
    const local = new Set<string>();
    const want = (id: unknown, isLocal = false): void => {
      if (typeof id !== "string" || id.length === 0) return;
      const known = things.has(id);
      if (!known) {
        const thing = transaction.read("thing", id);
        if (!isRecord(thing)) return;
        things.set(id, thing);
      }
      const joins = isLocal && !local.has(id);
      if (joins) local.add(id);
      if (joins || !known) queue.push(id);
    };
    const spaces = new Set(seeds.spaces ?? []);
    const hosts = (seeds.components ?? []).flatMap((id) => {
      const derived = derivedComponentHost(id);
      return [...this.#indexes.keys("component", id), ...(derived === undefined ? [] : [derived])];
    });
    for (const id of [...(seeds.things ?? []), ...hosts]) {
      want(id, true);
      const named = things.get(id);
      if (typeof named?.spaceId === "string") spaces.add(named.spaceId);
      // Whoever has still to cross a portal the act may change, which may be from another space.
      if (named?.portal !== undefined)
        for (const mover of this.#indexes.keys("crossing", id)) want(mover);
    }
    for (const space of spaces) {
      if (seeds.speechRange === undefined) {
        for (const id of this.#indexes.keys("space", space)) want(id, true);
        continue;
      }
      const index = this.#indexes.observers;
      const first = index.rooms.get(space)?.[0];
      if (!first) continue;
      // The resolver uses the first occupant's frame and the room origin. Its
      // exact distance, weather and body tests still decide who hears the words.
      want(first, true);
      const pose = things.get(first)!.pose as WorldState["entities"][number]["pose"];
      const origin = { ...pose, coordinates: pose.coordinates.map(() => 0n) };
      for (const id of index.near(origin, seeds.speechRange, space)) want(id, true);
      for (const id of index.shelters.get(space) ?? []) want(id, true);
    }
    for (const id of seeds.named ?? []) want(id, true);
    for (const id of seeds.referenced ?? []) want(id);
    for (const id of seeds.bindings ?? []) {
      const binding = transaction.read("asset-binding", id);
      if (isRecord(binding)) want(binding.subjectId);
    }
    if (seeds.sought === true) for (const id of this.#indexes.sought()) want(id);
    if (seeds.regions === true) for (const id of this.#indexes.keys("region", "region")) want(id);
    // Rules an act runs read every actor (its decision queue, wellbeing and lifecycle) and every
    // portal (the sides of a guarded anchor graph), wherever they are.
    if (!seeds.localInteraction && !seeds[beforeDeadline])
      for (const id of this.#indexes.keys("actor", "actor")) want(id);
    for (const id of this.#indexes.keys("portal", "portal")) want(id);
    const elements = (header.state as Partial<WorldState>).elements;
    const rowedMaterials = header.rowed.includes("fuel");
    const alight = rowedMaterials
      ? this.#indexes.keys("alight", "alight")
      : alightIn(header.state as Partial<WorldState>);
    if (seeds.flames && !seeds.timed && elements?.fire) for (const id of alight) want(id);
    const everyMaterial =
      rowedMaterials && (seeds.timed || seeds.materials) ? this.#rows.keys("fuel") : [];
    if (this.#indexes.hasTemporaryHolds)
      for (const persona of seeds.personas ?? [])
        for (const id of this.#indexes.keys("heldFor", "for:" + persona)) want(id, true);
    const pursued = new Set<string>();
    if (seeds.allVisitors)
      for (const body of this.visitors.all()) {
        pursued.add(body.personaId);
        if (body.coverId) want(body.coverId);
      }
    if (seeds.timed === true) {
      for (const trail of (header.state as Partial<WorldState>).pursuits ?? []) {
        if (trail.nextAt === null) continue;
        want(trail.objectId);
        pursued.add(trail.personaId);
        for (const body of this.visitors.using(trail.personaId))
          if (body.coverId) want(body.coverId);
      }
      if (pursued.size) {
        for (const { objectId } of this.visitors.held()) want(objectId);
        for (const id of this.visitors.burning()) want(id);
      }
      const flames = new Set(alight);
      const fuels = rowedMaterials ? everyMaterial : (elements?.fuels ?? []).map(({ id }) => id);
      for (const id of fuels) want(id, !!elements?.waters || flames.has(id));
      if (elements)
        for (const part of (header.state as Partial<WorldState>).structure ?? [])
          want(part.id, true);
      if (elements?.waters)
        for (const tie of elements.ties ?? []) {
          want(tie.objectId);
          want(tie.to);
        }
      // A lamp may be exposed to water even when it has no tracked material.
      if (seeds.flames || elements)
        for (const id of this.#indexes.keys("burning", "burning")) want(id);
      const walked = new Set<string>();
      for (const { movement, spaceId } of things.values())
        if (isRecord(movement) && movement.status === "active" && typeof spaceId === "string")
          walked.add(spaceId);
      for (const space of walked) for (const id of this.#indexes.keys("cover", space)) want(id);
      if (this.#indexes.hasTemporaryHolds)
        for (const id of this.#indexes.keys("heldFor", "timed")) want(id);
      for (const name of TIMED_INDEXES)
        for (const id of this.#indexes.keys(name, "timed")) want(id);
    }
    // The scripted cognition record is checked whole with each act, so each thing an entry names
    // is read too: its actor (read above), its target and whoever it is attributed to.
    const scripted = (header.state as { readonly scriptedCognition?: unknown }).scriptedCognition;
    if (
      !seeds.localInteraction &&
      !seeds[beforeDeadline] &&
      isRecord(scripted) &&
      Array.isArray(scripted.entries)
    )
      for (const entry of scripted.entries as readonly unknown[])
        if (isRecord(entry)) {
          want(entry.targetObjectId);
          want(entry.attributedTo);
        }
    for (let next = 0; next < queue.length; next += 1) {
      const id = queue[next]!;
      const thing = things.get(id)!;
      const isLocal = local.has(id);
      // What holds or shelters a thing is in its space, so it is the act's own when that space is.
      want(thing.locationId);
      want(isRecord(thing.containment) ? thing.containment.containerId : undefined);
      // An actor's chosen action names its target, which may be anywhere.
      want(isRecord(thing.selectedAction) ? thing.selectedAction.targetObjectId : undefined);
      if (seeds.timed && Array.isArray(thing.workSites))
        for (const site of thing.workSites) want(site.objectId);
      if (!isLocal) continue;
      for (const other of this.#indexes.keys("location", id)) want(other, true);
      for (const other of this.#indexes.keys("container", id)) want(other, true);
    }
    // Check the opposite end without admitting its room or following unrelated chains.
    const ends = new Set<string>();
    const counterpart = (a: string, b: string) => {
      if (things.has(a)) ends.add(b);
      if (things.has(b)) ends.add(a);
    };
    if (seeds.fastenings) {
      for (const { on, to } of seeds.fastenings)
        if ("entityId" in on && to !== undefined) counterpart(on.entityId, to);
    } else {
      for (const { objectId, to } of elements?.ties ?? []) counterpart(objectId, to);
    }
    for (const id of ends) want(id);
    const ids = this.#thingsInOrder(things.keys(), seeds.sought === true);
    const state: Record<string, unknown> = { ...header.state };
    let materials: readonly string[] = [];
    if (rowedMaterials) {
      // Rules ask what is alight and how supports fare wherever they are, and what a gone thing
      // weighed that an act puts back.
      const asked = new Set([
        ...ids,
        ...everyMaterial,
        ...alight,
        ...((header.state as Partial<WorldState>).structure ?? []).map(({ id }) => id),
        ...(seeds.things ?? []),
        ...(seeds.named ?? []),
        ...(seeds.referenced ?? []),
      ]);
      // One material of another place tells an act that takes this place's last that more are left.
      const other = this.#rows.find("fuel", (id) => !things.has(id));
      if (other !== undefined) asked.add(other);
      materials = this.#inOrder(asked);
    }
    for (const collection of WORLD_ROW_COLLECTIONS) {
      if (!header.rowed.includes(collection.table)) continue;
      const rows = new Map<string, unknown>();
      if (collection.of === "thing") for (const id of ids) rows.set(id, things.get(id));
      else if (collection.of === "dead")
        for (const key of this.#indexes.keys("dead", "dead"))
          rows.set(key, transaction.read(collection.table, key));
      else if (collection.of === "household") {
        // On admission every life resolves to a household. A place needs only those
        // names. Empty households stay in the store, including after the last death.
        const life = state.lifecycle as NonNullable<WorldState["lifecycle"]>;
        for (const { householdId } of [...life.entries, ...(life.lineage ?? [])])
          rows.set(householdId, householdId);
      } else if (collection.of === "persona")
        for (const persona of [...(seeds.personas ?? []), ...pursued])
          for (const key of this.#indexes.keys("persona", persona))
            rows.set(key, transaction.read(collection.table, key));
      else
        for (const id of collection.of === "material" ? materials : ids)
          for (const key of collection.of === "self" || collection.of === "material"
            ? [id]
            : this.#indexes.keys(collection.of, id)) {
            const value = transaction.read(collection.table, key);
            if (value !== undefined) rows.set(key, value);
          }
      // A collection a policy orders keeps that order in the place, from the ranks of the items
      // the place holds, so its rules see it as kept.
      let keys: string[];
      if (header.ordered.includes(collection.table)) {
        const ranks = new Map<string, number>();
        for (const key of rows.keys()) {
          const rank = transaction.read(rankTable(collection.table), key);
          if (!Number.isInteger(rank)) throw new RowStoreError("an ordered item has no rank");
          ranks.set(key, rank as number);
        }
        keys = [...rows.keys()].sort((left, right) => ranks.get(left)! - ranks.get(right)!);
        this.#sorted += keys.length;
        // Rows keyed by the thing's own id were read in the order of the things.
      } else if (["thing", "self", "material"].includes(collection.of)) keys = [...rows.keys()];
      else keys = this.#inOrder(rows.keys());
      put(state, collection, keys, rows);
    }
    const indexes = this.#indexes;
    return {
      state: createWorldState(state as unknown as WorldState),
      header,
      rooms: spaces,
      sought: seeds.sought === true,
      elsewhere: Object.freeze({
        things: this.#rows.count("thing") - things.size,
        assetBindings:
          this.#rows.count("asset-binding") -
          itemsAt(state, WORLD_ROW_COLLECTIONS.find(({ table }) => table === "asset-binding")!)
            .length,
        get shared(): boolean {
          return indexes.values("player") > 1;
        },
        get made(): number {
          let here = 0;
          for (const { made } of things.values()) if (made === true) here += 1;
          return indexes.count("made", "made") - here;
        },
        individual: (name: string): boolean =>
          indexes.some("individual", name, (key) => !things.has(key)),
        holds: (id: string): boolean =>
          !things.has(id) && this.#rows.value("thing", id) !== undefined,
        names: (id: string): boolean =>
          this.#indexes.some("mention", id, (key) => !things.has(key)) ||
          this.#namedBeside("asset-binding", "binding", "subjectId", id, things) ||
          this.#namedBeside("surface-carried", "carried", "objectId", id, things) ||
          this.#indexes.some("known", id, () => true),
      }),
    };
  }
}
