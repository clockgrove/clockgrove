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
| `EpisodeRecorded` | The actor's attributed memory of one experience | `episodeId` | 2 |
| `EvidenceReferenced` | A reference from a belief to its evidence | `evidenceId` | 1 |
| `BeliefRevised` | A revision of the actor's confidence in a proposition | `beliefId` | 2 |
| `RelationshipRevised` | A revision of the actor's feeling toward another actor | `relationshipId` | 1 |
| `ConsolidationRecorded` | One committed consolidation job of the actor | `consolidationId` | 1 |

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
| `sourceEventId` | The perceived journal event; equals the `id` of an `event` source |
| `sourceEventType` | That event's type |
| `sourceRevision` | The world revision the event produced; equals that source's `revision` |
| `reasonCode` | The audience resolver's reason, such as `space-contents`, `direct-target` or `inattentive` |
| `detailLevel` | `full`, `reduced` or `none` |
| `modality` | `sight`, `sound`, `smell`, `touch`, `social`, `system` or `interpreted` |
| `resolverVersion` | The resolver version, such as `clockgrove-audience-resolver@3` |
| `perceived` | Present unless `detailLevel` is `none`: `simulationTime`, `spaceId` and `regionIds`. At `full` it also carries `actorId` and `targetId` when the event has them. |

`decodePerceptionRecorded` decodes it. A malformed body is refused as `cognitive-provenance-missing`.
The world's system principal records perceptions, and the episodes they form, after a world command
commits ([runtime runbook](../runbooks/runtime.md)).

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

`formEpisode` (`packages/kernel/src/cognition/episodes.ts`) forms episodes with no model call, in the
same pure fold that produces perceptions. The live pass, gap recovery and a rebuild therefore form
the same episodes.

`SALIENCE_POLICY` (`clockgrove-salience@2`) scores a perception:

| Term | Value |
|---|---|
| Event weight | `resource.consumed` 3; `resource.transferred`, `resource.offered`, `object.created`, `object.retired` 2; `containment.put`, `containment.removed`, `containment.transferred` 1; other types 0 |
| Empty arrival | `movement.completed` perceived with a target weighs 2 instead: the perception pass names as its target the empty, active food holder the arriving actor's `seek-food` names, at the actor's coordinates in its space and frame |
| Participant bonus | +2 when the actor is the event's actor or direct target (reason `participant`, else `witness`) |
| Reduced detail | −1 at `reduced` |
| Detail `none` | Score 0, reason `unperceived` |
| Threshold | 4 |

The score never goes below 0. At or above the threshold, the perception forms one `direct` episode
(acquisition `direct-perception`, model version `none`). It asserts only what was perceived: time,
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
| `episode-salience-unsupported` | Its salience differs from what `SALIENCE_POLICY` gives its perceptions, or the score is below the threshold |
| `episode-malformed` | The body does not decode |

The generic cognitive append (`PostgreSqlCognitiveJournal.append`) refuses a version-2
`EpisodeRecorded` with code `episode-route`. Only `PostgreSqlPerceptionStore` writes episodes.

An episode of an experience the actor already remembers (same ID or same source event) writes
nothing. `PostgreSqlPerceptionStore.proposeEpisode` answers status `linked` with the first episode's
ID. The lookup uses the index `cognitive_events_episode_source`, never the actor's whole stream.

### Rebuild

`rebuildActorCognition` (`packages/application/src/world-perception.ts`) replays a partition's
journal from birth through a sequence with the same fold. It answers one actor's perceptions,
episodes and, given the world's policies, belief and relationship revisions, with `cognitionHash`:
the SHA-256 of the canonical `[eventId, payloadHash]` list. Compute it over the perceptions,
episodes and beliefs in stream order, then the relationship revisions in event-ID order. This lets
the same revisions hash identically when the live pass appends them by command and the rebuild
appends them by replay page.

## BeliefRevised body (version 2)

Each `BeliefRevised` is one revision of what an actor holds about a proposition.

| Member | Meaning |
|---|---|
| `beliefId` | `belief:` and the SHA-256 of canonical `[worldId, actorId, proposition]`. The same on every timeline of the world. |
| `provenance` | Its sources are the cited episode's perception and event |
| `proposition` | `{subject, relation, object}`; `relation` is `relieves-hunger`, `relieves-thirst` or `shelters` |
| `confidence` | Integer basis points, 0 to 10000 |
| `status` | `active`, `weakened`, `contradicted` or `superseded` |
| `revision` | Integer from 1 |
| `previousRevisionId` | `null` at revision 1, else the previous revision's event ID. A branch's first revision points at the parent's row it inherits. |
| `episodeId` | The one episode that caused this revision |
| `evidence` | `supports` or `contradicts` |
| `simulationTime` | When it was revised |

A revision's event ID is `belief-revision:` and the SHA-256 of canonical
`[beliefId, timelineId, revision]`. Folding the same evidence twice on one timeline gives the same
ID and writes nothing. Two worlds built from one pack give different belief IDs. Two timelines of
one world share a belief ID but differ in revision event IDs.

`decodeBeliefRevised` decodes it; a malformed body is refused as `cognitive-provenance-missing`.

### Recording revisions

After a command commits, the world's perception pass revises the beliefs its episodes bear on
(`reviseWorldBeliefs`, [beliefs](../../packages/kernel/docs/beliefs.md#the-fold)). It revises
against the latest stored revision of each belief. It writes the revisions, perceptions and episodes
in one transaction under one perception cursor. A failed pass writes none of them and leaves the
cursor in place.

The command gives the pass each episode's holder, read from the world just after the episode's
event. A recovery page replays to the cursor (`replayToSequence`), perceives the next page
(`perceiveWorldCognition`), then revises the same way. Only the journal rebuild folds with
`foldWorldCognition`.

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

The same pass writes one `clockgrove.cognitive_search` row for each version-2 `BeliefRevised` and
`EpisodeRecorded` it inserts. A row is class `private_cognition`, scoped by tenant, world, timeline
and actor. It holds:

- the source kind (`belief` or `episode`) and its ID;
- the revision (1 for an episode), event ID, epistemic label and actor sequence;
- the text, its byte length and its SHA-256 (checked by a CHECK);
- a full-text vector in which every run of non-letters and non-digits is a space.

`clockgrove.cognitive_search_text` renders the text from the payload alone:

- belief: `belief <subject> <relation> <object> (<status>, confidence <basis points>)`;
- episode: `episode <source event type> <participants> in <space>`.

`clockgrove.cognitive_search_journal` renders the rows of every such event recorded by
`system:world:<world>`; the pass and any rebuild insert from it. The writer policy admits a row only
beside the event it indexes, in the same transaction, with exactly that event's fields. No row is
updated or deleted.

A reader needs a `private_cognition` ceiling, or participation in a session that addresses the actor.
`clockgrove.actor_memory_candidates(tenant, session, query)` is a turn's search. Its scope
(`clockgrove.actor_memory_scope`) is the session actor's own rows on the session's timeline and its
fork ancestry. An ancestor's rows count only up to the actor's head in the child's fork manifest
(`cognitiveHeads`, [timelines](timelines.md#the-manifest)). A sibling branch is never read. Only a
belief's latest revision and only `direct` episodes are kept.

`clockgrove.actor_memory_matches` applies the scope and the lexeme match in one indexed WHERE clause.
It reads past RLS and returns event IDs only. The search then reads each match by key under RLS and
ranks them (`ts_rank`, in millionths), at most 20.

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

A relationship is one actor's subjective feeling toward another, of one closed type
(`RELATIONSHIP_TYPES`): `trust`, `affection`, `familiarity` or `fear`. A new type is a contract
change. Objective ties such as `parent-of` are graph edges, not relationships. An edge runs one way.

| Member | Meaning |
|---|---|
| `relationshipId` | `relationship:` and the SHA-256 of canonical `[worldId, fromActorId, toActorId, type]`. The same on every timeline of the world. |
| `provenance` | Owned by `fromActorId`. An `evidence` revision cites its perception and that perception's event; a `decay` revision keeps the latest evidence's sources, with acquisition `consolidation`. |
| `fromActorId` | Who holds the feeling |
| `toActorId` | Whom it is about; never `fromActorId` |
| `type` | `trust`, `affection`, `familiarity` or `fear` |
| `magnitude` | Integer basis points, 0 to 10000. `fear` and `trust` are separate types, not signed values. |
| `revision` | Integer from 1 |
| `previousRevisionId` | `null` at revision 1, else the previous `relationship-revision:` event ID |
| `cause` | `evidence` (an experience) or `decay` (an interval without one). Revision 1 is always `evidence`. |
| `evidence` | For `evidence`: `{kind, perceptionId, sourceEventId}`, kind `presence` or `harm`; both IDs are provenance sources. `null` for `decay`. |
| `reinforcedAt` | Simulation time of the latest evidence: equal to `simulationTime` for `evidence`, earlier for `decay` |
| `simulationTime` | When it was revised |

A revision's event ID is `relationship-revision:` and the SHA-256 of canonical
`[relationshipId, timelineId, revision]`. `decodeRelationshipRevised` decodes it; a malformed body is
refused as `cognitive-provenance-missing`. The kernel's update policy is in
[relationships](../../packages/kernel/docs/relationships.md).

Relationships never grant authorization.

### Recording relationships (issue 542)

The world's post-commit perception pass revises relationships as `system:world:<world>`, under the
perception cursor, in the transaction that records the batch's perceptions (`recordWorldPerceptions`).
Nobody else writes them:

- `cognitive_event_relationship_reviser` (`db/schema/08_cognition.sql`) admits a version-1
  `RelationshipRevised` only from the row's world's system principal, citing an allowed command of
  its world and timeline. `cognitive_event_writer` admits none; the generic append refuses one with
  `RelationshipRouteError` (`relationship-route`).
- `clockgrove.actor_relationships` holds each actor's current revision per relationship, keyed
  `(tenant_id, timeline_id, actor_id, relationship_id)`, written only by that principal beside its
  own revision from the same transaction, with equal payload, revision, magnitude, type and target.
  The key is fixed, the revision only moves forward and rows are never deleted, so a row equals its
  edge's latest revision.
- Reads are world-scoped: beside a `private_cognition` ceiling, the reader is the world's system
  principal or an unrevoked member of its world (`runtime_world_cognition_reader`). Other event
  types read as before.

Before locking the cursor, the pass reads each declared actor's first 256 held edges by
relationship ID, plus every edge the batch's evidence touches. For each selected edge it reads
history from the last revision before the batch. It runs `reviseWorldRelationships`, decaying the
selected edges through the end of the command or recovery page. An edge outside the first 256
keeps its current revision until it receives new evidence. A redelivered or reordered perception
makes nothing, and a batch recorded again inserts nothing.

`PostgreSqlPerceptionStore.actorRelationships` reads an actor's first 256 relationships by ID
without folding its stream. `worldRelationshipPolicy` resolves the policy as the scenario engine
does: on by default, off when the world opts out, none without a perception policy. Native parity
compares revisions on every value and ID except the evidence's journal-derived IDs.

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
append, which refuses it with `BeliefRouteError`. The job contract is in
[consolidation](consolidation.md).

## Storage: the actor's cognitive stream

Cognitive events append only to the owning actor's stream, sequenced per actor (`actor_sequence`).
They never enter a partition's shared sequence (`clockgrove.events`). So a principal without
`private_cognition` can replay the physical world with no hidden sequence gaps.

Each row carries its type, schema version, simulation time, class, payload and `sha256:` payload
hash. Rows are immutable: no update, delete or truncate.

- **Read.** RLS admits a reader through `runtime_can_access(tenant, privacy_class)`, so the reader's
  ceiling must hold `private_cognition`. One exception: `clockgrove.activation_perceptions` gives the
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

- held beliefs from `clockgrove.actor_beliefs` (`active` or `weakened`, most confident first, then
  belief ID);
- `direct` episodes with another participant, in episode ID order;
- at most 64 of each (`LEARNED_READ_LIMIT`).

`worldLearnedCognition` folds them into the kernel's `learnedCognition` input. The read record values
each `learned:<beliefId>@<revision>` or `learned:<episodeId>` ref
(`packages/persistence/src/postgres-world-command.ts`, `packages/application/src/world-command.ts`).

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
perception.

| Part | Contract |
|---|---|
| Request | `{ version: 1, tenantId, worldId, timelineId, spaceId, commandId, draftIndex }`, optional `page` (0-based, default 0) |
| Authority | `runtime:world-inspect` and scope membership, else 403 `authorization_refused` with a `deny` audit row. Content needs `private_cognition` and is read under the caller's own RLS. |
| Chain | From the read record's `learned:<beliefId>@<revision>` refs, in record order; other refs start none. Each revision is followed back to revision 1 through `previousRevisionId`. Each revision carries its one `episode`, the episode its `perceptions`, each perception its `source` world event. A contradiction shows as a later revision linked to earlier ones. |
| Revision fields | `ref`, `read`, `beliefId`, `revision`, `eventId`, `schemaVersion`, `previousRevisionId`, `payload`, `episode` |
| Pages | At most 64 revisions a page (`DECISION_COGNITION_PAGE_SIZE`), flattened belief by belief. `nextPage` is the next page or `null`. A page past the end answers `revisions: []`. One page is one transaction of five indexed statements. |
| Answer | 200 `{ version: 1, status: "available", privacyClass: "private_cognition", commandId, draftIndex, objectId, page, pageSize, nextPage, revisions }`. Without `private_cognition`: 200 `{ version: 1, status: "withheld" }` and nothing read. |
| Visibility | The decision's timeline and each fork ancestor up to the actor's head in the fork manifest, never past the fork |
| Errors | 404 `decision_not_found` (no read record in scope); 500 `inspection_failed` (a named row missing, malformed or duplicated); 400 `invalid_inspection_request`; 401; 429 `inspection_rate_limited`; 503 `inspector_unavailable` |
| Audit | Under the inspector rate limit, one `inspector_accesses` row, subject `decision-cognition`, `entry_id` the JSON `[commandId, draftIndex]`. Reason `served`, `not-found`, `failed` or `withheld`. |

## Telemetry

Logs, metrics and analytics name cognitive events by opaque IDs and safe categories only: type, class
and counts. Raw perception, memory, belief or source text is never logged.
