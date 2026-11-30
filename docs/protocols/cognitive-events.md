# Private cognitive events

**Status:** Wave 6 contract freeze (issue 483; Wave 6 §2 amendment, §3, §16, §19)  
**Package:** `@clockgrove/contracts` (`packages/contracts/src/cognitive-events.ts`)  
**Schema version:** 1 for every cognitive event type except `PerceptionRecorded`, which is 2  
**Privacy class:** `private_cognition`, the only class a cognitive event may carry

## Purpose and boundary

An actor's perceptions, episodes, the evidence it takes and its beliefs are private canonical cognition (Wave 6 §3.1). They are actor-relative, not world truth (§3.2): physical events establish world facts, and cognitive events establish only what one actor observed, remembers, took as evidence or believes.

This document freezes the contract that later Wave 6 Objectives build on (§16). It declares the event types, their schema version, their required provenance and their privacy class. Producing perceptions, episodes and beliefs is not part of it; that belongs to the perception, episode and belief Objectives (RW-0605, RW-0606).

## Event types

The journal's event registry (`JOURNAL_EVENT_REGISTRY`, `packages/application/src/event-registry.ts`) holds exactly these cognitive types, each at schema version 1 except `PerceptionRecorded`, which is at 2:

| Type | Records | Subject member | Schema version | Privacy class |
|---|---|---|---|---|
| `PerceptionRecorded` | What the actor was able to observe, hear or receive | `perceptionId` | 2 | `private_cognition` |
| `EpisodeRecorded` | The actor's attributed memory of an experience | `episodeId` | 1 | `private_cognition` |
| `EvidenceReferenced` | A typed reference from a belief to the evidence it rests on | `evidenceId` | 1 | `private_cognition` |
| `BeliefRevised` | A revision of the actor's confidence or context for a proposition | `beliefId` | 1 | `private_cognition` |

A payload carries `provenance` (below) and the type's subject member, a non-empty opaque ID. A producing Objective declares any further body members in a later schema version of its type; `PerceptionRecorded` version 2 is the first. The registry pairs each type with its version, so an older reader refuses a newer version instead of misreading it.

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

`decodePerceptionRecorded` decodes it, and a malformed version-2 body is refused as `cognitive-provenance-missing`. The world's own system principal records perceptions after a world command commits; see the runtime runbook.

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

The physical replay reduces journaled events. It reads no decision record and no cognition row, so a principal without `private_cognition` replays a world whose decisions read beliefs to its live state hash.

## Telemetry

Logs, metrics and product analytics name cognitive events by opaque IDs and safe categories only: type, class and counts. Raw perception, memory, belief or source text is never interpolated (Wave 6 §19).
