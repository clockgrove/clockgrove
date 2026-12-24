import { FINGERPRINT_MODULUS, fingerprintHex, rowDigest } from "./fingerprint.js";

/** One row's address: its table and its key within that table. */
export type RowAddress = readonly [table: string, key: string];

/** What one transaction read and which rows it left changed, each sorted by table, then key. */
export interface RowAccessReport {
  readonly reads: readonly RowAddress[];
  readonly writes: readonly RowAddress[];
}

/** Work counted where it happens: each row read, written, hashed and restored by a rollback. */
export interface RowSteps {
  readonly reads: number;
  readonly writes: number;
  readonly hashed: number;
  readonly restored: number;
}

/** Told of each row placed: its value before and after, `undefined` for an absent row. */
export type RowObserver = (table: string, key: string, before: unknown, after: unknown) => void;

interface Row {
  readonly value: unknown;
  readonly digest: bigint;
}

interface Undo {
  readonly table: string;
  readonly key: string;
  readonly before: Row | undefined;
}

export class RowStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RowStoreError";
  }
}

/**
 * Staging rows that failed part way and was rolled back: `failure` is what it failed with and
 * `access` the rollback's report, so the act's refusal still says what it read and wrote.
 */
export class StagingFailed extends Error {
  readonly failure: unknown;
  readonly access: RowAccessReport;

  constructor(failure: unknown, access: RowAccessReport) {
    super(failure instanceof Error ? failure.message : "staging the rows failed");
    this.name = "StagingFailed";
    this.failure = failure;
    this.access = access;
  }
}

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function name(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new RowStoreError(`${what} must be a non-empty string`);
  return value;
}

/** Addresses kept table by table, so a table and a key are never joined into one string. */
class AddressMap<T> {
  readonly #tables = new Map<string, Map<string, T>>();

  get(table: string, key: string): T | undefined {
    return this.#tables.get(table)?.get(key);
  }

  set(table: string, key: string, value: T): void {
    let keys = this.#tables.get(table);
    if (keys === undefined) {
      keys = new Map();
      this.#tables.set(table, keys);
    }
    keys.set(key, value);
  }

  *addresses(): Generator<RowAddress> {
    for (const [table, keys] of this.#tables) for (const key of keys.keys()) yield [table, key];
  }
}

function sortAddresses(addresses: Iterable<RowAddress>): readonly RowAddress[] {
  return Object.freeze(
    [...addresses]
      .sort((left, right) => compare(left[0], right[0]) || compare(left[1], right[1]))
      .map((address) => Object.freeze([address[0], address[1]] as const)),
  );
}

/**
 * The live rows of one world: named tables of values keyed by id, with a running fingerprint. All
 * reads and writes go through a transaction, which records them, keeps an undo log, and hashes
 * only the rows it writes. Building a store and listing its rows are whole-state operations.
 */
export class RowStore {
  readonly #tables = new Map<string, Map<string, Row>>();
  #sum = 0n;
  #open: RowTransaction | undefined;
  #observer: RowObserver | undefined;
  #reads = 0;
  #writes = 0;
  #hashed = 0;
  #restored = 0;
  /** Set when the observer threw while a rollback put rows back: its index may be stale. */
  #broken = false;

  /**
   * A store holding `rows`; hashes each one. A repeated address is refused. `observer` is told of
   * every row placed, by building, a write or a rollback, so an index kept beside it stays exact.
   */
  static from(
    rows: Iterable<readonly [table: string, key: string, value: unknown]>,
    observer?: RowObserver,
  ): RowStore {
    const store = new RowStore();
    store.#observer = observer;
    for (const [table, key, value] of rows) {
      const rowsOf = store.#table(name(table, "table"));
      if (rowsOf.has(name(key, "key"))) throw new RowStoreError("repeated row address");
      if (value === undefined) throw new RowStoreError("a row value must not be undefined");
      const row = store.#row(table, key, value);
      rowsOf.set(key, row);
      store.#sum = (store.#sum + row.digest) % FINGERPRINT_MODULUS;
      observer?.(table, key, undefined, value);
    }
    return store;
  }

  /** The running fingerprint of every row in the store. */
  get fingerprint(): string {
    return fingerprintHex(this.#sum);
  }

  /**
   * The fingerprint the store would have if the row at `table`/`key` held `change(value)`: hashes
   * that one row (a counted step) and changes nothing. The row must exist.
   */
  fingerprintWith(table: string, key: string, change: (value: unknown) => unknown): string {
    const row = this.#tables.get(table)?.get(key);
    if (row === undefined) throw new RowStoreError(`no row ${table}/${key}`);
    const next = change(row.value);
    if (next === row.value) return this.fingerprint;
    const replaced = this.#row(table, key, next).digest;
    return fingerprintHex(this.#sum - row.digest + replaced + FINGERPRINT_MODULUS);
  }

  /** Number of rows in every table. */
  get size(): number {
    let size = 0;
    for (const rows of this.#tables.values()) size += rows.size;
    return size;
  }

  /** Steps counted since the store was built. */
  steps(): RowSteps {
    return Object.freeze({
      reads: this.#reads,
      writes: this.#writes,
      hashed: this.#hashed,
      restored: this.#restored,
    });
  }

  /** Every row, sorted by table then key. Whole-state: for snapshots and full checks only. */
  *rows(): Generator<readonly [table: string, key: string, value: unknown]> {
    for (const table of [...this.#tables.keys()].sort(compare)) {
      const rows = this.#tables.get(table)!;
      for (const key of [...rows.keys()].sort(compare))
        yield Object.freeze([table, key, rows.get(key)!.value] as const);
    }
  }

  /**
   * Opens the one transaction; a second while one is open is refused. So is any after a rollback
   * whose observer threw: the rows and fingerprint are exact, but the observer's index may not be,
   * so the owner rebuilds from `rows()`.
   */
  begin(): RowTransaction {
    if (this.#broken)
      throw new RowStoreError("the observer failed during a rollback; rebuild from the rows");
    if (this.#open !== undefined) throw new RowStoreError("a transaction is already open");
    const transaction = new RowTransaction({
      read: (table, key) => {
        this.#reads += 1;
        return this.#tables.get(table)?.get(key)?.value;
      },
      write: (table, key, value) => {
        this.#writes += 1;
        const rows = this.#table(table);
        const before = rows.get(key);
        const after = value === undefined ? undefined : this.#row(table, key, value);
        this.#place(table, key, before, after);
      },
      restore: (table, key, before) => {
        this.#restored += 1;
        try {
          this.#place(table, key, this.#tables.get(table)?.get(key), before);
        } catch (error) {
          this.#broken = true;
          throw error;
        }
      },
      row: (table, key) => this.#tables.get(table)?.get(key),
      digest: (table, key) => this.#tables.get(table)?.get(key)?.digest,
      close: () => {
        this.#open = undefined;
      },
    });
    this.#open = transaction;
    return transaction;
  }

  #table(table: string): Map<string, Row> {
    let rows = this.#tables.get(table);
    if (rows === undefined) {
      rows = new Map();
      this.#tables.set(table, rows);
    }
    return rows;
  }

  #row(table: string, key: string, value: unknown): Row {
    this.#hashed += 1;
    return Object.freeze({ value, digest: rowDigest(table, key, value) });
  }

  #place(table: string, key: string, before: Row | undefined, after: Row | undefined): void {
    const rows = this.#table(table);
    if (after === undefined) rows.delete(key);
    else rows.set(key, after);
    if (rows.size === 0) this.#tables.delete(table);
    this.#sum =
      (this.#sum - (before?.digest ?? 0n) + (after?.digest ?? 0n) + FINGERPRINT_MODULUS) %
      FINGERPRINT_MODULUS;
    this.#observer?.(table, key, before?.value, after?.value);
  }
}

interface StoreAccess {
  readonly read: (table: string, key: string) => unknown;
  readonly write: (table: string, key: string, value: unknown) => void;
  readonly restore: (table: string, key: string, before: Row | undefined) => void;
  readonly row: (table: string, key: string) => Row | undefined;
  readonly digest: (table: string, key: string) => bigint | undefined;
  readonly close: () => void;
}

/**
 * One act's view of the store. Writes apply at once, so later reads see them; the first write of
 * each row keeps its earlier value for rollback. `commit` and `rollback` close it and report the
 * rows read and the rows left changed.
 */
export class RowTransaction {
  readonly #store: StoreAccess;
  readonly #reads = new AddressMap<true>();
  readonly #written = new AddressMap<true>();
  readonly #undo: Undo[] = [];
  #closed = false;

  constructor(store: StoreAccess) {
    this.#store = store;
  }

  /** The row's value, or `undefined` when there is none. */
  read(table: string, key: string): unknown {
    this.#live();
    this.#reads.set(name(table, "table"), name(key, "key"), true);
    return this.#store.read(table, key);
  }

  /** Puts `value` at the row; `undefined` deletes it. */
  write(table: string, key: string, value: unknown): void {
    this.#live();
    name(table, "table");
    name(key, "key");
    // The undo entry is kept before the row is placed, so a write that fails part way (a value
    // that cannot be hashed, an observer that throws) is still put back by a rollback.
    if (this.#written.get(table, key) === undefined) {
      this.#written.set(table, key, true);
      this.#undo.push({ table, key, before: this.#store.row(table, key) });
    }
    this.#store.write(table, key, value);
  }

  /** The access so far: the rows read and the rows changed; the transaction stays open. */
  report(): RowAccessReport {
    return this.#report();
  }

  /** Keeps every write and reports the access. */
  commit(): RowAccessReport {
    const report = this.#report();
    this.#close();
    return report;
  }

  /**
   * Restores every written row, newest first, and reports the access. A rollback always finishes:
   * every row and the fingerprint are put back and the transaction closed before the first error
   * the observer threw is thrown.
   */
  rollback(): RowAccessReport {
    const report = this.#report();
    let failure: { readonly error: unknown } | undefined;
    for (const undo of [...this.#undo].reverse())
      try {
        this.#store.restore(undo.table, undo.key, undo.before);
      } catch (error) {
        failure ??= { error };
      }
    this.#close();
    if (failure !== undefined) throw failure.error;
    return report;
  }

  #report(): RowAccessReport {
    this.#live();
    const changed = this.#undo
      .filter((undo) => undo.before?.digest !== this.#store.digest(undo.table, undo.key))
      .map((undo) => [undo.table, undo.key] as const);
    return Object.freeze({
      reads: sortAddresses(this.#reads.addresses()),
      writes: sortAddresses(changed),
    });
  }

  #live(): void {
    if (this.#closed) throw new RowStoreError("the transaction is closed");
  }

  #close(): void {
    this.#closed = true;
    this.#store.close();
  }
}
