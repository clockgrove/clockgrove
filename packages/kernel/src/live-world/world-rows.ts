import { createWorldState, type WorldState } from "@clockgrove/domain";
import { type RowAccessReport, RowStore, RowStoreError, type RowTransaction } from "./rows.js";

/** A world's per-thing collection kept one row per item, keyed by the item's id. */
interface RowedCollection {
  readonly table: string;
  /** Where the collection sits in a `WorldState`: a top-level field, or a field of one. */
  readonly path: readonly [string] | readonly [string, string];
  readonly id: string;
}

/** The table holding the one header row: everything in a state outside the rowed collections. */
export const WORLD_HEADER_TABLE = "world";
export const WORLD_HEADER_KEY = "header";

/** The per-thing collections of a `WorldState`, each with the table its rows live in. */
export const WORLD_ROW_COLLECTIONS: readonly RowedCollection[] = Object.freeze([
  { table: "thing", path: ["entities"], id: "objectId" },
  { table: "wellbeing", path: ["wellbeing", "entries"], id: "objectId" },
  { table: "plant", path: ["ecology", "plants"], id: "objectId" },
  { table: "perishable", path: ["ecology", "perishables"], id: "objectId" },
  { table: "water", path: ["ecology", "waterHolders"], id: "objectId" },
  { table: "lifecycle", path: ["lifecycle", "entries"], id: "objectId" },
  { table: "lineage", path: ["lifecycle", "lineage"], id: "objectId" },
  { table: "asset-binding", path: ["assetBindings"], id: "bindingId" },
] as const);

/**
 * The header row's value: the state with each rowed collection taken out, and the tables those
 * collections went to. A collection stays in the header when its items are not in strictly
 * ascending id order, since rows are put back in key order.
 */
interface WorldHeader {
  readonly state: Record<string, unknown>;
  readonly rowed: readonly string[];
}

type Row = readonly [table: string, key: string, value: unknown];

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The collection's items keyed by id, or `undefined` when it is absent or must stay in the header. */
function itemsOf(
  state: Readonly<Record<string, unknown>>,
  collection: RowedCollection,
): readonly (readonly [string, unknown])[] | undefined {
  const [first, second] = collection.path;
  const parent = second === undefined ? state : state[first];
  if (!isRecord(parent)) return undefined;
  const items = parent[second ?? first];
  if (!Array.isArray(items)) return undefined;
  const keyed: (readonly [string, unknown])[] = [];
  for (const item of items) {
    const key: unknown = isRecord(item) ? item[collection.id] : undefined;
    if (typeof key !== "string" || key.length === 0) return undefined;
    const previous = keyed.at(-1)?.[0];
    if (previous !== undefined && compare(previous, key) >= 0) return undefined;
    keyed.push([key, item]);
  }
  return keyed;
}

interface SplitState {
  readonly header: WorldHeader;
  readonly collections: ReadonlyMap<string, readonly (readonly [string, unknown])[]>;
}

function split(state: WorldState): SplitState {
  const rest: Record<string, unknown> = { ...state };
  const collections = new Map<string, readonly (readonly [string, unknown])[]>();
  for (const collection of WORLD_ROW_COLLECTIONS) {
    const items = itemsOf(state as unknown as Record<string, unknown>, collection);
    if (items === undefined) continue;
    collections.set(collection.table, items);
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
      rowed: Object.freeze([...collections.keys()]),
    }),
    collections,
  };
}

/** A state's rows: its header, then one per item of each rowed collection. Whole-state. */
export function* worldRows(state: WorldState): Generator<Row> {
  const { header, collections } = split(state);
  yield [WORLD_HEADER_TABLE, WORLD_HEADER_KEY, header];
  for (const [table, items] of collections)
    for (const [key, item] of items) yield [table, key, item];
}

/**
 * The `WorldState` a set of rows holds, validated as a new state. Whole-state: for restarts and
 * full checks only.
 */
export function worldStateFromRows(rows: Iterable<Row>): WorldState {
  let header: WorldHeader | undefined;
  const tables = new Map<string, (readonly [string, unknown])[]>();
  for (const [table, key, value] of rows) {
    if (table === WORLD_HEADER_TABLE) {
      if (key !== WORLD_HEADER_KEY || header !== undefined || !isRecord(value))
        throw new RowStoreError("a world has exactly one header row");
      header = value as unknown as WorldHeader;
      continue;
    }
    let items = tables.get(table);
    if (items === undefined) tables.set(table, (items = []));
    items.push([key, value]);
  }
  if (header === undefined) throw new RowStoreError("a world has exactly one header row");
  const state: Record<string, unknown> = { ...header.state };
  for (const table of tables.keys())
    if (!header.rowed.includes(table)) throw new RowStoreError(`rows of an unknown table ${table}`);
  for (const collection of WORLD_ROW_COLLECTIONS) {
    if (!header.rowed.includes(collection.table)) continue;
    const items = [...(tables.get(collection.table) ?? [])]
      .sort((left, right) => compare(left[0], right[0]))
      .map(([, item]) => item);
    const [first, second] = collection.path;
    if (second === undefined) state[first] = items;
    else state[first] = { ...(state[first] as Record<string, unknown>), [second]: items };
  }
  return createWorldState(state as unknown as WorldState);
}

/**
 * Writes into `transaction` the rows that differ between `before`, whose rows the store holds, and
 * `after`: the header, and each item whose value is not the very value it was. Each row written is
 * read first, and a store that does not hold `before` is refused.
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
  for (const collection of WORLD_ROW_COLLECTIONS) {
    const { table } = collection;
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
}

/** A state an owner keeps live between acts, with the rows that hold it. */
export interface LiveRows<TState> {
  readonly state: TState;
  /** Writes the rows that differ between the live state and `next`, in one open transaction. */
  readonly stage: (next: TState) => StagedRows;
}

/**
 * A world's state kept live by its owner, with its rows and their running fingerprint. Built once
 * (a whole-state step), then handed to `executeWorldKernel` for each act, which moves it on only
 * when the act is kept.
 */
export class LiveWorld implements LiveRows<WorldState> {
  readonly rows: RowStore;
  #state: WorldState;

  private constructor(state: WorldState, rows: RowStore) {
    this.#state = state;
    this.rows = rows;
  }

  /** A live world holding `state`; validates it and hashes every row once. */
  static from(state: WorldState): LiveWorld {
    const created = createWorldState(state);
    return new LiveWorld(created, RowStore.from(worldRows(created)));
  }

  /** A live world rebuilt from rows, such as a snapshot's. */
  static fromRows(rows: Iterable<Row>): LiveWorld {
    return LiveWorld.from(worldStateFromRows(rows));
  }

  get state(): WorldState {
    return this.#state;
  }

  /** The running fingerprint of the world's rows. */
  get fingerprint(): string {
    return this.rows.fingerprint;
  }

  stage(next: WorldState): StagedRows {
    const transaction = this.rows.begin();
    try {
      writeWorldRows(transaction, this.#state, next);
    } catch (error) {
      transaction.rollback();
      throw error;
    }
    return Object.freeze({
      commit: () => {
        const report = transaction.commit();
        this.#state = next;
        return report;
      },
      rollback: () => transaction.rollback(),
    });
  }
}
