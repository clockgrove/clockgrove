// Copies all of one Durable Object's SQLite storage to a new object (issue 2072), for an owner whose
// storage is a record of its own and not only a cache of PostgreSQL's. It knows no table by name. The
// caller stops every write first, gives the seat only once the copy is whole, and drops its tables after.

type Value = string | number | null | ArrayBuffer;

/** One message of a copy: the schema first, then each table's rows in order, then the end. */
export type StorageCopyPart =
  | { readonly kind: "schema"; readonly statements: readonly string[] }
  | {
      readonly kind: "rows";
      readonly table: string;
      readonly columns: readonly string[];
      readonly rows: readonly (readonly Value[])[];
    }
  | { readonly kind: "end"; readonly statements: readonly string[] };

/** The part of a Durable Object's SQLite storage a copy needs. */
export interface CopiedStorage {
  readonly sql: {
    exec(
      query: string,
      ...bindings: unknown[]
    ): {
      readonly columnNames: string[];
      raw(): Iterable<readonly unknown[]>;
      toArray(): Record<string, unknown>[];
    };
  };
  transactionSync<T>(run: () => T): T;
}

/** Decision: far under the 32 MiB one RPC may carry, with room for one 2 MB row beside it. */
const PART_BYTES = 4 * 1024 * 1024;

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const bytesOf = (value: unknown) =>
  typeof value === "string"
    ? value.length * 2
    : value instanceof ArrayBuffer
      ? value.byteLength
      : 8;

/** The object's own tables, indexes and triggers: neither SQLite's nor the platform's. */
function objects({ sql }: CopiedStorage, type: "table" | "index" | "trigger") {
  return sql
    .exec(
      `SELECT name, sql FROM sqlite_master WHERE type = ? AND sql IS NOT NULL
          AND substr(name, 1, 4) <> '_cf_' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY rowid`,
      type,
    )
    .toArray()
    .map((row) => ({ name: String(row.name), sql: String(row.sql) }));
}

/**
 * Every part of the storage, in the order to send them. Nothing may write it meanwhile. A
 * table's rows keep their order, which some reads go by; indexes and triggers come last, so that no
 * trigger fires for a copied row. An ID that was used and deleted is never given out again.
 */
export function* storageCopy(
  storage: CopiedStorage,
  partBytes = PART_BYTES,
): Generator<StorageCopyPart> {
  const tables = objects(storage, "table");
  yield { kind: "schema", statements: tables.map(({ sql }) => sql) };
  const counters = tables.some(({ sql }) => /\bAUTOINCREMENT\b/iu.test(sql));
  for (const table of [
    ...tables.map(({ name }) => name),
    ...(counters ? ["sqlite_sequence"] : []),
  ]) {
    const cursor = storage.sql.exec(`SELECT * FROM ${quoted(table)} NOT INDEXED`);
    const columns = cursor.columnNames;
    let rows: (readonly Value[])[] = [];
    let bytes = 0;
    for (const row of cursor.raw()) {
      rows.push(row as readonly Value[]);
      bytes += row.reduce<number>((sum, value) => sum + bytesOf(value), 0);
      if (bytes < partBytes) continue;
      yield { kind: "rows", table, columns, rows };
      rows = [];
      bytes = 0;
    }
    if (rows.length > 0) yield { kind: "rows", table, columns, rows };
  }
  yield {
    kind: "end",
    statements: [...objects(storage, "index"), ...objects(storage, "trigger")].map(
      ({ sql }) => sql,
    ),
  };
}

/** Whether the object holds any table, its own or a copy. */
export const holdsTables = (storage: CopiedStorage) => objects(storage, "table").length > 0;

/** Takes one part into a new object's storage, each table after those it refers to. */
export function takeStorageCopy(storage: CopiedStorage, part: StorageCopyPart): void {
  storage.transactionSync(() => {
    if (part.kind !== "rows") {
      for (const statement of part.statements) storage.sql.exec(statement);
      return;
    }
    // Copying the other tables has already made SQLite's own row of each counter.
    if (part.table === "sqlite_sequence") storage.sql.exec("DELETE FROM sqlite_sequence");
    const insert = `INSERT INTO ${quoted(part.table)} (${part.columns.map(quoted).join(", ")})
                    VALUES (${part.columns.map(() => "?").join(", ")})`;
    for (const row of part.rows) storage.sql.exec(insert, ...row);
  });
}

/** Drops every table of an object that has given its seat away, or was never given it. */
export function dropTables(storage: CopiedStorage): void {
  storage.transactionSync(() => {
    for (const { name } of objects(storage, "trigger"))
      storage.sql.exec(`DROP TRIGGER ${quoted(name)}`);
    // The tables that refer to others were made after them.
    for (const { name } of objects(storage, "table").reverse())
      storage.sql.exec(`DROP TABLE ${quoted(name)}`);
  });
}
