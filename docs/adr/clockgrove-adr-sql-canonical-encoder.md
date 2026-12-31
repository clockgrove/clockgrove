# ADR: Canonical Encoder in the SQL That Splits Stored Worlds

**Status:** Accepted  
**Version:** 1.2  
**Date:** December 30, 2026  
**Applies to:** the database release that creates `partition_state_rows` (in `db/migrations/`), for worlds stored by implementation Wave 9 and earlier, the one that gives stored worlds their visitors (`*-hold-visitors-in-the-world.sql`), and the one that gives materials and households rows (`*-give-materials-rows.sql`)
**Scope:** the one-time split of stored worlds into rows (issue 1964), the one-time writing of visitor rows (issue 2170), and the one-time move of materials and households out of the header (issue 2845)

---

## Context

`partition_states.document_hash` is the SHA-256 of the document's canonical bytes, `clockgrove-canonical-v1`, which `canonicalSerialize` (`packages/kernel/src/canonical.ts`) writes. That release takes the per-thing rows out of each stored document, so it must record a new hash. The runtime refuses a document whose hash does not match, so the bytes must be the same to the last one.

## Decision

The migration carries its own encoder, `pg_temp.node_text`, and drops it before it ends. No deployed function uses it, and the application stays the only writer of canonical bytes.

It is small because a stored document is already a canonical node: tagged arrays whose members are in canonical order, with every number held as a string. The encoder writes jsonb's own text of each string and boolean, and joins arrays without the spaces jsonb adds. jsonb and `JSON.stringify` escape the same characters the same way, and jsonb cannot hold the two they could differ on (U+0000 and lone surrogates).

Two checks hold it to the application's encoder:

- **On every stored document, before it is split,** the migration recomputes the recorded hash. A mismatch, from a changed document or an encoder that differs, stops the upgrade. It runs in one transaction, so the database stays at the release before, as it was.
- **In `apps/runtime/test/state-rows-upgrade.postgres.test.ts`,** migrated documents, rows and hashes equal those the application writes.

## What we looked at

- **`canonicalSerialize` itself, run by the deploy:** a deploy applies numbered, checksummed SQL files in one transaction. A TypeScript step would need a second upgrade mechanism, with its own ordering, checksum and tracking, for one release.
- **Rewriting each state when the application next reads it:** both stored forms would stay readable for as long as any world is idle, and SQL that finds a thing by its row would miss the worlds not yet split.
- **PostgreSQL's own `jsonb::text`:** it puts a space after each comma, and PostgreSQL has no compact form. Removing spaces from the text would also change strings.
- **RFC 8785 (JSON Canonicalization Scheme) libraries:** they write other bytes than `clockgrove-canonical-v1`, so no recorded hash would match, and none runs inside PostgreSQL.
- **PL/v8 with the application's encoder bundled in:** a native extension to install on every database, for one migration.

None fits, so the exception in `AGENTS.md` for byte-for-byte deterministic output applies. A later release that must re-encode documents should weigh this again rather than copy the function.

## Second use, weighed again (issue 2170)

Visitors became rows of the state, so each stored world with visitors needs its document and state hashes recorded again. The two outside options are no better than before. Two inside ones were looked at:

- **Folding the visitors in when the application next loads a world:** SQL that reads visitor rows (who hears a whisper, what a guest found) would miss every world not loaded since, and the old per-visitor replay would have to stay to serve them.
- **Leaving old worlds without their visitors:** guests would lose their place, what they hold and what they found.

So that release carries the encoder again, with the same two checks. It first recomputes both recorded hashes, in whichever form the state carries (`worldStateHashMatches`), and `apps/runtime/test/visitors-upgrade.postgres.test.ts` compares its rows and hashes with those the application's own commands wrote.

## Third use, weighed again (issue 2845)

More than 32 materials, or more than two households, are now rows instead of part of the header. Each stored state that holds them in its header needs its rows, and its document and state hashes recorded again. So does each older version of it that an undo or a copy can go back to (`undo_images`, `fork_row_changes`), or the version that comes back would be one the application refuses.

- **Converting a state when the application next loads it** was looked at again, and is refused for the reasons above. It would also have to stay for as long as any undo image or copy point.

So that release carries the encoder once more, with the same two checks: it recomputes each document hash before it moves anything, and `apps/runtime/test/material-rows-upgrade.postgres.test.ts` compares the stored state, each undo and each copy point with what the application writes. A state hash is recorded again only where it is the fingerprint of the rows that version had. A state last written before issue 1964 keeps its older hash, in its images and history too.

Branch manifests and snapshots are not rewritten. A manifest is one link of a hash chain that a trigger keeps unchanged, and a snapshot is an encrypted artifact. Only their check of a recorded fingerprint accepts the earlier layout (`worldStateHashMatches`).
