import { createWorldState, type WorldState } from "@clockgrove/domain";
import {
  type RowAccessReport,
  type RowSteps,
  RowStore,
  RowStoreError,
  type RowTransaction,
} from "./rows.js";

/** A world's per-thing collection kept one row per item, keyed by what makes the item unique. */
interface RowedCollection {
  readonly table: string;
  /** Where the collection sits in a `WorldState`: a top-level field, or a field of one. */
  readonly path: readonly [string] | readonly [string, string];
  /** The item's row key, or `undefined` when it has none. */
  readonly key: (item: Readonly<Record<string, unknown>>) => string | undefined;
}

/** The table holding the one header row: everything in a state outside the rowed collections. */
export const WORLD_HEADER_TABLE = "world";
export const WORLD_HEADER_KEY = "header";

const field =
  (name: string) =>
  (item: Readonly<Record<string, unknown>>): string | undefined => {
    const value = item[name];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };

/** A carried record is unique by its holder and channel; NUL never occurs in either. */
const carriedKey = (item: Readonly<Record<string, unknown>>): string | undefined => {
  const objectId = field("objectId")(item);
  const channel = field("channel")(item);
  return objectId === undefined || channel === undefined || `${objectId}${channel}`.includes("\0")
    ? undefined
    : `${objectId}\0${channel}`;
};

/** The per-thing collections of a `WorldState`, each with the table its rows live in. */
export const WORLD_ROW_COLLECTIONS: readonly RowedCollection[] = Object.freeze([
  { table: "thing", path: ["entities"], key: field("objectId") },
  { table: "wellbeing", path: ["wellbeing", "entries"], key: field("objectId") },
  { table: "plant", path: ["ecology", "plants"], key: field("objectId") },
  { table: "perishable", path: ["ecology", "perishables"], key: field("objectId") },
  { table: "water", path: ["ecology", "waterHolders"], key: field("objectId") },
  { table: "lifecycle", path: ["lifecycle", "entries"], key: field("objectId") },
  { table: "lineage", path: ["lifecycle", "lineage"], key: field("objectId") },
  { table: "asset-binding", path: ["assetBindings"], key: field("bindingId") },
  { table: "surface-carried", path: ["surfaces", "carried"], key: carriedKey },
] as const);

const ROWED_TABLES: ReadonlySet<string> = new Set(WORLD_ROW_COLLECTIONS.map(({ table }) => table));

/**
 * The header row's value: the state with each rowed collection taken out, the tables those
 * collections went to, and, for a collection whose items are not in ascending key order (an order
 * a policy set), its keys in the state's order. A collection whose items lack a unique key stays
 * in the header.
 */
interface WorldHeader {
  readonly state: Record<string, unknown>;
  readonly rowed: readonly string[];
  readonly order: Readonly<Record<string, readonly string[]>>;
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
  if (!Array.isArray(items)) return undefined;
  const keyed: (readonly [string, unknown])[] = [];
  const seen = new Set<string>();
  let ascending = true;
  for (const item of items) {
    const key = isRecord(item) ? collection.key(item) : undefined;
    if (key === undefined || seen.has(key)) return undefined;
    const previous = keyed.at(-1)?.[0];
    if (previous !== undefined && compare(previous, key) >= 0) ascending = false;
    seen.add(key);
    keyed.push([key, item]);
  }
  return { items: keyed, ascending };
}

interface SplitState {
  readonly header: WorldHeader;
  readonly collections: ReadonlyMap<string, readonly (readonly [string, unknown])[]>;
}

function split(state: WorldState): SplitState {
  const rest: Record<string, unknown> = { ...state };
  const collections = new Map<string, readonly (readonly [string, unknown])[]>();
  const order: Record<string, readonly string[]> = {};
  for (const collection of WORLD_ROW_COLLECTIONS) {
    const keyed = itemsOf(state as unknown as Record<string, unknown>, collection);
    if (keyed === undefined) continue;
    collections.set(collection.table, keyed.items);
    if (!keyed.ascending) order[collection.table] = Object.freeze(keyed.items.map(([key]) => key));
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
      order: Object.freeze(order),
    }),
    collections,
  };
}

/** The header row checked: a state, known distinct rowed tables, and an order only for those. */
function decodeHeader(value: unknown): WorldHeader {
  const fail = (): never => {
    throw new RowStoreError("the world header row is malformed");
  };
  if (!isRecord(value) || !isRecord(value.state) || !Array.isArray(value.rowed)) return fail();
  const rowed = value.rowed as unknown[];
  if (
    rowed.some((table) => typeof table !== "string" || !ROWED_TABLES.has(table)) ||
    new Set(rowed).size !== rowed.length
  )
    return fail();
  const order = value.order;
  if (!isRecord(order)) return fail();
  for (const [table, keys] of Object.entries(order))
    if (
      !rowed.includes(table) ||
      !Array.isArray(keys) ||
      keys.some((key) => typeof key !== "string") ||
      new Set(keys).size !== keys.length
    )
      return fail();
  return value as unknown as WorldHeader;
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
  for (const table of tables.keys())
    if (!header.rowed.includes(table)) throw new RowStoreError(`rows of an unknown table ${table}`);
  for (const collection of WORLD_ROW_COLLECTIONS) {
    if (!header.rowed.includes(collection.table)) continue;
    const held = tables.get(collection.table) ?? new Map<string, unknown>();
    const order = header.order[collection.table];
    if (order !== undefined && (order.length !== held.size || order.some((key) => !held.has(key))))
      throw new RowStoreError(`the header's order for ${collection.table} does not match its rows`);
    const items = (order ?? [...held.keys()].sort(compare)).map((key) => held.get(key));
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
  /** The access so far, leaving the rows staged. */
  readonly report: () => RowAccessReport;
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
 * when the act is kept. The rows are its own: nothing else can open a transaction on them, so they
 * always hold the live state.
 */
export class LiveWorld implements LiveRows<WorldState> {
  readonly #rows: RowStore;
  #state: WorldState;

  private constructor(state: WorldState, rows: RowStore) {
    this.#state = state;
    this.#rows = rows;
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
    return this.#rows.fingerprint;
  }

  /** The row store's step counts since the world was built. */
  steps(): RowSteps {
    return this.#rows.steps();
  }

  /** Every row, sorted by table then key. Whole-state: for snapshots and full checks only. */
  rows(): Generator<Row> {
    return this.#rows.rows();
  }

  stage(next: WorldState): StagedRows {
    const transaction = this.#rows.begin();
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
      report: () => transaction.report(),
    });
  }

  /**
   * Moves the live world to `next`, a state an act on this world's lineage produced, such as a
   * look-ahead's result being adopted or a look-ahead being discarded back to where it began.
   * Writes only the rows that differ by reference; `next` is not validated again.
   */
  adopt(next: WorldState): RowAccessReport {
    return this.stage(next).commit();
  }
}
