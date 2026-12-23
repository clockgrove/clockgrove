# Live rows and the running fingerprint

A world's state is moving from one document into rows. Each thing gets its own row, so an act
reads, writes and hashes only the rows it touches (issue #1964). This page is the contract for the
row store, `RowStore` in `src/live-world/rows.ts`, and for the world's rows, `LiveWorld` in
`src/live-world/world-rows.ts`. The executor writes an act's changed rows through it (see
[acts on a live state](executor.md#acts-on-a-live-state)).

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

## A world's rows

`worldRows(state)` lists a `WorldState` as rows, and `worldStateFromRows(rows)` gives back the
identical state, validated. Both touch the whole state, so they are for building, snapshots and
restarts only.

- Each item of a per-thing collection is its own row, keyed by its id:

  | Table | Collection | Key |
  | --- | --- | --- |
  | `thing` | `entities` | `objectId` |
  | `wellbeing` | `wellbeing.entries` | `objectId` |
  | `plant` | `ecology.plants` | `objectId` |
  | `perishable` | `ecology.perishables` | `objectId` |
  | `water` | `ecology.waterHolders` | `objectId` |
  | `lifecycle` | `lifecycle.entries` | `objectId` |
  | `lineage` | `lifecycle.lineage` | `objectId` |
  | `asset-binding` | `assetBindings` | `bindingId` |
  | `surface-carried` | `surfaces.carried` | `JSON.stringify([objectId, channel])` |

- One header row, `world`/`header`, holds the rest of the state and the tables its collections went
  to. A collection in an order a policy set, not ascending key order, keeps its keys in that order
  in the header's `order`, and its items still get a row each. A collection whose items lack a
  unique key stays whole in the header.
- `worldStateFromRows` refuses a header naming a table no collection uses, a repeated table, an
  `order` that does not list exactly its table's rows, and rows of a table the header does not name.
- `writeWorldRows(transaction, before, after)` writes the header and each item that is not the very
  value it was before. It reads each row before writing it, and refuses a store that does not hold
  `before`. Finding the changed items still walks each collection; acts that write their own rows
  come in a later part of #1964.

## A live world

`LiveWorld.from(state)` validates a state once and builds its rows. The owner keeps it between acts
and hands it to `executeWorldKernel(input, { mode, live })`. `live.state` is the current state, and
`live.fingerprint` is its rows' running fingerprint. `LiveWorld.fromRows(rows)` rebuilds one from
rows, such as a snapshot's. `stage(next)` is the executor's step: it writes the rows of `next` in an
open transaction, which the executor commits, moving `live.state` on, or rolls back. The store is
private, so its rows always hold `live.state`; `live.steps()` and `live.rows()` read it.
`live.adopt(next)` moves it to another state of its lineage by the rows that differ.

- The input's `partition.state` must be the live state itself, otherwise the act is refused with
  `invalid-input` at `partition.state`. The partition is not decoded again, and the mutation
  snapshot leaves it out, because the live state is frozen.
- After the reducers, the executor writes the changed rows, then runs the invariants and the delta
  check, and builds the whole result. A refusal there, or in `executeWorldKernel`'s own result,
  rolls every row back and the live state stays as it was. A kept act commits and moves
  `live.state` on to `result.state`.
- The result's `access` is the transaction's report. A refusal after rows were written carries
  it too, as `outcome.access`. It is recorded and decides nothing.
- A live world that cannot take the rows (a transaction already open, or rows that do not hold its
  state) is refused with `invalid-input` at `options.live`.

The simulator's scenario runner keeps one live world per run, and its rule look-ahead runs on it
too. The advance then adopts or discards the look-ahead's states with `adopt`. It builds a new
live world only when its state came from elsewhere, such as a restart.
