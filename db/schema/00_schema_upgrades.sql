-- The schema version ledger (db/upgrades/README.md): one row for the baseline a database was created
-- from and one per upgrade applied since. Only the migration reads or writes it, so nothing is granted.

CREATE SCHEMA clockgrove_schema AUTHORIZATION clockgrove_migrator;

CREATE TABLE clockgrove_schema.upgrades (
  version integer PRIMARY KEY CHECK (version >= 0),
  upgrade text NOT NULL UNIQUE,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
