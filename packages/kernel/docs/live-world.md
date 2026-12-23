# Live rows and the running fingerprint

A world's state is moving from one document into rows. Each thing gets its own row, so an act
reads, writes and hashes only the rows it touches (issue #1964). This page is the contract for the
row store, `RowStore` in `src/live-world/rows.ts`. Nothing in the kernel calls it yet. The executor
moves onto it in a later part of #1964.

## Rows

- A row is `[table, key, value]`. The table and key are non-empty strings, and the value is any
  canonical value except `undefined`. A store holds at most one row at each address.
- `RowStore.from(rows)` builds a store and hashes each row once. A repeated address is refused with
  `RowStoreError`.
- Values are kept as given. A caller must not change a value after writing it, because its digest
  would no longer match.
- `rows()` lists every row, sorted by table and then by key in UTF-16 order. It touches the whole
  state, so it is only for snapshots and full checks.

## Transactions

- `begin()` opens the store's one transaction. A second `begin()` while one is open is refused.
- `read(table, key)` returns the value, or `undefined` when the row is absent.
- `write(table, key, value)` puts the value at once, so later reads in the same transaction see
  it. Writing `undefined` deletes the row. The first write to each row keeps the row's earlier
  value for undoing.
- `commit()` keeps every write. `rollback()` puts back every row the transaction wrote. Both close
  the transaction and return the access report.
- The access report is `{ reads, writes }`. Each list holds `[table, key]` pairs sorted by table,
  then key. `writes` holds only the rows whose content differs from where the transaction began,
  so a row written back to its old value is left out. The report is a record for tests and
  measurements. Nothing decides on it.

## Fingerprint

- A row's digest is the SHA-256 of the canonical bytes of `[table, key, value]`, read as an
  unsigned 256-bit integer (`rowDigest`).
- A store's fingerprint is the sum of its rows' digests modulo 2^256, written as 64 lowercase hex
  characters. The sum ignores order, so stores with the same rows have the same fingerprint, however
  they were reached. A changed value changes its row's digest, and so the sum, unless SHA-256
  collides.
- The store keeps the sum as it runs. A write hashes only the new value and subtracts the old
  row's cached digest, so the rest of the store is never read or hashed again.
- `fingerprintOfRows(rows)` computes the fingerprint from scratch. A full check compares it with the
  running one.

## Counted steps

`steps()` returns the reads, writes and rows hashed since the store was built. Each is counted
where it happens, so the count cannot drift from the code. Measurements compare the steps of the
same act in stores of different sizes.
