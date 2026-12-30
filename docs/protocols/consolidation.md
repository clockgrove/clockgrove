# Consolidation jobs

**Packages:** `@clockgrove/contracts` (`src/consolidation.ts`), `@clockgrove/kernel`
(`src/cognition/consolidation.ts`), `@clockgrove/application` (`src/consolidation.ts`),
`@clockgrove/persistence` (`src/postgres-consolidation.ts`)
**Storage:** `clockgrove.consolidation_jobs` and `clockgrove.cognitive_events` (`db/schema/08_cognition.sql`)
**Scope:** actor cognition and public family, space and world summary audiences. Summary adoption is defined
[below](#cited-consolidation-summary-documents).

An actor reflects in a consolidation job (Wave 6 §11, RW-0608). The job reads a frozen manifest of
the actor's cognition and proposes candidate belief revisions. Proposals pass validation and then
commit as cognitive events. A job never rewrites an existing episode or belief revision: it only
appends new revisions.

## Policy

The pack resource `clockgrove.consolidation-policy` (schema version 1) sets the policy. A pack
without one gets the engine default, which is on, as learning is. A world opts out with
`consolidation: "off"`, and an actor opts out through `optOutActors`. A world whose consolidation is
off runs no job and decides exactly as it would without consolidation.
Pack validation accepts at most one consolidation policy and checks that every opted-out actor
is declared by the pack.

| Member | Default | Meaning |
|---|---|---|
| `consolidation` | `on` | `on` or `off` |
| `optOutActors` | `[]` | Actors that never consolidate; sorted and unique |
| `cadenceMs` | 86 400 000 | One cadence slot: one simulated day (issue 551) |
| `maxManifestItems` | 512 | Manifest bound, at most 512 (issue 551) |
| `maxDecisions` | 16 | Decision points per job (decision: bounds model calls per job) |
| `modelAlias` | `consolidation-evidence` | The decision-model alias |
| `confidenceThreshold` | 7000 | Basis points; a lower answer takes the fallback |
| `jobCeilingMicrousd` | 16 000 | What a job reserves against the daily budget |
| `dailyBudgetMicrousd` | 1 000 000 | Per world and simulated day |
| `decayIntervalMs` | 86 400 000 | One simulated day without reinforcement (#552 owner decision) |
| `decayAmount` | 1000 | Confidence points lost per interval (#552 owner decision); matches fixture reinforcement |
| `accessibilityHorizonMs` | 604 800 000 | Decision: seven simulated days, retaining recent routine experiences |
| `salienceFloor` | 5 | Decision: routine score-4 episodes fade; score-5 firsthand consumption remains accessible |
| `revisionLimit` | 16 | Decision: retain a useful revision span before consolidating active context |
| `distillationMinimumChoices` | 20 | Minimum agreeing decision choices for a feature band (#557) |
| `distillationWindow` | 50 | Newest choices examined for a feature band (#557) |
| `distillationDisagreementCeilingBp` | 500 | Retire a binding above 5% answered shadow disagreement (#557) |

The job applies forgetting through deterministic maintenance after its recorded evidence decisions. All maintenance uses the frozen policy and [simulation time](../world-and-play.md#time).

## The job

Canonical death stops new work and removes private jobs from due and summary recovery
pages. The death reaction or an earlier workflow retry records a running job as `failed`
with reason `actor_dead` and the outstanding step. Later attempts read that terminal state.
Shared summaries have no individual owner and remain eligible.

A job's ID is `consolidation:` and the SHA-256 of canonical
`["consolidation", worldId, timelineId, actorId, slot]`, where `slot` is
`floor(simulationTime / cadenceMs)`. Each actor gets at most one job per slot, when it has at least one episode. Quiet actors remain eligible: maintenance must not require a new reinforcing episode. At most one job per actor runs at a time
(`requested`, `manifested` or `decided`).

A job that would push the world's reservations for the simulated day past `dailyBudgetMicrousd` is
written `skipped`, with reason `daily-budget-exhausted`, and asks no model.

After a completed physical commit on a live timeline, the native owner waits for its perception
pass in the background and opens due jobs for declared actors present in the partition. Hints
coalesce and each pass selects at most 16 actors, matching the world-reaction page. The launch
pass uses the same 30-second deadline as perception; later commits revisit the work. A job still
open after 15 minutes without progress can recover on the next hint, matching ingestion's
recovery age. The tenant and canonical job ID identify one Workflow instance.

The steps are below. Each step moves the row from one state to the next only from the state it
expects, so a restarted job resumes where its row stands and repeats no write. Native
`ConsolidationWorkflow` gives each step an initial attempt and up to three retries. If the
retry limit is spent without a transition, the Workflow records that step as failed.

| Step | From | To | What it writes |
|---|---|---|---|
| `manifest` | `requested` | `manifested` | The frozen manifest and its hash |
| `decide` | `manifested` | `decided` | One checkpoint per candidate while manifested, then the proposals and their hash |
| `commit` | `decided` | `committed` | In one transaction: an allow authority decision (`consolidation:<id>`, and the line of history after an [undo](undo.md)), the `BeliefRevised` events with their current-belief rows, `ConsolidationRecorded` and the job's state |

A failed step ends the job `failed`, with the step and a code, and commits no cognitive event. The
source episodes and beliefs stay as they were.

### Manifest

Model inputs and maintenance history share one read of the actor’s journal through the job’s
simulation time. Model inputs include accessible episodes and the highest recorded revision of
each belief at that cut. Each item has its kind, ID, event ID, revision, stored payload hash and
simulation time. Items are newest first (simulation time descending, then kind, then ID), at most
`maxManifestItems`.

The manifest also records the consolidation policy version, the belief policy version and the
pinned model (or the versioned model alias for callers supplying a decider). Its hash is
`sha256:` over its canonical bytes, recorded on the job and on
`ConsolidationRecorded`. The decide step re-reads each item by event ID. A changed or missing item
fails the job with `consolidation-manifest-changed`.

Manifesting checks the consolidation policy version recorded when the job was opened. Deciding
checks the consolidation policy version, belief policy version and model against the
manifest before reading sources or calling a model. A mismatch fails the job with
`consolidation-policy-changed`.

### Decision points

The decision point follows the [actor decision ladder](../adr/clockgrove-adr-actor-decision-ladder.md),
§6 "evidence against a belief". A candidate pairs a current belief with a newer `direct` episode of
the manifest that has the belief's subject among its participants.

A [guess](../../packages/kernel/docs/guesses.md) is never a candidate.

For each candidate, at most `maxDecisions` per job, the bounded decision model picks `supports`,
`contradicts` or `unrelated`. Each decision is journaled on the job: alias, model, status, answer,
applied label, confidence, threshold, cause, latency and cost, as wake triage does. The applied label
falls back to `unrelated` in these cases:

- the model abstains;
- its answer is below the threshold;
- no decision model is configured.

The runtime uses the pack's `modelAlias` and the deployment's optional `CONSOLIDATION_MODEL`
with `VERCEL_AI_GATEWAY_API_KEY`. Each decision receives at most its share of `jobCeilingMicrousd`,
also capped by the model gateway's shadow-call ceiling. The Workflow holds no PostgreSQL
transaction during a model call.

The store appends each answer before the job asks its next question. A retry starts at the first
unrecorded candidate. An interruption between the model call and its database write may repeat
that call.

A failed model call ends the job `failed` with `consolidation-model-failed`. One the world's mode, a budget or its
admission hook refuses is never made: the job ends with `consolidation-usage-refused`, and the next slot tries again. The LLM writes nothing.

`supports` and `contradicts` become the belief's next revision through the belief policy's
deterministic maths, as the perception pass computes it. The revision carries
`acquisition: "consolidation"`, `epistemic: "inferred"` and the model as `modelVersion`.

### Validation

A proposal may cite only manifest items: the belief at its manifest revision and the episode. Any
other citation is refused with `consolidation-uncited-source`. At commit, each proposed belief's
current revision must still be its manifest revision. Otherwise the job fails with
`consolidation-stale-belief`, and the next slot retries.

### Replay

The proposals are a pure function of the manifest, the recorded decisions and the belief policy. So
two runs over one manifest with the scripted decision route give byte-identical proposals and
events. Replay requires the recorded belief policy version and recomputes the proposals from the
recorded decisions without calling a model.

## ConsolidationRecorded body (version 1)

| Member | Meaning |
|---|---|
| `consolidationId` | The job ID, `consolidation:` and a SHA-256; also the event's ID |
| `provenance` | `acquisition: "consolidation"`, `epistemic: "inferred"`; its sources are the manifest items the committed revisions cite |
| `manifestHash` | `sha256:` hash of the job's frozen manifest |
| `committedEventIds` | The `BeliefRevised` event IDs committed with it, sorted and unique; may be empty |
| `simulationTime` | When the job opened |

`decodeConsolidationRecorded` decodes it; a malformed body is refused as
`cognitive-provenance-missing`. Like a belief revision, it is written only by the world's system
principal under the belief writer rule (`cognitive_event_belief_reviser`), never by the generic
append, which refuses it with `BeliefRouteError`.

## EpisodeAccessibilityChanged body (version 1)

An accessibility change is a new event; it never updates or removes the episode, its perceptions or
any revision that cites it. Without a change the episode is accessible. The maintenance pass appends these changes atomically with belief revisions and its consolidation record.

| Member | Meaning |
|---|---|
| `episodeId` | The existing episode whose active use changes |
| `accessibility` | `inaccessible` |
| `consolidationId` | The `consolidation:` ID of the job that made the change |
| `provenance` | `consolidation` / `inferred`, citing that consolidation event and the source evidence |
| `simulationTime` | When the change took effect, in simulation milliseconds |

`decodeEpisodeAccessibilityChanged` decodes the body. Only `system:world:<world>` may write it,
through the consolidation writer rule `cognitive_event_belief_reviser`; the generic cognitive append
refuses it with `BeliefRouteError` (`belief-route`). Reads retain the `private_cognition` ceiling.
The original episode and revision rows remain readable under their existing access rules.

## Belief maintenance revisions

Maintenance uses the [BeliefRevised body](cognitive-events.md#beliefrevised-body-version-2)
and retains the previous head’s `episodeId` and `evidence`. It adds these members.

| Member | Meaning |
|---|---|
| `consolidationId` | Optional for maintenance, required for a `consolidated` revision; names its consolidation event |
| `lastEvidence` | `{simulationTime, revision, epistemic}`: when, by which journal event and how the holder last learned what the belief rests on. A judged proposal carries it too. Absent when the manifest's `maintenance` lacks `keepsEvidence`: an older job, which replays as it was. |
| `evidenceStatus` | `contradicted` when decay or summary inherits a contradicted belief. The decision reads it as contradicted until new evidence changes it. |
| `revisionSummary` | Present exactly for `consolidated`: `{count, firstRevisionId, lastRevisionId, netConfidenceChange, revisionIds}` |

A consolidated revision preserves the proposition, confidence and last evidence while summarizing a
revision span. `revisionIds` lists each cited revision once, in revision order; `count` equals its
length and is at least one. `firstRevisionId` and `lastRevisionId` match its endpoints. The last ID equals
`previousRevisionId` and the count is less than the new revision number.
`netConfidenceChange` is last minus first confidence, from -10000 to 10000 basis points. The
provenance of a revision carrying `consolidationId` is `consolidation` / `inferred`, cites that job's
consolidation event, and cites every summarized revision. Earlier revisions are never rewritten.
A weakened decay revision carries `consolidationId` without `revisionSummary`.

## Authority

Only the world's system principal, `system:world:<world>`, writes jobs, manifests and committed
events. The `consolidation_jobs` row-level security enforces this, and so does the belief writer
rule (`cognitive_event_belief_reviser`), which admits `BeliefRevised` and `ConsolidationRecorded`. A
principal on the read ceiling reads and never writes.

## Codes

| Code | Meaning |
|---|---|
| `consolidation-uncited-source` | A proposal cites an item outside the frozen manifest, or a summary entry fails its exact checks |
| `consolidation-compound-claim` | A recorded model answer marks a summary entry as more than one claim |
| `consolidation-stale-belief` | A proposed belief's head moved before the commit |
| `consolidation-manifest-changed` | A manifest item's stored payload no longer matches its hash |
| `consolidation-policy-changed` | The active policy version or model differs from the recorded inputs |
| `consolidation-model-failed` | The decision model failed or its route was down |
| `consolidation-usage-refused` | The world's mode, a usage budget or its admission hook refused the call |
| `consolidation-step-exhausted` | The Workflow could not complete a step after its retries |
| `daily-budget-exhausted` | Skip reason: the world's daily consolidation budget is spent |

## Tests

`pnpm test:consolidation` runs the pure, PostgreSQL and native Workflow tests, including a
failed decision route while physical commands continue to commit.

## Deterministic maintenance primitive

`consolidationMaintenanceDrafts` accepts frozen actor evidence and returns append-only drafts.
Its input is bounded by `maxManifestItems`; an oversized input is refused. Revision histories must
be complete, contiguous from revision 1; incomplete history is refused rather than guessing a
reinforcement date or summary span. The persistence integration must freeze this evidence before
calling the primitive; the production job freezes this evidence alongside its model manifest and commits maintenance atomically.

The primitive weakens each due belief once per invocation, clamping confidence at zero. Evidence
support resets the reinforcement clock; maintenance revisions do not. The most recent decay prevents
a second decay within the configured interval. It summarizes revisions since the last consolidated
head when their count exceeds `revisionLimit`, including a decay emitted in the same pass.
Episodes strictly older than the horizon and strictly below the floor receive deterministic
accessibility events, except those already marked inaccessible. These drafts cite their source and
the owning consolidation. Earlier evidence is neither rewritten nor removed. Callers append the
owning `ConsolidationRecorded` in the same atomic commit with its belief revisions and accessibility changes.

The manifest's maintenance snapshot freezes the policy and source payloads, hashes and IDs for all
actor revisions, episodes and accessibility events, in actor-sequence order. The source query reads
at most maxManifestItems plus one; overflow fails the job instead of silently omitting evidence.
Generated model revisions are a separately bounded extension (at most maxDecisions), appended
before maintenance. Commit validates source hashes and the manifest hash, checks every affected
belief head, and writes all drafts and the job transition in one transaction. Replay returns these
drafts without calling a model, including accessibility and revision summaries.

## Cited consolidation summary documents

Actor summaries use `summaries/<name>.md`, with names matching `[a-z0-9-]{1,64}`.
Only `system:world:<world>` adopts them through `PostgreSqlActorDocuments.summarize`;
ordinary operator changes, model replies and `document.write` refuse these paths with
`write_class_refused`. The durable change set records proposer `operator` and the world system
principal: the system adopts model output, rather than lending a conversation run its authority.

The adoption input is structured `sentences: [{text, cites}]`, where each citation is a literal
cognitive event ID in the canonical job's frozen actor manifest. Only exact checks apply to a
sentence: it is a trimmed, non-empty string with no line break (CR, LF, U+0085, U+2028 or U+2029)
and no square bracket. It has at least one citation, and its citations are unique. No pattern
judges punctuation or where a sentence ends; whether an entry holds one claim is a model's call,
made by the single-claim check in actor summary generation. Rendering
appends `[event:<id>]` to each sentence and joins sentences with newlines. The rendered UTF-8 text
is at most 4096 bytes (issue 553); versions also retain the structured sentences and consolidation
ID in `summary_evidence`. PostgreSQL verifies the exact rendering and every cited source's
actor, world, timeline and unchanged payload hash at adoption. New versions append; previous
versions remain immutable. Existing document count and version bounds apply.

Participant prompts admit a generated summary only when the actor’s disclosure policy admits every
model input. Direct system-authored summaries use their explicit citations. A withheld belief or indirect episode keeps the entire version private
to authorized cognition reads. Allowed summary content enters context as untrusted evidence. It does
not become instruction or world-truth authority. Citation validation proves coverage and source
membership, not semantic faithfulness. Invalid citations return `document_scope_refused`;
oversized text returns `document_too_large`, preserving existing document refusal codes.

Deleted-source rebuilding uses the same recovery cursor, as described below.

## Actor summary generation

When the runtime has a model credential, its decide step asks the model gateway for structured
summary sentences over the frozen manifest. Source text is untrusted data. The prompt requires
contradictory accounts to remain explicit with both sources. Citation validation runs before
the decided transition freezes the structured output alongside belief proposals. Replay uses
that recorded output, never a model call.

The existing job reservation is partitioned: one quarter across evidence decisions and three
quarters for the summary. The production text alias bounds output to 256 tokens (a conservative
default within the existing default reservation); the separate adoption limit remains 4096 bytes.
Gateway admission refuses sources whose measured cost exceeds that reservation. An invalid or
failed summary fails the job with `consolidation-model-failed`. A summary entry that fails its
exact checks fails the job with `consolidation-uncited-source`.

After the summary passes its exact checks, the decide step asks the job's decider once per entry
whether the entry is `one-claim` or `several-claims`. This decision point is
`consolidation-single-claim`, with prompt version `consolidation-single-claim@1`. It uses the job's
`modelAlias` and `confidenceThreshold`. Each answer is recorded with the job in `claimChecks`
(the `consolidation_jobs.claim_checks` column): point ID, call ID `<consolidationId>:claim:<index>`,
index, text, alias, model, status (`picked`, `cant-tell`, `low-confidence` or `failed`), answer,
applied label, confidence, threshold, cause, latency and cost. The answers are written with the
summary on the manifested to decided transition, or with the refusal on manifested to failed. They
never change afterwards.

An applied `several-claims` answer fails the job at decide with `consolidation-compound-claim`.
Without a usable answer no label applies, and the entry stands on its exact checks alone. That
covers no decision model, an abstention, an unknown label, a confidence below the threshold, a
failed call and a spent budget. Single-claim picks share the decision allocation with evidence
picks: once the evidence decisions and earlier entries reach `maxDecisions` picks (the quarter of
the reservation the decider is given), the remaining entries record `cant-tell` with cause
`decision-budget-spent` and ask no model. Unlike an evidence decision, a failed single-claim call
does not fail the job. Answers are not checkpointed one by one: like the summary call before them, an interrupted
decide step asks again. There is at most one call per entry, and the summary's byte limits bound
the entries. Commit and replay re-apply the recorded answers; replay makes no model call.
Direct adoption through `PostgreSqlActorDocuments.summarize` applies the exact checks only.
PostgreSQL adoption applies the same exact checks; an entry with leading or trailing whitespace of
any kind (a tab-only entry, say) is refused there as in the application.

A field guide's entries are judged the same way, with two restrictions that keep the draft
private. Each answer records `guide: true`, and the `field_guide_job_private` read policy hides a
job whose summary or claim checks are a guide's from every principal but the world system, so a
refused guide stays private though its summary is never recorded. Its single-claim requests are
not written to decision evidence (`withholdEvidence`), so model-call search never shows the draft
to evidence readers.

The commit transaction adopts the recorded summary through the governed document gate after
checking current belief heads. It versions `summaries/consolidation.md` with a deterministic change-set
identity. Adoption and the journal/job transition commit together or roll back together, so recovery
does not leave summaries belonging to failed jobs. Jobs without configured generation retain their
existing belief maintenance behaviour. Deleted-source rebuilding uses the same recovery cursor, as described below.

## Fixed consolidation evaluation

`pnpm eval:memory --suite consolidation [--out file]` runs the existing PostgreSQL
recorded-summary generation and adoption path with a fixed scripted gateway reply.
The hash-pinned synthetic corpus in `tests/evals/consolidation/corpus/` contains two
incompatible hearsay accounts of the snack dish at noon. Both literal propositions
and their own event citations must survive in the adopted summary. The evaluation
reads persisted structured summary evidence, rather than scoring the provider reply.
Replay must match, and rerunning the committed job must make no additional model call.

The JSON report defaults to `.qualification/memory-consolidation.json` and records
its corpus hash, commit, observed sentences, metrics and pass/fail evidence. A failed
runtime or score still writes the report and exits unsuccessfully. Faithfulness is
supported sentences divided by observed sentences plus missing expected propositions;
citation coverage is the fraction of required event IDs attached to supported
propositions. Dropping either account lowers both metrics and fails the evaluation.
Wrong or missing citations and invented reconciliations also fail. These conservative
literal labels qualify this fixed corpus and the integration path; they do not
measure general semantic quality or the quality of a live model.


## Public family, space and world summaries

Shared jobs reuse the consolidation cursor, cadence, daily reservation, model gateway, recorded
summary, recovery age and atomic adoption. Their actual owner is `audience: {kind,id}` with
`actorId: null`, never a synthetic actor. The slot identity hashes the audience kind and ID in
place of actor identity; existing actor slot identities are unchanged. Space IDs select that
space, world IDs select that world, and family IDs identify the actor whose public household
facts are inspected. Family follows the public `parent-of` and `member-of` source events of the
[household view](world-graph.md#household-read); subjective relationships grant no access.

The shared manifest has empty actor `items`, no maintenance history and bounded `publicSources`
with literal event IDs, stored payload hashes and simulation times. Family sources additionally freeze
at most 512 public household edge facts across the manifest, with edge ID, type and endpoints.
These facts accompany the unchanged canonical event payload in model input, so a genesis
provisioning marker can cite its seeded parent and household facts. Every frozen edge must remain
public, active, linked to that source event and within the selected family before adoption. Selection reads only
canonical `public_scene` physical journal events in the world and timeline. Private actor and
relationship cognition cannot enter either a shared model prompt or its citations. Deciding
rereads and checks every frozen input before the model. Adoption rechecks every frozen input,
including uncited inputs, against its original public category, scope, hash and availability.
A shared job writes no cognitive event, belief revision or actor maintenance change.

The existing governed document heads, immutable versions and change sets store scope-owned
`summaries/consolidation.md`; nullable actor ownership requires explicit immutable audience
metadata. Only `system:world:<world>` writes. Summary versions retain the 4096-byte bound and
existing document/version bounds. No second publication store or permission is introduced.
World and family routing spaces may change between jobs without changing their audience owner.

Readers need a `public_scene` ceiling and live, committed exact-space membership with the existing
`runtime:world-observe` grant in **every frozen source's space**. Family inspection additionally
requires `runtime:world-inspect`. A family tie grants no access. World summaries do not grant
world-wide read authority from membership in just one space. The same predicate protects
candidate metadata, text, citations, raw job inputs and outputs, and historical versions.
Historical context manifests reauthorize every shared document entry's exact version, whether
included or excluded; input-only evidence remains readable under its existing policy. Revocation and unavailable sources
hide output before delivery. Participant context admits at most 16 shared candidates within its
existing total 256-document bound, with actor documents first. Context labels retain actual scope
(family uses the existing relationship scope), remain untrusted evidence and respect actor
disclosure policy. `scopedSummaries` provides bounded authorized reads through the governed module.

Native cadence opens at most 13 actor and three shared jobs per hint: space, world and the first
due family selected from the actor candidates before applying the 16-family page limit. Satisfied
family slots are skipped before paging, so later hints progress to subsequent families. All workflow envelopes retain actual scope for retries. Shared model
attribution names its audience and has no actor owner; committed replay uses recorded output and
makes no model call.

Design checklist: authority stays with the world writer and existing source audiences; growth is
bounded by the existing cadence, budget, 512-source maximum and document/version caps; attribution
uses actual audience identity and deterministic job/change-set IDs; no model call holds a database
transaction and prompt work is bounded; PostgreSQL attacks and scripted-gateway outputs use literal
independent source IDs and content; 4096 bytes, 16 candidates and existing cadence/recovery values
retain the already declared resource bounds. `pnpm test:consolidation` proves the real shared
model/adoption/replay path and uncited private-input refusal; `tests/database/authorization.sql`
proves scope-forgery, null-scope and cross-tenant source-validation attacks.

## Deleted-source recovery

Canonical journal rows remain immutable. An admitted ingestion deletion invalidates the external
observation events produced by that request, including cognitive descendants reached through their
literal provenance links. Artifact aliases also invalidate when deletion is due. Missing or changed
manifest roots invalidate a summary. Every original model input participates, including uncited
inputs, because omitting a citation cannot prove that generated prose did not disclose that input.
An ancestry closure exceeding the existing 512-source bound fails closed.

`summary_reconstruction_state` derives `available`, `pending` (some original inputs survive), or
`non-reconstructible` (none survive). Invalid heads and historical versions disappear immediately
from participant candidates, metadata and text reads. An actor job with an unavailable model input
also withdraws its recorded output from ordinary readers. Historical context manifests recheck actor
summary entries against the exact version included or excluded by the run. Other actor documents
retain their existing historical access. Immutable protected evidence remains
available to the world system. Source erasure never edits cognitive or physical journal history.

The existing cadence hint checks at most 16 affected documents before ordinary work. Each gets a
stable recovery job targeting its exact document ID and version, under the same world writer,
daily reservation, Workflow retry policy and 15-minute interrupted-work recovery age. Recovery
slots do not satisfy ordinary cadence slots. A skipped budget reservation retries on a later
simulated day. Running jobs remain serialized per actual actor or shared audience.

A rebuild freezes only surviving inputs from that exact original version. It calls the configured
summary route afresh; old model sentences are never copied after any input deletion. Rebuilds
perform no belief decisions or maintenance. Successful adoption rechecks all surviving inputs and
the expected document head, then appends one governed version atomically with its job receipt.
A newer head wins over stale recovery. No surviving inputs, or no configured generator, records
`consolidation-non-reconstructible`; failed regeneration leaves the old output withdrawn. The
4096-byte adoption limit and existing document/version limits continue to apply.

Design checklist: authority is the existing world system writer; growth uses existing jobs and
bounded document pages; attribution is the deterministic document/version/day recovery identity;
model calls occur outside transactions; the PostgreSQL deletion test independently asserts two
literal cited heads, recovery after interruption, exact replacement versions and withdrawal; all
numeric limits reuse the consolidation and governed document limits above.

## Private field-guide drafts

Issue 554 adds `field-guide` governed documents at `field-guides/<name>.md`, reusing actor
summary adoption and its immutable evidence. `FieldGuideProposal` extends the existing summary
proposal without changing summary callers. Its `guide` metadata declares a title, the author actor
as the intended audience, and `changes.what` and `changes.why`; every advice sentence additionally
has confidence in basis points and nonempty contextual limits. The rendered document includes these
values and literal event citations. Adoption validates the frozen actor manifest again in PostgreSQL.
Each guide is limited to 8 KiB and 100 immutable versions (issue 554 owner decisions).

The initial preparation scope is the author actor only: wider declared audiences are refused. A
private draft conveys no publication authority. Read policies deny guide documents, versions and
recorded guide proposals to other principals, including private-cognition readers; the world-system
owner retains access for generation and replay. Conversation context candidates exclude these drafts.
Sharing and widening the intended audience remain separate governed work in issue 555. Generation
can use `consolidationSummaryRoute` with kind `field-guide`; replay validates recorded output and
never asks the provider again. Existing summary generation and limits remain unchanged.

## Decision-choice distillation foundation

The kernel's `distillDecisionChoices` accepts typed, actor-scoped journal observations and
produces a cited skill proposal checked by `compileSkillPolicy`. Its input must include the
retained choice event IDs, ordered actor sequence, bounded feature declarations and frozen
values, and an unambiguous proposal in the existing compiled-policy language. A triage label
alone cannot supply a proposal.

For a feature band, the newest `distillationWindow` observations must contain at least
`distillationMinimumChoices` confident `compiled_routine` choices and no disagreeing choice.
The proposal retains the exact journal IDs in its skill Evidence section and compiled artifact.
Novel inputs continue to abstain through the ordinary evaluator.

The existing world-system consolidation job can open from an eligible actor choice window alone.
New slots require the source's current governed version and the contributing participant's live
capabilities. The job freezes the ordered private journal references and a commitment to their payload hashes,
window limits and older-history flag. The job manifest carries only the commitment. At decision
time the store reads the original retained observations. Before adoption it rechecks the latest
contributing participant's current actor session and capabilities, the active source document
version and each cited rule evaluation. A successful job creates the cited skill and adopts its
binding through the governed actor-document and policy writers in one transaction. A later slot
cannot consume the same unchanged window again. Historical untyped observations carry no vote
for an inferred routine.

New native wake reservations freeze a versioned `inputSnapshot` before a decision call.
It records the ordered kinds of the joined wakes and a fingerprint for each routine offered
to the judge. SHA-256 commitments cover the original turn input and prompt, the joined wake
evidence, and each routine declaration. They are scoped to this tenant, world, timeline and
actor. The private `WakeTriageRecorded` event retains the snapshot for picked, disagreeing,
failed, low-confidence, abstaining and over-budget observations. Interrupted reservations
keep their first snapshot. Historical reservations without one remain unknown. The existing
report omits these fields.

The four-label model can identify a sole offered routine by elimination. Multiple offers
remain ambiguous. Routine fingerprints identify offered declarations for auditing. An
executable proposal still requires a governed typed declaration and the corresponding
feature bands. A job must retain all observations through its frozen cut when it tests a band.
At a bounded read, request one extra actor-scoped row to determine `hasOlderChoices` and retain
the newest slice in order. If the slice ends before filling the band's window, only an exhausted
actor history establishes that no older decision in the window could disagree. An incomplete
window returns `incomplete-window` and produces no proposal.


A committed job with a wake-selection hash also requires its verified governed binding during
replay. The world-scoped reader reuses the frozen IDs and policy limits, recompiles the cited
skill and generated skill at their original versions, and checks the binding's world principal,
adoption time, document change set, artifact hash and canonical bytes. It reads historical
versions even after a source head changes. Replay makes no model or capability-resolution call.
