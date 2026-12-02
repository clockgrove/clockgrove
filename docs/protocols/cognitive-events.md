# Private cognitive events

**Status:** Wave 6 contract freeze (issue 483; Wave 6 §2 amendment, §3, §16, §19)  
**Package:** `@clockgrove/contracts` (`packages/contracts/src/cognitive-events.ts`)  
**Schema version:** 1 for `EvidenceReferenced` and `RelationshipRevised`; 2 for `PerceptionRecorded`, `EpisodeRecorded` and `BeliefRevised`  
**Privacy class:** `private_cognition`, the only class a cognitive event may carry

## Purpose and boundary

An actor's perceptions, episodes, the evidence it takes and its beliefs are private canonical cognition (Wave 6 §3.1). They are actor-relative, not world truth (§3.2): physical events establish world facts, and cognitive events establish only what one actor observed, remembers, took as evidence or believes.

This document freezes the contract that later Wave 6 Objectives build on (§16). It declares the event types, their schema version, their required provenance and their privacy class. Producing perceptions, episodes and beliefs is not part of it; that belongs to the perception, episode and belief Objectives (RW-0605, RW-0606).

## Event types

The journal's event registry (`JOURNAL_EVENT_REGISTRY`, `packages/application/src/event-registry.ts`) holds exactly these cognitive types, `EvidenceReferenced` and `RelationshipRevised` at schema version 1 and the others at 2:

| Type | Records | Subject member | Schema version | Privacy class |
|---|---|---|---|---|
| `PerceptionRecorded` | What the actor was able to observe, hear or receive | `perceptionId` | 2 | `private_cognition` |
| `EpisodeRecorded` | The actor's attributed memory of an experience | `episodeId` | 2 | `private_cognition` |
| `EvidenceReferenced` | A typed reference from a belief to the evidence it rests on | `evidenceId` | 1 | `private_cognition` |
| `BeliefRevised` | A revision of the actor's confidence or context for a proposition | `beliefId` | 2 | `private_cognition` |
| `RelationshipRevised` | A revision of one of the actor's subjective feelings toward another actor | `relationshipId` | 1 | `private_cognition` |

A payload carries `provenance` (below) and the type's subject member, a non-empty opaque ID. A producing Objective declares any further body members in a later schema version of its type; `PerceptionRecorded` version 2 was the first, `EpisodeRecorded` version 2 the second and `BeliefRevised` version 2 the third. `RelationshipRevised` (issue 541) is registered with its body at version 1. The registry pairs each type with its version, so an older reader refuses a newer version instead of misreading it.

`JOURNAL_EVENT_TYPES`, the list an actor may subscribe to, leaves the cognitive types out. Private cognition is never broadcast.

## Required provenance

`payload.provenance` is required on every cognitive event and has exactly these members:

| Member | Meaning |
|---|---|
| `ownerActorId` | The actor whose cognition this is. It equals the event's `actorId`. |
| `sources` | One or more `{kind, id, revision}`: the source journal event (`kind: "event"`) or perception (`kind: "perception"`) the event derives from, with the revision read (a non-negative integer) |
| `acquisition` | The acquisition method (Wave 6 §9): `direct-perception`, `testimony`, `teaching`, `demonstration`, `inference`, `document-tool`, `inherited-policy` or `consolidation` |
| `epistemic` | `direct`, `hearsay` or `inferred` |
| `policyVersion` | The version of the pure policy that admitted it |
| `modelVersion` | The version of the model that proposed it, or `none` for a deterministic step |

`decodeCognitiveProvenance` decodes it. `cognitiveEventProblem` names the first rule an event breaks.

## PerceptionRecorded body (version 2)

The payload has exactly these members, all JSON-stable:

| Member | Meaning |
|---|---|
| `perceptionId` | The subject, a non-empty opaque ID |
| `provenance` | As above |
| `sourceEventId` | The perceived journal event. It equals the `id` of a provenance source of kind `event`. |
| `sourceEventType` | The perceived event's type |
| `sourceRevision` | The world revision that event produced, a non-negative integer. It equals that source's `revision`. |
| `reasonCode` | The audience resolver's reason code, such as `space-contents`, `direct-target` or `inattentive` |
| `detailLevel` | `full`, `reduced` or `none` |
| `modality` | `sight`, `sound`, `smell`, `touch`, `social`, `system` or `interpreted` |
| `resolverVersion` | The resolver version, such as `clockgrove-audience-resolver@3` |
| `perceived` | Present exactly when `detailLevel` is not `none`: `simulationTime` (non-negative integer), `spaceId` and `regionIds`. At `full` it also carries `actorId` and `targetId`, each only when the event has one. At `reduced` both are absent. |

`decodePerceptionRecorded` decodes it, and a malformed version-2 body is refused as `cognitive-provenance-missing`. The world's own system principal records perceptions, and the episodes they form, after a world command commits; see the runtime runbook. Migration 0093 admits its `EpisodeRecorded` rows under the same rule as its perceptions.

## EpisodeRecorded body (version 2)

An episode is an actor's attributed memory of one experience, formed from the perceptions that matter. The payload has exactly these members:

| Member | Meaning |
|---|---|
| `episodeId` | The subject. An episode formed from a world event has ID `episode:` and the SHA-256 of the canonical `["episode", sourceEventId, actorId]`: one per actor and experience. |
| `provenance` | As above. It cites each perception (`kind: "perception"`) and the source event (`kind: "event"`). |
| `label` | The episode's epistemic label: `direct`, `hearsay` or `inferred` |
| `perceptionIds` | One or more of the actor's perceptions it rests on, each a provenance source of kind `perception` |
| `sourceEventId` | The experienced journal event, a provenance source of kind `event` |
| `sourceEventType` | Its type |
| `salience` | `policyVersion`, `score`, `threshold` and `reason` (`participant`, `witness` or `unperceived`) from the salience policy that admitted it |
| `simulationTime` | When it happened, a non-negative integer |
| `place` | `spaceId` and `regionIds` |
| `participants` | The objects it asserts took part: the event's actor and target, as perceived |

`decodeEpisodeRecorded` decodes it; a malformed version-2 body is refused as `cognitive-provenance-missing`.

### Formation and the salience policy

Episodes from structured world events form with no model call (`formEpisode`, `packages/application/src/world-episodes.ts`), in the same pure fold that produces the perceptions, so the live pass, gap recovery and a rebuild form the same episodes. The salience policy `clockgrove-salience@1` (`SALIENCE_POLICY`) scores a perception: its event type's weight (`resource.consumed` 3; `resource.transferred`, `resource.offered`, `object.created` and `object.retired` 2; `containment.*` 1; anything else 0), plus 2 when the actor is the event's actor or direct target (reason `participant`, else `witness`), less 1 at detail `reduced`. A perception at detail `none` scores 0 (reason `unperceived`). At or above the threshold, 4, the perception forms one `direct` episode (acquisition `direct-perception`, `policyVersion` the salience policy's, model version `none`) asserting only what it perceived: its time, place and, at `full`, the event's actor and target. Changing any number is a new policy version.

### The episode validator

Every episode is validated in the transaction that writes it, against the perceptions the store holds (`episodeRefusal`). A refusal throws `EpisodeRefusedError` with its typed code, and nothing is committed:

| Code | When |
|---|---|
| `episode-perception-not-held` | A cited perception is not a `PerceptionRecorded` of the episode's own actor, or a provenance source of kind `perception` is not one of its `perceptionIds` |
| `episode-direct-unsupported` | A `direct` episode's provenance is not `direct-perception`/`direct`, or a cited perception is hearsay or inferred |
| `episode-assertion-unsupported` | A cited perception is of another event (ID or type), an `event` source is not the episode's source event at a perceived revision, or its time, place (space or a region) or a participant appears in no cited perception; a perception at detail `none` supports nothing |
| `episode-salience-unsupported` | Its salience is not the one `SALIENCE_POLICY` gives its cited perceptions (policy version, threshold, score, reason), or that score is below the threshold |
| `episode-malformed` | The body does not decode |

A version-2 `EpisodeRecorded` offered to the generic cognitive append (`PostgreSqlCognitiveJournal.append`) is refused before any transaction with code `episode-route`: episodes are written only through `PostgreSqlPerceptionStore`, which validates and links them.

A valid episode of an experience the actor already remembers (the same ID, or the same source event) writes nothing: it is linked to the first, whose ID the proposal answers (`PostgreSqlPerceptionStore.proposeEpisode`, status `linked`). The lookup reads the episode's ID and the index `cognitive_events_episode_source` (the actor's episodes by source event), never the actor's whole stream.

### Rebuild

`rebuildActorCognition` (`packages/application/src/world-perception.ts`) replays a partition's journal from its birth through a sequence, such as the perception cursor, through the same fold, and answers one actor's perceptions, episodes and, given the world's belief policy, belief revisions in recorded order with `cognitionHash`, the SHA-256 of the canonical `[eventId, payloadHash]` list. It equals the hash of the actor's stored stream.

## BeliefRevised body (version 2)

A belief is what one actor holds about a proposition, at a confidence. Each `BeliefRevised` is one revision of it. The payload has exactly these members:

| Member | Meaning |
|---|---|
| `beliefId` | The subject: `belief:` and the SHA-256 of the canonical `[worldId, actorId, proposition]`. One per world, actor and proposition, the same on every timeline of the world. |
| `provenance` | As above. Its sources are the cited episode's own sources: its perception and its event. |
| `proposition` | `{subject, relation, object}`. `relation` is one of `relieves-hunger`, `relieves-thirst` or `shelters`. |
| `confidence` | An integer in basis points, from 0 to 10000 |
| `status` | `active`, `weakened`, `contradicted` or `superseded` |
| `revision` | The revision number, an integer from 1 |
| `previousRevisionId` | `null` at revision 1, else the previous revision's event ID, a `belief-revision:` ID: the row it was written as, on its own timeline, which for a branch's first revision is the parent's row it inherits |
| `episodeId` | The one episode that caused this revision |
| `evidence` | Whether that episode `supports` or `contradicts` the proposition |
| `simulationTime` | When it was revised, a non-negative integer |

A revision's event ID is `belief-revision:` and the SHA-256 of the canonical `[beliefId, timelineId, revision]`. So folding the same evidence a second time on the same timeline gives the same event ID, and writes nothing.

Both IDs derive from world-scoped inputs, as perception and episode IDs do (they hash their source event's ID). Two worlds in one tenant built from the same pack share actor and holder IDs but give different belief IDs, and two timelines of one world give the same belief ID and different revision event IDs. Each revision row is therefore unique under migration 0088's `(tenant_id, event_id)` key, with no key change.

`decodeBeliefRevised` decodes it; a malformed version-2 body is refused as `cognitive-provenance-missing`. Version-1 rows, which carry only `beliefId` and provenance, stay readable, as version-1 `PerceptionRecorded` rows did after migration 0091. They are never given to a decision.

### Recording revisions (issue 498)

The world's perception pass writes version-2 rows. After a command commits, the pass revises the beliefs its episodes bear on (`reviseWorldBeliefs`, [beliefs](../../packages/kernel/docs/beliefs.md#the-fold)) against the latest stored revision of each of those beliefs, one row per belief however old it is. It records the revisions with the batch's perceptions and episodes in one transaction, under the one perception cursor. A failed pass leaves all three unwritten and the cursor where it was. The command gives the pass its episodes with the holder each one is about, read from the world as it stood after the episode's event. A recovery page replays the world to the cursor (`replayToSequence`), perceives the gap's next page (`perceiveWorldCognition`), then revises against the stored latest revisions the same way (`reviseWorldBeliefs`), as the live batch does. Only the journal rebuild (`rebuildActorCognition`) folds with `foldWorldCognition`.

Migration 0095 admits a `BeliefRevised` row (version 2 only) under `cognitive_event_belief_reviser`, which follows 0091's perceiver policy. Its writer is the world's system principal `system:world:<world>`, as the session's own principal, citing the allowed command of that world and timeline that wrote the source event. `cognitive_event_writer` no longer admits any `BeliefRevised`, and the generic cognitive append refuses one before any transaction with `BeliefRouteError` (code `belief-route`).

Each revision also moves its belief's row in the current-belief projection `clockgrove.actor_beliefs`: one row per actor and belief, holding its latest revision, event ID, confidence, status and payload. Its policies admit a row only from the same principal and only beside its own revision, inserted by the same transaction, with the same revision and payload, and the confidence and status that payload holds. A trigger keeps the key fixed and lets the revision only move forward. No row is deleted. The projection can be rebuilt from the journal by taking each belief's highest revision. A version-1 row, and a world with no projection rows, mean no learned beliefs; nothing is backfilled.

### The search projection (issue 486)

The same pass also writes one row of the lexical search projection `clockgrove.cognitive_search` (migration 0098) for each version-2 `BeliefRevised` and `EpisodeRecorded` row it inserts, in the same transaction. A row is class `private_cognition` and is scoped by tenant, world, timeline and actor. It holds:

- the source kind (`belief` or `episode`) and its ID, the belief ID or the episode ID;
- the revision (1 for an episode), the event ID and the epistemic label;
- the text, its byte length and its SHA-256 (recomputed by a CHECK);
- a full-text vector of the text, in which every run of characters other than letters and digits reads as a space.

The text comes from the payload alone, through `clockgrove.cognitive_search_text`:

- a belief: `belief <subject> <relation> <object> (<status>, confidence <basis points>)`;
- an episode: `episode <source event type> <participants> in <space>`.

Each row also carries its event's actor sequence. The projection can therefore be rebuilt from the journal: `clockgrove.cognitive_search_journal` renders the rows of every such event recorded by `system:world:<world>`, and the migration's backfill, the cognition pass and any rebuild all insert from it. An event another principal recorded is never indexed. The writer policy admits a row only from `system:world:<world>`, and only beside the event it indexes, inserted by the same transaction, with exactly that event's actor sequence, kind, ID, revision, label and rendered text. No row is updated or deleted.

A reader holds a `private_cognition` ceiling, or participates in a session that addresses the actor, on the row's timeline or on a timeline forked from it. `clockgrove.actor_memory_candidates(tenant, session, query)` is the turn's search. Its scope is the session actor's own rows of its world, on the session's timeline and on its fork ancestry (`clockgrove.actor_memory_scope`). An ancestor's rows count only up to the cut its child's fork manifest recorded: the actor's head actor sequence in `cognitiveHeads` ([timelines](timelines.md#the-manifest)), or none when the manifest names no stream for the actor. So cognition the parent commits after the barrier is never read on the branch, and a sibling branch is never read at all. Within that scope, only a belief's latest revision and only `direct` episodes are kept.

`clockgrove.actor_memory_matches` applies the scope and the match against any lexeme of the query in one WHERE clause, over the lexeme index, with each later-revision test one indexed lookup, so a turn reads the actor's matching rows rather than its whole history. It reads past RLS, because RLS keeps the lexeme match out of an index scan, and returns event IDs only. The search then reads each match by its key as the caller, under RLS, and only then ranks them (`ts_rank`, in millionths), at most 20.

When the pass fails or hangs, the physical world goes on: the command has committed before the pass starts, and nothing it does waits on the pass. A failed pass is logged as `perception_pass_failed` and moves nothing. Each pass is raced against `HINT_PASS_DEADLINE_MS` (30 s, `recordPerceptionPass` in `apps/runtime/src/cloudflare-entry.ts`), as the sibling hint notifiers are. A pass still running at the deadline is abandoned and logged the same way, and the owner's next pass is free to start. Decisions meanwhile read the beliefs as last recorded. The next commit's pass resumes from the cursor and replays the gap one `REPLAY_PAGE` (2,000 events) at a time. It runs again at once while it moves the cursor and still trails, with no attempt cap. Because each page's write is conditional on the cursor it read, an abandoned pass that later finishes and a newer pass record the gap's revisions once between them, with the same IDs.

The native scenario parity (`apps/runtime/test/world-owner/native-parity.ts`, run by `pnpm run verify:runtime-scenario-parity` and, for `learned-snack-dish`, per PR) lets the owner's pass settle after each command before the next is sent, as the scenario engine settles cognition after each step. Each run whose pure reference (the same document run by the pure kernel with rules off) records beliefs is then compared with it on the stored revisions and on each routine decision's choice and learned refs. A summarised run, such as a long run, keeps only a count and digest of each list, so when a summarised reference records beliefs the parity runs it again in full recording to compare them. A learned episode ref is matched by its episode's source event type and time, because an episode ID derives from its source event's ID and the journal assigns event IDs differently from the scenario engine. A native world learns under its own belief policy and has no counterpart to a document's `learning: "off"`. So the parity runs such a document, such as a Wave 1 long run, on the pure side under the world's policy too, and both sides learn alike.

On the native owner a world's belief policy is resolved as the scenario engine resolves it (`beliefPolicyOf`; `worldBeliefPolicy` in `apps/runtime/src/world-commands.ts`). A world that declares a perception policy learns under its `clockgrove.belief-policy` resource, or under `DEFAULT_BELIEF_POLICY` (learning on) when it declares none; a belief policy that opts out (`learning: "off"`, or an actor in `optOutActors`) keeps that actor's perceptions and episodes but records no revision and runs no learned read. A world with no perception policy, such as the playground, has no perceptions or episodes to learn from: it records no belief, reads none and runs no extra statement per command.

## RelationshipRevised body (version 1)

A relationship is one actor's own, subjective feeling toward another actor, of one closed type: `trust`, `affection`, `familiarity` or `fear` (`RELATIONSHIP_TYPES`). A new type is a contract change. Objective ties that are facts of the world, such as `parent-of` or `member-of`, are graph edges projected from world events, not relationships. An edge runs one way: A's trust in B says nothing about B's trust in A. Each `RelationshipRevised` is one revision of one edge. The payload has exactly these members:

| Member | Meaning |
|---|---|
| `relationshipId` | The subject: `relationship:` and the SHA-256 of the canonical `[worldId, fromActorId, toActorId, type]`. One per world, ordered actor pair and type, the same on every timeline of the world; it never crosses worlds. |
| `provenance` | As above, owned by `fromActorId`. An `evidence` revision's sources are its perception and that perception's event; a `decay` revision keeps the sources of the edge's latest evidence, with acquisition `consolidation`. |
| `fromActorId` | The actor who holds the feeling, the provenance owner |
| `toActorId` | The actor it is about; never `fromActorId` |
| `type` | `trust`, `affection`, `familiarity` or `fear` |
| `magnitude` | An integer in basis points, from 0 to 10000. `fear` and `trust` are separate types, not signed values. |
| `revision` | The revision number, an integer from 1 |
| `previousRevisionId` | `null` at revision 1, else the previous revision's event ID, a `relationship-revision:` ID |
| `cause` | `evidence`, an experience of the owner's, or `decay`, a decay interval without one. Revision 1 is always `evidence`. |
| `evidence` | For `evidence`, `{kind, perceptionId, sourceEventId}`: `presence` or `harm`, the owner's own perception, and the event it perceived. Both are provenance sources. `null` for `decay`. |
| `reinforcedAt` | The simulation time of the edge's latest evidence: equal to `simulationTime` for `evidence`, earlier for `decay` |
| `simulationTime` | When it was revised, a non-negative integer |

A revision's event ID is `relationship-revision:` and the SHA-256 of the canonical `[relationshipId, timelineId, revision]`, as for beliefs. `decodeRelationshipRevised` decodes it; a malformed body is refused as `cognitive-provenance-missing`. The kernel's pure update policy is [relationships](../../packages/kernel/docs/relationships.md).

Relationships never grant authorization. They have no writer yet: both writers of `clockgrove.cognitive_events`, the generic cognitive append (`PostgreSqlCognitiveJournal.append`) and the perception pass (`PostgreSqlPerceptionStore.record`), refuse a `RelationshipRevised` before any transaction with `RelationshipRouteError` (code `relationship-route`). Migration 0088's `event_type` check does not admit the type either; the storage Objective's migration decides its writer and admits it.

## Storage: the actor's cognitive stream

Cognitive events append only to the owning actor's cognitive stream, `clockgrove.cognitive_events`, sequenced per actor (`actor_sequence`). They never enter a partition's shared journal sequence (`clockgrove.events`). A row there that a reader's ceiling hides would be a `sequence-gap` to that reader's replay. Keeping private cognition off that sequence lets a principal without `private_cognition` replay the physical world, and the journal debugger list it, without reading a cognitive row.

Each row carries its type, schema version, simulation time, class, payload and `sha256:` payload hash. Rows are immutable: no update, delete or truncate.

Reading and writing have different authority:

- **Read:** row-level security admits a reader only through `runtime_can_access(tenant, privacy_class)`, so only a principal of the tenant whose ceiling holds `private_cognition` reads any row. One exception reads less than a row: the definer function `clockgrove.activation_perceptions` (migration 0092) gives the member who owns an actor's activation policy, while that activation membership holds and whatever its ceiling, four fields of each of that actor's `PerceptionRecorded` events: its event ID (the perception ID), its `actor_sequence`, its `sourceEventType` and its `detailLevel`, the fields a `perception` activation configuration matches on ([conversation-fibers.md](conversation-fibers.md)). No other field, and no other cognitive event type, is read so. A read returns a bounded window of one actor's stream: the events after a given `actor_sequence`, at most a limit from 1 to 2,000, the journal debugger's fold cap. A caller pages on from the last sequence it read.
- **Write:** reading the class is not enough. Each row also records the writing principal, which must be the session's own, and the command and authority decision it belongs to. The insert policy admits the row only when that decision allowed the same world and timeline, and the ceiling it decided under holds `private_cognition`. So a cognitive event is always the effect of an authorized command on that world.

## Refusals

A batch is checked as a whole before anything is written. The first refused event refuses the batch, and nothing is committed. The refusal is a `JournalDraftRefusedError` whose `reason` is the typed code:

| Code | When |
|---|---|
| `cognitive-privacy-class` | The event's class is anything but `private_cognition` |
| `cognitive-provenance-missing` | The subject member is missing, provenance is absent or malformed, or `ownerActorId` is not the event's actor |
| `cognitive-event-route` | A valid cognitive event is offered to the shared journal (`verifyJournalRequest`): it appends only to a cognitive stream |
| `unknown-event-type`, `unknown-event-version` | The type or its version is not registered |
| `payload-not-json-stable`, `payload-hash-mismatch` | As for every journal draft |

The shared journal applies the class and provenance codes before `cognitive-event-route`, so the same mistake yields the same code on either path. The database repeats the class rule and the whole payload rule, as `clockgrove.cognitive_event_payload_valid` in a CHECK constraint, so a direct insert that bypasses the application is refused too. It checks the type's subject member, exactly the six provenance members, the owner, each source's `{kind, id, revision}`, the acquisition and epistemic lists, and non-empty policy and model versions.

## What a routine decision read

The routine decision keeps the Wave 1 seam: the kernel scores an actor's beliefs and memories (`state.scriptedCognition`) as utility input, and its `DecisionTrace` names the refs it used (`beliefRefs`, `memoryRefs`). The trace is unchanged and stays in the command receipt, which is `public_scene` evidence. The values read are private, so they are not added to it.

Each committed routine decision that read a belief or memory has one read record, `clockgrove.decision_cognition_reads` (migration 0090), class `private_cognition`. It is keyed by the command and the decision's position among the command's retained routine drafts, the index the causal inspector gives it. Its document (`routineCognitionReads`, `packages/application/src/decision-cognition-reads.ts`, kind `clockgrove.decision-cognition-reads`, version 1) holds the actor, the decision's input revision and simulation time, and each ref read with its kind, target, value and effective time. A ref the given cognition does not hold, which a kernel other than the Wave 1 one may name, is recorded by its ref and the kind the trace gives it, with no target, value or effective time. `reads_hash` is the SHA-256 of its canonical bytes. The world owner writes it in the command's transaction, so it commits with the receipt or not at all. Rows are immutable. Reading needs `runtime_can_access(tenant, privacy_class)`. Writing needs that too, and the row must name the session principal and the command's allowing authority decision, recorded by the same transaction.

### Learned beliefs at command start (issue 498)

In a world whose declared actors learn (a perception policy, and a belief policy with `learning` on for the actor), a kernel command reads its actors' learned cognition once, as recorded when it starts. After `begin_command` has taken the partition's locks, and under the world owner's ceiling, one statement reads, for each learning actor that holds a pending `world.decision` schedule, its held beliefs from `clockgrove.actor_beliefs` (`active` or `weakened`, most confident first, then belief ID) and its `direct` episodes that give it an entry (labelled `direct`, its own, with another participant; episode ID order), at most 64 of each (`LEARNED_READ_LIMIT`, the kernel's per-decision bound). The step folds them into the kernel's `learnedCognition` input with `worldLearnedCognition`, as the scenario engine does, and the read record values each `learned:<beliefId>@<revision>` or `learned:<episodeId>` ref from it (`packages/persistence/src/postgres-world-command.ts`, `packages/application/src/world-command.ts`).

The perception pass runs after commit, so a decision may read a belief that the pass has not yet revised from a later episode. Its record then names the earlier revision it read, and that is the revision its trace names; nothing waits for the pass. A world with no projection rows, or only version-1 `BeliefRevised` rows, reads no learned cognition. A world that declares no learning actors runs no extra statement. A failed learned read never stops the command: a learned row that does not decode, or a fold that refuses what was read, leaves that command's decisions with no learned cognition, the command commits, and the journal counts it as `learned_read_failures` (`malformed-row` or `fold-refused`). The socket scene and the physical replay read none of it.

The physical replay reduces journaled events. It reads no decision record and no cognition row, so a principal without `private_cognition` replays a world whose decisions read beliefs to its live state hash.

### Following a decision back (issue 499)

`POST /v1/runtime/decision-cognition` follows one routine decision back to what its actor perceived. It is its own route: `/v1/runtime/why`, `/v1/runtime/causal-chain` and the world MCP tools built on them (`event_why`, `causal_chain`) keep their shapes, and the public Why never names a belief, episode or perception.

- **Request.** `{ version: 1, tenantId, worldId, timelineId, spaceId, commandId, draftIndex }` and an optional `page` (0-based, default 0). `draftIndex` is the decision's position among the command's retained routine drafts, the key of its read record.
- **Authority.** `runtime:world-inspect` and membership of the scope, else 403 `authorization_refused` and a `deny` audit row. The grant stays read-only and implies no action. The content needs `private_cognition` in the ceiling, and is read under the caller's own authorization, so the tables' RLS holds it to that too.
- **The chain.** It starts from the decision's read record and each `learned:<beliefId>@<revision>` ref it names, in the record's order; scripted and memory refs start none. Each belief revision the decision read is followed by its earlier revisions down to revision 1 through `previousRevisionId`, so a contradiction shows as a later revision linked to the ones it revised, each with its own evidence, never as a replacement. Each revision (`ref`, `read`, `beliefId`, `revision`, `eventId`, `schemaVersion`, `previousRevisionId`, the full `payload`) carries the one `episode` that caused it (`episodeId`, `schemaVersion`, `simulationTime`, `payload`), the episode its `perceptions` (`perceptionId`, `schemaVersion`, `simulationTime`, `payload`) and each perception its `source` world event (`eventId`, `eventType` and `revision`, the world revision it was perceived at). Each revision names exactly one episode (the belief contract), so the chain is linear per belief.
- **Pages.** At most 64 revisions a page (`DECISION_COGNITION_PAGE_SIZE`, the decision-input bound): the walk is flattened, the read revision then the earlier ones, belief by belief. `nextPage` is the next page or `null`. A page past the last answers `revisions: []` and `nextPage: null`, not an error. One page is one transaction of five indexed statements: the read record by its key, the actor's visible timelines, the page's revisions (`cognitive_events_belief_history`), their episodes and their perceptions by event ID.
- **Answer.** 200 `{ version: 1, status: "available", privacyClass: "private_cognition", commandId, draftIndex, objectId, page, pageSize, nextPage, revisions }`. Without `private_cognition`: 200 `{ version: 1, status: "withheld" }`, with no ID, payload or count, and nothing read. A decision with no read record in the scope (unknown, another scope's, or one that read no cognition) answers 404 `decision_not_found`; a revision, episode or perception the chain names that is missing or malformed answers 500 `inspection_failed`. Rows are read where the decision's actor sees them: all of the decision's timeline and each fork ancestor up to the cut its child's fork manifest recorded (the actor's head in `cognitiveHeads`), so a branch decision walks back into the revisions its branch inherits and never past the fork. Two visible rows of one revision answer 500 `inspection_failed`. Other codes are the causal inspector's (400 `invalid_inspection_request`, 401, 429 `inspection_rate_limited`, 503 `inspector_unavailable`).
- **Audit and limit.** Each authorized access, withheld ones included, is admitted under the inspector rate limit and writes one `inspector_accesses` row, subject `decision-cognition` (migration 0101), `entry_id` the JSON `[commandId, draftIndex]`, as the causal inspector does (`docs/runbooks/runtime.md`). Its reason is `served`, `not-found` or `failed` as the causal inspector's, or `withheld` for an access answered `withheld`, so the audit tells a refused disclosure from a served chain whatever the ceiling later becomes.

## Telemetry

Logs, metrics and product analytics name cognitive events by opaque IDs and safe categories only: type, class and counts. Raw perception, memory, belief or source text is never interpolated (Wave 6 §19).
