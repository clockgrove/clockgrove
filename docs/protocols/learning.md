# Compiled skill policies

`compileSkillPolicy` compiles a governed, active `SKILL.md` version and the actor's granted
capabilities into an immutable `CompiledPolicyArtifact`. It verifies the source bytes against the
document's `sourceHash` and checks each capability named in the skill's Capabilities list against
the supplied grants. Governed skill documents carry their own adoption evidence. [Governed skills](context-assembly.md#skills)

## Decision table

An optional `## Compiled policy` section holds one fenced JSON document. The first heading wins
when repeated, as for the other skill sections. The section contains `schemaVersion: 1`, `inputs`,
`rules` and `fallback: "return-to-cognition"`. A compiler request requires that section. Each
declared input has a distinct name matching `[a-z][a-z0-9_-]{0,63}` and a nonempty set of bands the
policy covers. Names are short labels for the evaluator's bounded manifest.

| Input kind | Source | Bands |
| --- | --- | --- |
| `need` | `feature`, an actor utility basis-point feature or flag | `0`–`3` for quarters or `no`/`yes` for flags |
| `perceived` | `targetObjectId`, the object whose presence the actor perceives | `no`/`yes` |
| `belief-confidence` | `beliefRef`, a `learned:belief:<digest>@<revision>` from the actor's evidence | `0`–`3` for confidence quarters |

The evaluator derives quarter and flag labels with `utilityFeatureBand`. The ordered rules each
contain `when`, a nonempty conjunction of `{ field, band }` equalities, and `proposal`.
Proposals use one of `seek-food`, `seek-water`, `seek-shelter` with `targetObjectId`, or `stay`.
Each field appears at most once in a conjunction. The first matching rule wins. [Utility features](../../packages/kernel/src/systems/utility/features.ts)

The artifact's content address is the lower-case SHA-256 hex of its canonical bytes. The bytes
include the source document ID, path, version and content hash, as well as the table and capability
requirements. Issue #487 sets the artifact limit to 8 KiB to match a skill document, and the table
limit to 32 rules. The same limit bounds input declarations and comparisons per rule. The closed
grammar allows only flat comparisons and the four proposals, with no evaluation of source code.
[Snack-dish fixture](../../packages/kernel/test/fixtures/compiled-policy/skills/snack-dish/SKILL.md)

| Compiler refusal | Cause |
| --- | --- |
| `invalid_source` | Wrong document kind, state, hash or version, or missing or malformed table |
| `invalid_input` | Malformed declaration or band, duplicate field, or empty conjunction |
| `unbounded_construct` | Outside the closed table, rule or comparison shape, or over its item limit |
| `undeclared_input` | Comparison names an input the table never declared |
| `output_refused` | Wrong fallback or action shape |
| `capability_not_granted` | Skill names a capability outside the actor's grants |
| `artifact_too_large` | Source document or encoded artifact exceeds 8 KiB |

## Evaluation

`freezeCompiledPolicyInputs` copies the authorized situation into a version-1 manifest. Use integer
basis-point values for numeric features or confidence, and Boolean values for sight and flags. The
manifest is keyed by the table's input names. If a source is unfamiliar or unavailable, omit its
field. `evaluateCompiledPolicy` returns a `novel` abstention on a missing, unexpected or out-of-range
field, a band outside the table's validity envelope, or a situation with no matching rule.

A proposal records the rule index from zero. Each evaluation records the artifact hash, manifest
hash, evaluator version, outcome and `resultHash`. `resultHash` hashes the canonical tuple
`[artifactHash, inputManifestHash, evaluatorVersion]`. Evaluation reads only those immutable inputs
and uses no provider, clock, random source or execution port. A proposed action carries no authority
to commit. Scope bindings, grant revocation and ordinary command validation remain the caller's
responsibility. [Actor decision ladder](../adr/clockgrove-adr-actor-decision-ladder.md)
