-- The schema version ledger (db/upgrades/README.md): one row for the baseline a database was created
-- from and one per upgrade applied since. Only the migration reads or writes it, so nothing is granted.
-- `target` is the schema version of the build that wrote the row, so a deploy tells a release's
-- interrupted upgrade from an unreleased build's finished one. `finished_at` is NULL while an upgrade
-- that runs outside a transaction is in progress, or after it failed partway.

CREATE SCHEMA clockgrove_schema;

CREATE TABLE clockgrove_schema.upgrades (
  version integer PRIMARY KEY CHECK (version >= 0),
  upgrade text NOT NULL UNIQUE,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  target integer NOT NULL CHECK (target >= version),
  applied_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  finished_at timestamptz DEFAULT statement_timestamp()
);
