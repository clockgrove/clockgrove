# Migrations

A schema-2 manifest lists `migrations` entries `{ id, version, path, sha256 }`. Each resource is
`{ id, version, fromPackVersion, toPackVersion, steps: [{ key, type, version, payload }] }`. Versions
are explicit `A.B.C`.

| Refusal | Cause |
| --- | --- |
| `INVALID_MIGRATION` | no steps; a non-record payload; `fromPackVersion` not below `toPackVersion`; `toPackVersion` above `manifest.version` |
| `LIMIT_EXCEEDED` | more than `limits.migrationSteps` (256) steps |
| `DUPLICATE_IDENTITY` | a repeated step key |
| `UNKNOWN_COMMAND` | a step command not in `commandCatalog` |
| `UNKNOWN_FIELD` | an extra field |
| `RESOURCE_IDENTITY_MISMATCH` | a document `id` or `version` that differs from its entry |
| `AMBIGUOUS_MIGRATION` | two migrations with one `fromPackVersion` |
| `MIGRATION_GAP` | a `toPackVersion` that is neither `manifest.version` nor another migration's `fromPackVersion` |
| `UNSUPPORTED_CAPABILITY` | a nonempty list in a schema-1 manifest |

So each declared `fromPackVersion` reaches `manifest.version` through exactly one chain.

## Planning

`planWorldPackMigration(pack, fromPackVersion, completedSteps)` is pure and total. Given a
`ValidatedWorldPack`, it returns `{ ok: true, value }` with frozen, ordered steps `{ stepId,
fromPackVersion, toPackVersion, type, version, payload }` (`stepId` is
`<migrationId>@<version>/<stepKey>`), or `{ ok: false, error }`. From `manifest.version` the plan is
empty; an undeclared version is `UNSUPPORTED_MIGRATION` at `fromPackVersion`. `completedSteps`
drops that many steps from the front of the whole chain, so a run resumes after any step. It must
be an integer from 0 to the step count, else `INVALID_MIGRATION_CURSOR` at `completedSteps`.

## Export

`exportReviewedWorldPackFragment` exports reviewed changesets with dependency, license, provenance, schema and migration metadata. Review attestations bind the normalized hash. Source packs remain unchanged; publication requires separate review and signing.

## Pinned upgrade intent

`compilePinnedWorldPackUpgrade` verifies the candidate pin, plans from the installed version,
and compiles v1 authoring steps through domain validation. It retains both artifact references
and migration identities. Other commands are refused; preview and promotion remain application work.
