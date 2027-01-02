# Private cognitive events

**Package:** `@clockgrove/contracts` (`packages/contracts/src/cognitive-events.ts`)  
**Privacy class:** `private_cognition`, the only class a cognitive event may carry  
**Storage:** `clockgrove.cognitive_events` (`db/schema/08_cognition.sql`)

Cognitive events record what one actor perceived, remembers, took as evidence or believes. They are
actor-relative, never world truth: only physical events establish world facts.

## Event types

The journal registry (`JOURNAL_EVENT_REGISTRY`, `packages/application/src/event-registry.ts`) holds
these cognitive types:

| Type | Records | Subject member | Schema version |
|---|---|---|---|
| `PerceptionRecorded` | What the actor could observe, hear or receive | `perceptionId` | 2 |
| `EpisodeAccessibilityChanged` | Episode accessibility | `episodeId` | 1 |
| `EpisodeRecorded` | The actor's attributed memory of one experience | `episodeId` | 2 |
| `EvidenceReferenced` | A reference from a belief to its evidence | `evidenceId` | 1 |
| `BeliefRevised` | A revision of the actor's confidence in a proposition | `beliefId` | 2 |
| `RelationshipRevised` | A revision of the actor's feeling toward another actor | `relationshipId` | 1 |
| `ConsolidationRecorded` | One committed consolidation job of the actor | `consolidationId` | 1 |

[Guide sharing](learning.md#guide-sharing-events).

Every payload carries `provenance` and the type's subject member, a non-empty opaque ID. Each
type has exactly the one schema version above, and its body always decodes; any other version is
refused (`cognitive-schema-version`), never read or converted.

`JOURNAL_EVENT_TYPES`, the list an actor may subscribe to, excludes the cognitive types. Private
cognition is never broadcast.

## Required provenance

`payload.provenance` has exactly these members:

| Member | Meaning |
|---|---|
| `ownerActorId` | The actor whose cognition this is; equals the event's `actorId` |
| `sources` | One or more `{kind, id, revision}`: a journal event (`kind: "event"`) or perception (`kind: "perception"`), with the revision read |
| `acquisition` | `direct-perception`, `testimony`, `teaching`, `demonstration`, `inference`, `document-tool`, `inherited-policy` or `consolidation` |
| `epistemic` | `direct`, `hearsay` or `inferred` |
| `policyVersion` | The pure policy that admitted it |
| `modelVersion` | The model that proposed it, or `none` for a deterministic step |

`decodeCognitiveProvenance` decodes it. `cognitiveEventProblem` names the first rule an event breaks.

## PerceptionRecorded body (version 2)

| Member | Meaning |
|---|---|
| `perceptionId` | The subject |
| `provenance` | As above |
| `sourceEventId` | Journal event ID matching a provenance event source |
| `sourceEventType` | Its type |
| `sourceRevision` | Resulting world revision matching that source |
| `reasonCode` | Audience reason, e.g. `space-contents`, `direct-target`, `inattentive` |
| `detailLevel` | `full`, `reduced` or `none` |
| `modality` | `sight`, `sound`, `smell`, `touch`, `social`, `system` or `interpreted` |
| `resolverVersion` | E.g. `clockgrove-audience-resolver@3` |
| `perceived` | Unless `none`, includes `simulationTime`, `spaceId` and `regionIds`. Full adds `actorId` and `targetId` where known. Bystanders omit distant participants. Reduced may identify familiar sounds by `recognizedId`. |

A helper's `perceived.wayHelp` records each exit, kind of help, beneficiary and
state (`helping` or `ended`). A crossing and the support it uses share one perception.
Full sight of `way.released` gives witnesses `releasedWays` and the actor.

A resident with full sight of who hurt them can remember a witnessed
`perceived.injury` of `blow`, `fall` or `collapse` with the actor and target.
The private health change and agreement stay out of the perception.

A declared character exposed to a timed place danger receives its own
`wellbeing.integrated` warning as a full `system` perception with reason `direct-target`.
Only that actor receives `perceived.dangerWarning`, the authored text.

A standing sound stopping or returning carries `perceived.standingSound` on a
`visitor.hearing` perception. The episode recalls those words alone, without the
source room, maker or cause. Hearing it at a distance still forms an episode.

Full [material perceptions](../../packages/kernel/docs/elements.md#what-reaches-a-witness) may include `perceived.elementCues` listing firelight, smoke, crackling, floodwater or splashing.
Only a fully sensed moving water source contributes its current ordinal and public words
to `perceived.waterLevels` and the visitor look's `waterLevels`. Sight can report a dry mark.
Hearing needs splashing. Neither field names a source or exposes future marks.

`decodePerceptionRecorded` refuses malformed bodies as `cognitive-provenance-missing`.
Sound through one open exit carries reduced detail, the listener's space and no source regions
or participants. [Anchored observers](../../packages/kernel/docs/perception.md#anchored-observers-and-sound-through-exits)
share resolver version and event-time inputs.
After command commit, the world's system principal records perceptions and resulting episodes
([runtime runbook](../runbooks/runtime.md)).

## EpisodeRecorded body (version 2)

| Member | Meaning |
|---|---|
| `episodeId` | `episode:` and the SHA-256 of canonical `["episode", sourceEventId, actorId]`: one per actor and experience |
| `provenance` | Cites each perception (`kind: "perception"`) and the source event (`kind: "event"`) |
| `label` | `direct`, `hearsay` or `inferred` |
| `perceptionIds` | One or more of the actor's perceptions, each a `perception` source |
| `sourceEventId` | The experienced journal event, an `event` source |
| `sourceEventType` | Its type |
| `salience` | `policyVersion`, `score`, `threshold` and `reason` (`participant`, `witness` or `unperceived`) |
| `simulationTime` | When it happened |
| `place` | `spaceId` and `regionIds` |
| `participants` | The event's actor and target, as perceived |

`decodeEpisodeRecorded` decodes it; a malformed body is refused as `cognitive-provenance-missing`.

### Formation and the salience policy

`formEpisode` (`packages/kernel/src/cognition/episodes.ts`) forms table episodes with no model call,
in the pure fold that produces perceptions, so the live pass, gap recovery and a rebuild agree. The
model [scores](../../packages/kernel/docs/salience.md) what the table leaves.

`SALIENCE_POLICY` (`clockgrove-salience@2`) scores a perception:

| Term | Value |
|---|---|
| Event weight | `resource.consumed` 3; `resource.transferred`, `resource.offered`, `object.created`, `object.retired` 2; `containment.put`, `containment.removed`, `containment.transferred` 1; `social.told` and `social.taught` 4; other types 0 |
| Experienced arrival | `movement.completed` with a target weighs 2. The actor arrived at its empty food holder, or inside the protective cover of the shelter it sought during rain. |
| Participant bonus | +2 when the actor is the event's actor or direct target (reason `participant`, else `witness`) |
| Reduced detail | −1 at `reduced` |
| Detail `none` | Score 0, reason `unperceived` |
| Threshold | 4 |

The score never goes below 0. At or above the threshold, a perception forms a `direct` episode with
`direct-perception` acquisition, or a `hearsay` episode with `testimony` acquisition for
[Tell](../../packages/kernel/docs/tell.md). Model version is `none`. It asserts only what was perceived: time,
place and, at `full`, the event's actor and target. Changing any number is a new policy version;
version 2 added the empty-arrival weight. So an actor arriving at the empty holder it sought scores
4 and forms a `direct` episode with the holder, which contradicts its belief that the holder
relieves hunger ([evidence](../../packages/kernel/docs/beliefs.md#evidence)); a witness scores 2.

### The episode validator

`episodeRefusal` validates every episode in the transaction that writes it. A refusal throws
`EpisodeRefusedError`, and nothing commits:

| Code | When |
|---|---|
| `episode-perception-not-held` | A cited perception is not the actor's own `PerceptionRecorded`, or a `perception` source is not in `perceptionIds` |
| `episode-direct-unsupported` | A `direct` episode's provenance is not `direct-perception`/`direct`, or a cited perception is hearsay or inferred |
| `episode-assertion-unsupported` | A cited perception is of another event, an `event` source is not the episode's source event at a perceived revision, or its time, place or a participant appears in no cited perception. A perception at detail `none` supports nothing. |
| `episode-salience-unsupported` | Its salience differs from its policy's ([model scores](../../packages/kernel/docs/salience.md#the-episode)), or the score is below the threshold |
| `episode-malformed` | The body does not decode |

The generic cognitive append (`PostgreSqlCognitiveJournal.append`) refuses a version-2
`EpisodeRecorded` with code `episode-route`. Only `PostgreSqlPerceptionStore` writes episodes.

An episode of an experience the actor already remembers (same ID or same source event) writes
nothing. `PostgreSqlPerceptionStore.proposeEpisode` answers status `linked` with the first episode's
ID, whatever ID that one was recorded under.

### Rebuild

`rebuildActorCognition` (`packages/application/src/world-perception.ts`) replays live from birth,
or a branch suffix from its physical fork head, retaining pinned parent cognition. It answers
perceptions, episodes and policy-driven belief and relationship revisions, with `cognitionHash`:
the SHA-256 of the canonical `[eventId, payloadHash]` list. Compute it over the perceptions,
episodes and beliefs in stream order, then the relationship revisions in event-ID order. This lets
the same revisions hash identically when the live pass appends them by command and the rebuild
appends them by replay page. What consolidation revised is taken as recorded, not recomputed, after
the last perception its actor had by then, so later revisions build on it.

## BeliefRevised body (version 2)

| Member | Meaning |
|---|---|
| `beliefId` | `belief:` and the SHA-256 of canonical `[worldId, actorId, proposition]`. The same on every timeline. |
| `provenance` | Its sources are the cited episode's perception and event, then for a guess the revisions it came from |
| `proposition` | `{subject, relation, object}`; `relation` is `relieves-hunger`, `relieves-thirst`, `shelters`, [`is-at`](../../packages/kernel/docs/belief-acts.md) or a kind of [deed](../../packages/kernel/docs/deeds.md) |
| `deed` | Present exactly for a deed: [what its holder knows of it](../../packages/kernel/docs/deeds.md#the-belief) |
| `guess` | Present exactly for a [guess](../../packages/kernel/docs/guesses.md) (`inference`, `inferred`): `source` `guessed`, `ruleId`, and `from`, the `beliefId` and `revision` of each belief it came from |
| `confidence` | Integer basis points, 0 to 10000 |
| `status` | `active`, `weakened`, `contradicted`, `superseded` or `consolidated` |
| `revision` | Integer from 1 |
| `previousRevisionId` | `null` at revision 1, else the previous revision's event ID. A branch's first revision points at the parent's row it inherits. |
| `episodeId` | The episode that caused it |
| `evidence` | `supports` or `contradicts` |
| `simulationTime` | Revision time |
| `lastEvidence` | [Consolidation](consolidation.md#belief-maintenance-revisions) |

A revision's event ID is `belief-revision:` and the SHA-256 of canonical
`[beliefId, timelineId, revision]`. Folding the same evidence twice on one timeline gives the same
ID and writes nothing. Two worlds built from one pack give different belief IDs. Two timelines of
one world share a belief ID but differ in revision event IDs.

`decodeBeliefRevised` decodes it; a malformed body is refused as `cognitive-provenance-missing`.

### Recording revisions

After a command commits, the world's perception pass revises the beliefs its episodes bear on
(`reviseWorldBeliefs`, [beliefs](../../packages/kernel/docs/beliefs.md#the-fold)). It revises
against the latest stored revision of each belief; for a character with rules to guess by, of all
it believes. It writes the revisions, perceptions and episodes
in one transaction under one perception cursor. A failed pass writes none of them and leaves the
cursor in place.

The command gives the pass each episode's holder, read from the world just after the episode's
event. A recovery page replays to the cursor (`replayToSequence`), perceives the next page
(`perceiveWorldCognition`), then revises the same way. Only the journal rebuild folds with
`foldWorldCognition`.

The optional [belief-check shadow](decision-shadow.md#belief-checks) evaluates completed
observations after that commit. Model answers are operator evidence and have no effect on belief
revisions or the state hash.

The policy `cognitive_event_belief_reviser` admits a version-2 `BeliefRevised` row only from the
world's system principal `system:world:<world>`. The row must cite the allowed command that wrote
the source event. `cognitive_event_writer` admits no `BeliefRevised`. The generic append refuses one
with `BeliefRouteError` (code `belief-route`).

Each revision also moves its row in `clockgrove.actor_beliefs`: one row per actor and belief, with
its latest revision, event ID, confidence, status and payload. Its policies admit a row only beside
its own revision, in the same transaction, from the same principal. A trigger keeps the key fixed
and lets the revision only move forward. No row is deleted. Taking each belief's highest revision
from the journal rebuilds it.

### The search projection

Each version-2 belief revision or episode adds a private cognition row to
`clockgrove.cognitive_search`, scoped by tenant, world, timeline and actor.

- the source kind (`belief` or `episode`) and its ID;
- the revision (1 for an episode), event ID, epistemic label and actor sequence;
- the text, its byte length and its SHA-256 (checked by a CHECK);
- a full-text vector in which every run of non-letters and non-digits is a space.

`clockgrove.cognitive_search_text` renders the text from the payload alone:

- belief: `belief <subject> <relation> <object> (<status>, confidence <basis points>)`; one about a deed says who did what (`deedWords`);
- episode: `episode <source event type> <participants> in <space>`. Witnessed lights
  use `visitor.sense light`. Full sight records `lightAction`, target and any identified actor.
  When a resident switches a light on request, `actorId` identifies the resident and
  `lightActor` is `resident`. Other identified light actors are visitors.

`clockgrove.cognitive_search_journal` renders the rows of every such event recorded by
`system:world:<world>`; the pass and any rebuild insert from it. Writers must match the indexed event's transaction and fields. No row is
updated; [deleting media](player-media.md#deleting-it) removes its rows.

Readers need `private_cognition` or participation in a session addressing the actor.
`clockgrove.actor_memory_candidates(tenant, session, query)` searches the session actor's timeline
and ancestors through each fork's recorded actor head
(`clockgrove.actor_memory_scope`, [cognitiveHeads](timelines.md#the-manifest)). Sibling branches are excluded.
Lexical search keeps latest beliefs and accessible `direct` episodes. Semantic search additionally
admits accessible `social.told` hearsay, checking subject disclosure. Other hearsay stays excluded.

`clockgrove.actor_memory_matches` combines scope and lexeme predicates in one indexed WHERE clause.
It bypasses RLS, returning only event IDs. Candidates also search accessible memories among
up to 512 passages by direction, local way and name seen. For live labels and heard words,
`resident_recall` indexes the witness's recognized ids, specific labels and place with the
episode. It also indexes inaccessible episode ids at the sequence of each change.
Each live lookup takes up to 512 newest accessible postings. Stored lexical
matches remain searchable across the scoped history, including outside those windows. Keyed reads under RLS keep 20 matches,
preferring the participant, then the current place, then other matches. Talk keeps lexical and
relationship ranking for admission within each tier. It presents selected visitor episodes
newest first within their tier. Lexical scores remain `ts_rank` in millionths.

Encounter and game decisions use the same priority for perceived people, then a perceived
thing or local space, then other episodes. Current perceptions precede stored ones within
each tier. The decision keeps its existing entry and byte limits. Recall adds no evidence.

Recall renders the episode or belief from its scoped facts and visible pack names.
An identified visitor uses their player name as quoted data or their guest label.
Talk links a speaker to the admitted deed by its recorded doer and memory key.
The index supplies search, disclosure selectors and hashes only.
`clockgrove.actor_memory_recall` supplies the witness's perceptions: media words or
speech (with speaker), player names and ways JSON-quoted after a no-authority marker, and act descriptions.
A whisper only seen or reduced detail gives none. [Brought words](player-media.md#its-words)
stay erasable.

### Pass failure and timing

The physical world never waits on the pass: the command has committed before it starts.

- A failed pass logs `perception_pass_failed` and moves nothing.
- Each pass races `HINT_PASS_DEADLINE_MS` (30 s, `apps/runtime/src/cloudflare-entry.ts`). A pass
  still running then is abandoned and logged the same way.
- Decisions meanwhile read beliefs as last recorded.
- The next pass resumes from the cursor, one `REPLAY_PAGE` (2,000 events) at a time. It repeats at
  once while it moves the cursor and still trails, with no attempt cap.
- Each page's write is conditional on the cursor it read. An abandoned pass that finishes late and a
  newer pass record the gap once between them.

The native scenario parity (`apps/runtime/test/world-owner/native-parity.ts`,
`pnpm run verify:runtime-scenario-parity`) lets the pass settle after each command. It compares each
run that records beliefs with its pure-kernel reference: stored revisions, each routine decision's
choice and its learned refs. A learned episode ref is matched by source event type and time, because
the journal and the scenario engine assign event IDs differently.

On the native owner, `worldBeliefPolicy` (`apps/runtime/src/world-commands.ts`) resolves a world's
belief policy as `beliefPolicyOf` does in the scenario engine:

- A world with a perception policy learns under its `clockgrove.belief-policy` resource, or
  `DEFAULT_BELIEF_POLICY` (learning on) without one.
- `learning: "off"`, or an actor in `optOutActors`, keeps perceptions and episodes but records no
  revision and runs no learned read.
- A world with no perception policy records and reads no beliefs and runs no extra statement.

## RelationshipRevised body (version 1)

Relationships are directed subjective ties with a closed `RELATIONSHIP_TYPES` vocabulary. Objective
ties such as `parent-of` belong to the world graph.

| Member | Meaning |
|---|---|
| `relationshipId` | `relationship:` and the SHA-256 of canonical `[worldId, fromActorId, toActorId, type]`. The same on every timeline. |
| `provenance` | Owned by `fromActorId`. `evidence` and `death` cite the perception and source event. `decay` keeps the latest evidence sources with acquisition `consolidation`. `owner-death` cites the canonical death event alone with acquisition `consolidation`, without claiming a perception. |
| `fromActorId` | Who holds the feeling |
| `toActorId` | Whom it is about; never `fromActorId` |
| `type` | `trust`, `affection`, `familiarity` or `fear` |
| `magnitude` | Integer basis points, 0 to 10000. `fear` and `trust` are separate types, not signed values. |
| `revision` | Integer from 1 |
| `previousRevisionId` | `null` at revision 1, else the previous `relationship-revision:` event ID |
| `cause` | `evidence`, `decay`, `death` or `owner-death`. Only `evidence` creates a tie. |
| `evidence` | `{kind, perceptionId, sourceEventId}`. Kind is `presence` or `harm` for `evidence`, `death` for observed `lifecycle.died`. Null for `decay` and terminal `owner-death`. |
| `reinforcedAt` | Time of last reinforcement. `death` and `owner-death` preserve it and the magnitude. |
| `simulationTime` | When it was revised |

Event IDs prefix the SHA-256 of canonical `[relationshipId, timelineId, revision]` with
`relationship-revision:`. `decodeRelationshipRevised` refuses malformed bodies as
`cognitive-provenance-missing`. Ties grant no authorization. See the
[kernel policy](../../packages/kernel/docs/relationships.md) for death and decay.

### Recording relationships (issue 542)

`recordWorldPerceptions` records revisions and current rows in the same transaction as the
batch's perceptions. `cognitive_event_relationship_reviser` requires the world's system principal
and an allowed command in its world and timeline. Generic append returns `relationship-route`.
`clockgrove.actor_relationships` is keyed by tenant, timeline, actor and relationship. The row's
payload, revision, magnitude, type and target match its latest revision. The key is fixed,
revisions only move forward and rows are retained. Reads require `private_cognition` and
[space confinement](../adr/2026-12-13-space-confinement-of-private-actor-data.md).

The pass reads each actor's first 256 edges by ID plus edges touched by evidence, starting at the
last revision before the batch, following `previousRevisionId` back. Selected edges [decay](../world-and-play.md#time) through the end of the command or recovery
page. Untouched overflow edges keep their current revision. Redelivery records nothing.
`PostgreSqlPerceptionStore.actorRelationships` returns the first 256 edges without folding their
stream. Native parity compares revision values and IDs, with journal-derived evidence compared by
kind.

## ConsolidationRecorded body (version 1)

See the [consolidation event](consolidation.md#consolidationrecorded-body-version-1),
[episode accessibility](consolidation.md#episodeaccessibilitychanged-body-version-1), and
[maintenance revision](consolidation.md#belief-maintenance-revisions) contracts.

## Storage: the actor's cognitive stream

Cognitive events append only to the owning actor's stream, sequenced per actor (`actor_sequence`).
They never enter a partition's shared sequence (`clockgrove.journal_events`). So a principal without
`private_cognition` can replay the physical world with no hidden sequence gaps.

Each row carries its type, schema version, simulation time, class, payload and `sha256:` payload
hash. Rows are immutable: no update, delete or truncate.

- **Read.** RLS admits a reader through `runtime_can_access(tenant, privacy_class)` and the
  caller's [space reach](../adr/2026-12-13-space-confinement-of-private-actor-data.md), so the
  reader's ceiling must hold `private_cognition`. One exception: `clockgrove.activation_perceptions` gives the
  owner of an actor's activation policy four fields of each `PerceptionRecorded`: event ID,
  `actor_sequence`, `sourceEventType` and `detailLevel`
  ([proactive activation](conversation-fibers.md#proactive-activation)). A read returns at most
  `limit` (1 to 2,000) events after a given `actor_sequence`. A caller pages on from the last sequence read.
- **Write.** Each row records the writing principal (the session's own), its command and its authority
  decision. The insert policy requires that decision to allow the same world and timeline under a
  ceiling holding `private_cognition`.

## Refusals

A batch is checked whole before anything is written. The first refused event refuses the batch with
a `JournalDraftRefusedError` whose `reason` is:

| Code | When |
|---|---|
| `cognitive-privacy-class` | The class is not `private_cognition` |
| `cognitive-schema-version` | The schema version is not the type's one version |
| `cognitive-provenance-missing` | The subject member is missing, provenance is absent or malformed, or `ownerActorId` is not the event's actor |
| `cognitive-event-route` | A valid cognitive event is offered to the shared journal (`verifyJournalRequest`) |
| `unknown-event-type`, `unknown-event-version` | The type or version is not registered |
| `payload-not-json-stable`, `payload-hash-mismatch` | As for every journal draft |

The shared journal checks class and provenance before `cognitive-event-route`, so a mistake gets the
same code on either path. The database repeats the class and payload rules in a CHECK
(`clockgrove.cognitive_event_payload_valid`), so a direct insert is refused too.

## What a routine decision read

The kernel scores an actor's beliefs and memories as utility input. Its `DecisionTrace` names the
refs used (`beliefRefs`, `memoryRefs`) and stays in the `public_scene` command receipt. The values
read are private and stay out of it.

Each committed routine decision that read a belief or memory has one row in
`clockgrove.decision_cognition_reads`, class `private_cognition`:

- Key: the command and the decision's index among the command's retained routine drafts.
- Document: `routineCognitionReads` (`packages/application/src/decision-cognition-reads.ts`, kind
  `clockgrove.decision-cognition-reads`, version 1). It holds the actor, input revision, simulation
  time, and each ref with its kind, target, value and effective time. A ref the cognition does not
  hold has no target, value or effective time.
- `reads_hash`: the SHA-256 of its canonical bytes.
- The world owner writes it in the command's transaction. Rows are immutable.
- Read and write need `runtime_can_access(tenant, privacy_class)`. A write must name the session
  principal and the command's allowing decision.

### Learned beliefs at command start

In a world whose actors learn, a kernel command reads learned cognition once, after `begin_command`
takes the partition's locks. One statement reads, for each learning actor with a pending
`world.decision` schedule:

- held beliefs from `clockgrove.actor_beliefs` (`active`, `weakened` or `consolidated`, most confident first, then
  belief ID);
- accessible `direct` episodes with another participant, in episode ID order;
- at most 64 of each (`LEARNED_READ_LIMIT`).

`worldLearnedCognition` folds them into the kernel's `learnedCognition` input. The read record values
each `learned:<beliefId>@<revision>` or `learned:<episodeId>` ref
(`packages/persistence/src/postgres-world-command.ts`, `packages/application/src/world-command/run.ts`).

The pass runs after commit, so a decision may read a belief revision a later episode will revise.
Its record names the revision it read. A world with no projection rows reads nothing. A world with no
learning actors runs no extra statement. A row that does not decode, or a fold that refuses, leaves
that command's decisions with no learned cognition. The command still commits and the journal counts
`learned_read_failures` (`malformed-row` or `fold-refused`).

The physical replay reads no decision record and no cognition row. A principal without
`private_cognition` replays such a world to its live state hash.

### Following a decision back

`POST /v1/runtime/decision-cognition` follows one routine decision back to what its actor perceived.
`/v1/runtime/why`, `/v1/runtime/causal-chain` and their MCP tools never name a belief, episode or
perception, nor an act's `beliefRef`.

| Part | Contract |
|---|---|
| Request | `{ version: 1, tenantId, worldId, timelineId, spaceId, commandId, draftIndex }`, optional `page` (0-based, default 0). `runId` selects wake evaluations; `eventId`, an [act on a belief](../../packages/kernel/docs/belief-acts.md#why). |
| Authority | `runtime:world-inspect` and scope membership, else 403 `authorization_refused` with a `deny` audit row. Content needs `private_cognition` and is read under the caller's own RLS. |
| Chain | In read-record order, each `learned:<beliefId>@<revision>` ref starts a chain. Follow `previousRevisionId` back to revision 1. Each revision cites one `episode`, its `perceptions` and their `source` world events. Inaccessible episodes retain their original payload and perceptions with `accessibility: "inaccessible"`. |
| Revision fields | `ref`, `read`, `beliefId`, `revision`, `eventId`, `schemaVersion`, `previousRevisionId`, `payload`, `episode` |
| Pages | At most 64 revisions a page (`DECISION_COGNITION_PAGE_SIZE`), flattened belief by belief. `nextPage` is the successor or `null`; exhausted pages answer `revisions: []`. Policy pages additionally read sealed evaluations and bindings. |
| Answer | 200 `{ version: 1, status: "available", privacyClass: "private_cognition", commandId, draftIndex, objectId, page, pageSize, nextPage, revisions }`. [Policy provenance](learning.md#private-policy-provenance-inspection) adds optional `policy`; `runId` or `eventId` substitutes for command fields. Without `private_cognition`: 200 `{ version: 1, status: "withheld" }` and nothing read. |
| Visibility | The decision's timeline and each fork ancestor up to the actor's head in the fork manifest, never past the fork |
| Errors | 404 `decision_not_found` (nothing in scope); 500 `inspection_failed` (a named row missing, malformed or duplicated); 400 `invalid_inspection_request`; 401; 429 `inspection_rate_limited`; 503 `inspector_unavailable` |
| Audit | Under the inspector rate limit, one `inspector_accesses` row, subject `decision-cognition`, `entry_id` the JSON `[commandId, draftIndex]`, `runId` or `eventId`. Reason `served`, `not-found`, `failed` or `withheld`. |

## Telemetry

Logs, metrics and analytics name cognitive events by opaque IDs and safe categories only: type, class
and counts. Raw perception, memory, belief or source text is never logged.

## Before private arrival

A private start projects the installed opening's drafts into each recorded actor's
stream under the world's system principal and birth decision. The shared event
named by `opening:<worldId>:<eventId>` lives in the pack's opening record. Its
private name determines perception and episode identities. Beliefs and relationships
use the new world and timeline for their revision chains. Rebuild starts with the
same evidence before folding later physical events. The perception and rule cursors
start at the birth head with rule cooldowns and depth preserved. The visitor gains
no perception of the run.
