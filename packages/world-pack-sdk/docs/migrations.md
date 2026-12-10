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

## Explicit reusable export

`exportReviewedWorldPackFragment(changeset, validationInput, metadata)` validates a local
changeset against its declared world base and requires a review reference, reviewer, and
reviewed hash matching the normalized changeset. It returns a frozen reusable fragment with
pinned dependencies, license, source-pack provenance, changeset schema and migration metadata.
It neither edits the source pack nor publishes anything. The returned artifact is explicitly
unpublished; publication requires separate review and signing. Review references are caller
attestations, not signatures verified by this pure SDK function.
