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

## Adoption storage

A world's adopting writer is `system:world:<world>`, with `private_cognition`. A read ceiling
alone never authorizes adoption. PostgreSQL retains the following records for the world's lifetime:

- `compiled_policy_artifacts`: exact compiler canonical bytes (`artifact_bytes`), addressed by
  `artifact_hash` within tenant/world. PostgreSQL verifies SHA-256 and the compiler's 8 KiB limit.
  A repeated artifact insert uses the same key; no role may update, delete or truncate an artifact.
- `actor_policy_bindings`: an immutable adoption, naming `binding_id`, actor/world/timeline,
  artifact hash, `source_document_id`, `source_version` and `source_hash`, `belief_citations`,
  `confidence`, `validity_envelope`, `adopted_at` and `expires_at`. Times are [simulation](../world-and-play.md#time)
  milliseconds. Confidence uses integer basis points, as beliefs do.

The binding insert locks the source document, verifies its active current skill version and its
actor/world/timeline, and records that version check through the retained source fields. It checks
the exact artifact's tagged canonical `source` record against those fields. PostgreSQL's native
JSON parser queries the existing canonical format; it does not introduce another serializer.
`validity_envelope` is the exact tagged canonical `inputs` node, including its `array` tag.
Ambiguous root keys are refused. The internal library entry point `PostgreSqlPolicyBindings.adopt` locks the current source and
deterministically compiles it before inserting both records in one transaction. Its trusted runtime
caller supplies the resolved live actor capability grants and authoritative simulation adoption time;
these are never HTTP inputs. The adapter loads the lifetime from the installed pack policy and
collects belief dependencies from both compiled inputs and the source Evidence section. Replaying
the same binding ID, scoped source/version and adoption time returns the retained adoption even
after source supersession; a different intent refuses with `binding_reused`.

Each belief citation has `eventId`, `beliefId`, `revision` and `confidence`. It must match an
active historical `BeliefRevised` revision of the same actor/world/timeline, not another actor's
belief or just a mutable belief head. Duplicate belief IDs are refused. The array includes source
skill Evidence dependencies as well as belief inputs, and is capped at 8192 entries: the source skill
has at most 8192 bytes, so this conservative bound cannot exclude a distinct reference it contains.

A per-source `adoption_ordinal` advances under the same document lock. Old bindings remain:
supersession and staleness are derived rather than stored. An adoption with an older source version
is refused. Only the latest binding for an actor's skill can be active; expiry and governed retirement
are interpreted by the binding service. Policy evaluation and wakes are separate from adoption.

The database storage fixtures use an illustrative one-simulated-day expiry (86,400,000 ms after
adoption) to keep an expiry boundary concrete. This is not a runtime lifetime default: adoption
uses the pack's declared `bindingLifetime`, whose fixture value and rationale belong to the
learning policy contract.

## Binding inspection and retirement

An operator sends `POST /v1/runtime/policy-bindings` with `schemaVersion: 1`, the flat
`tenantId`, `worldId`, `timelineId`, `spaceId` scope and `actorId`. It requires
`runtime:world-inspect` and `private_cognition`, and returns `bindings` with the retained
citations, confidence, validity envelope and derived state. Simulation times on this JSON
surface are decimal strings. The read obtains current simulation time from the space's
persisted partition state, never the wall clock or a caller-supplied time.

`POST /v1/runtime/policy-binding-retire` takes the same scope and actor plus `bindingId`.
It requires `runtime:actor-govern` and `private_cognition`. PostgreSQL verifies the authenticated
principal's live membership of the actor's space, resolves the binding in that actor/world/timeline,
and appends one immutable `actor_policy_retirements` row with the principal and simulation time.
A repeated retirement returns the first record. Current graph location binds physical actors
to their space; conversation-only actors follow the existing actor mute's session-space rule.
An unknown or foreign binding is indistinguishable. Reads and future evaluators prioritize
retirement, so a retired binding never becomes eligible again. Evaluations and wakes remain
outside adoption (#502).

Reads use the inspector's admission budget and audit subject `actor-policy-bindings`.
Retirement records its own durable operator evidence independently of that read budget, as actor
mute does; refusals are audited with subject `actor-policy-retire`. A read grant or cognition ceiling never authorizes a write.

The reference pack declares `bindingLifetime` as 86,400,000 simulation milliseconds: one day,
so routine learned policy must be reconsidered daily. The engine default uses the same lifetime.
Adoption adds this pack lifetime to its simulation timestamp and stores that exact expiry.

## Binding-aware evaluation

`evaluateBoundPolicy` takes the compiled artifact, the authorized caller’s derived binding
state and a frozen input manifest. It returns `evaluated` for a proposal, `invalidated` for a
stale binding, and `abstained` with `novel`, `expired` or `retired`. Binding state takes precedence
over the envelope. A mismatched artifact is refused before evaluating.

The returned record retains the binding ID, adoption ordinal, artifact hash, derived state and
input manifest. Its `resultHash` hashes the canonical tuple `[artifactHash, inputManifestHash,
evaluatorVersion, binding, outcome]`. Reproduction requires those retained inputs and the exact
artifact; no clock, provider or model is consulted. This pure function neither selects bindings
nor persists evaluations or commits proposals. Runtime wake integration follows separately.

### Validated policy proposal command

`actor.policy-propose` is reserved for actor policy execution; the raw world-command HTTP decoder refuses it. Its version-1 payload contains `evaluationId` and the compiled `proposal`. Its command ID is `policy-command:` followed by the evaluation ID's hash, so another command ID cannot consume the same evaluation.

The ordinary journal transaction requires an evaluated run step for the same tenant, actor, world, timeline, partition and session principal, and compares the proposal's canonical SHA-256 with the private step's retained proposal hash. The recorder checks the principal’s run, actor session and full artifact scope before storing private evidence, then rechecks them under the run lock. Both the sealed bytes and the proposal hash derive from the same evaluation. An activation retry returns the first result. A new evaluation cannot reuse its artifact ID for different bytes. Run inspection keeps the hash private. Without matching evidence the kernel refuses the proposal.

A permitted proposal reuses utility action validation and movement planning at the current simulation time. It journals the existing routine and movement events, with `selectionTier: "policy"` on its routine decision trace. Its private `clockgrove.decision-cognition-reads` record retains `evaluationId` beside the existing version-1 read fields; the session principal writes this record with this transaction's allowing authority decision. Retry reads the ordinary command receipt. Replay folds the retained events and never calls a model.

### Live policy wakes

Activation configurations opt in with `compiledRoutine: policy`; `noop` and `escalate` retain their behavior. The wake evaluates the latest adoption for the first source in the binding reader's deterministic source order. Without a binding it continues to cognition. Stale bindings invalidate before inputs are materialized; expired bindings abstain. Unsupported input targets conservatively return to cognition.

The runtime reads the retained evaluation on retry, seals input evidence through the existing private artifact store, and submits `actor.policy-propose` through the ordinary command owner. If the configuration no longer opts in, a retry answers from an existing command receipt. A sealed evaluation without a command receipt returns to the configured activation path. A covered wake reserves no model attempt. Context assembly defers the initial attempt for policy wakes; fallback creates it through the existing run writer. The trusted policy-answer writer checks the activation-derived evaluation ID, actor, session and principal. Models cannot select that writer. Shadow sampling remains a subsequent delivery.

### Policy wake shadow sampling

The pack `clockgrove.belief-policy` resource may declare `policyShadowSampleBp`, an integer from 0 to 10000; omission disables sampling. The native policy-shadow pack fixture declares 10000. Sampling hashes the stable evaluation ID, so retries keep their cohort. Each sampled evaluated wake reserves one `policy_shadow` run step before asking a fresh decision route. It supplies valid candidate action keys and their actor features, withholding the policy proposal, utility scores and ranking. Exact `kind:targetObjectId` equality determines agreement. The fresh choice has no submission port, so agreeing, disagreeing and failed shadows all leave the policy command authoritative.

The actor lease fence encloses the shadow and policy submission. A model call uses existing spend admission and the decision alias input, timeout and cost ceilings; production shares the wake-triage default model and per-call ceiling. Missing model credentials record a failed shadow without a call. The private comparison artifact cites the evaluation, and the existing run retention applies. Recovery does not repeat a claimed provider attempt. If the original evaluation revision is no longer available, comparison fails rather than evaluating newer world state. Failure to run or record a shadow never fails the wake.

### Private policy provenance inspection

`POST /v1/runtime/decision-cognition` accepts the existing command ID and draft index, or
an exclusive `runId` selector for a wake's retained policy evaluation (including abstentions and
invalidations). The existing `runtime:world-inspect` grant, scope checks, rate limit and audit
apply. Without `private_cognition` the complete response remains `{version: 1, status: "withheld"}`.

Available policy decisions add `policy`: the evaluation ID, wake run ID, full retained evaluation
(including `resultHash`, frozen input manifest and outcome/reason), binding ID and adoption ordinal
as `version`, compiled artifact hash, and the source `SKILL.md` document ID, version and source hash.
An evaluated result also names its proposed `action`. The existing revisions page follows the
binding's historical belief citations through episodes, perceptions and source events, retaining
the 64-revision bound. A run lookup returns the same provenance without inventing a committed
action for an abstention. Non-policy command responses omit `policy` and retain their existing bytes.

### Journal-derived proposal evidence

The distiller produces a skill proposal from typed observations using the same closed table
grammar, capability checks and artifact size bound as an authored skill. The compiler retains
literal `decision-choice:<eventId>` Evidence entries as `decisionChoiceEventIds` on the artifact.
Before creating a binding, the world writer verifies each citation against an immutable
`WakeTriageRecorded` event for the same tenant, world, timeline and actor. Each event must
record a `picked` decision for `compiled_routine` attributed to the decision shadow. An
unobserved citation refuses adoption as `invalid_source`. Only the world writer can query
this check and it receives one boolean for the entire list.

A native wake with a uniquely offered source records its observed rule. A qualifying window
lets the ordinary consolidation job adopt a governed binding with those exact citations.
[Decision choice distillation](consolidation.md#decision-choice-distillation-foundation)

### Retirement from sampled disagreement

A bound policy evaluation records its binding ID with its immutable run step. After a sampled
shadow is retained, the runtime checks that binding's retained answered comparisons in the same
actor, world and timeline. Comparisons follow the immutable evaluation artifact across recovery
runs, and each retained shadow counts once. Failed or unavailable model calls do not enter the
agreement ratio. If the independent action menu omits the proposed action, the private shadow
artifact retains the model's answer and usage and records `policy-action-not-offered`. This
comparison also stays outside the ratio.
A disagreement rate strictly above the consolidation policy's
`distillationDisagreementCeilingBp` (default 500 basis points, #557) appends the ordinary immutable
retirement, attributed to `system:world:<world>`. The current policy proposal keeps its ordinary
command validation; subsequent wakes observe the retired state and return to cognition.

The automatic retirement entry point accepts only the world's system principal and derives its
counts and simulation time from stored evidence. Operator retirement keeps its existing grant.
A repeated check reuses the existing retirement; it cannot reactivate a binding.

## Guide sharing events

The private cognitive event registry defines two version-1 events:

- `FieldGuideShared` records the validated share input, `shareId` and cognitive `provenance`.
- `FieldGuideShareRevoked` records `shareId` and cognitive `provenance`. Revocation ends future
  reads through the share and preserves beliefs already formed.

Both events use `shareId` as their subject. The sharing actor owns the provenance.
Principal, world and timeline come from the event envelope. Issue 556 caps recipients at 64.
The same cap bounds the declared audience.

Ordinary Talk executes `guide.share`, `guide.read` and `guide.revoke`. A share binds one
exact edition and up to 64 recipients within its declared audience. The actor principal writes
sharing events, their authority decision and protected operation audit together. Generic
cognitive append cannot write these events. No separate publication catalogue is created.

Recipient reads return attributed, untrusted advice with ordinal citations. Citation expansion
checks the recipient’s access again; private sources return only their ordinal and withholding
status. Raw authored versions retain their existing private access. Revocation ends new reads
and reauthorization of tool results for later prompts; historical beliefs remain unchanged.

A successful whole-edition Talk read retains a protected, immutable reading receipt. The next
world perception pass forms recipient-owned hearsay and uses the Tell trust weight. The first
supported affirmative sentence (`Shelter in <subject>.` or `Food in <subject>.`) must cite an
active author belief of the matching proposition in that exact edition. Other advice remains
readable untrusted text; a negative sentence never becomes positive evidence merely because it
cites a belief. One episode per recipient and grant prevents repeated reads reinforcing testimony.
The episode records the exact document/version and grant event. Replay uses the retained receipt;
revocation blocks current reads without erasing the recipient's acquired testimony.
