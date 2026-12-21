# ADR: Deployed databases take forward-only schema upgrades from a small runner

**Status:** Accepted  
**Version:** 1.0  
**Date:** December 20, 2026  
**Accepted baseline:** implementation Waves 0–9 (`scripts/database/lib.mjs`, `scripts/database/upgrades.mjs`)  
**Scope:** How a deployed world's database changes schema in place (issue 1748)

---

## Decision

A deployed database upgrades in place. `db/schema/` stays the baseline that creates a fresh database; each schema change also adds a forward-only upgrade, `db/upgrades/NNNN-slug.sql`. The runner is ours, in `scripts/database`:

- `applyMigrations` runs the pending upgrades in order in one `psql` session as `clockgrove_migrator`, each in its own transaction, and records each in the ledger `clockgrove_schema.upgrades` with its sha256. It refuses an unknown schema, a newer one and one no release shipped.
- `db/released/` records the last released schema and the digests of every released upgrade. `pnpm check` refuses a released upgrade that was edited and a baseline change without an upgrade.
- `pnpm test:db` applies the pending upgrades to the released schema and compares its `pg_dump --schema-only`, and the clockgrove roles, with a fresh baseline database's.

The [database runbook](../runbooks/database.md#schema-changes-and-upgrades) says how to write an upgrade.

## Why not a maintained tool

The issue asked for an existing, maintained migration tool if one fits PostgreSQL 18, Neon and the deploy path. None does:

- **node-pg-migrate:** maintained, but it connects through node-postgres, not the deploy's `psql`/libpq `verify-full` path. It models up and down migrations, records names without digests, and has no released-edit or equivalence check. Marking the baseline as applied needs `--fake` per file. It would replace only the ~40-line apply loop and add a dependency tree.
- **graphile-migrate:** forward-only, with hash-chained committed migrations. Its `current.sql`/commit workflow and shadow database need a root connection that Neon's migrator API role lacks, and its hash chain refuses edits at commit, not at release.
- **postgres-migrations:** forward-only and hashed, but unmaintained since 2021.
- **dbmate, Flyway, Atlas, Sqitch:** a native binary, a JVM or a Perl toolchain, which AGENTS.md "Dependencies" refuses.

## Consequences

Every schema change is written twice: in the owning baseline file and as an upgrade. The equivalence check proves the two agree, so a fresh database and an upgraded one hold the same schema. Before a release whose schema changed, `pnpm db:release-schema` rewrites `db/released/`. Recreating a database remains only for `staging` and environments marked disposable (#1747). The runner is ours to maintain: the apply loop, the ledger and the checks above.
