# Schema upgrades

A deployed database keeps its data across engine releases: `pnpm db:migrate` applies the upgrades here
that it lacks, in order, as `clockgrove_migrator`. A fresh database is still created from the baseline in
`db/schema/`, so every schema change does both, in the same change:

1. Add `NNNN-slug.sql` here (for example `0003-scene-tags.sql`): the next four-digit number, contiguous
   from `0001`, and a lowercase slug of words joined by `-`. The number is the schema version it brings
   a database to.
2. Edit the baseline in `db/schema/` so a fresh database matches a database upgraded from the last
   release. `pnpm test:db` compares the two.

Rules:

- Upgrades are forward-only; there is no down step. A fix is another upgrade.
- Never edit an upgrade once it is released (listed in `db/released/release.json`); `pnpm check` refuses,
  also against the record as the base commit holds it.
- Each upgrade runs in its own transaction with an empty `search_path`, so qualify every name. One that
  cannot run in a transaction (`CREATE INDEX CONCURRENTLY`) starts with this exact first line:
  `-- clockgrove:upgrade no-transaction`.
- Before a release is cut, `pnpm db:release-schema` appends this version's baseline snapshot
  (`schema-NNNN.sql`) and upgrade digests to `db/released/`. It refuses a tree `pnpm check` refuses.
