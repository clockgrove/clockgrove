# Relationship update policy (issue 541)

`packages/kernel/src/cognition/relationships.ts` turns an actor's own perceptions of other actors
into revisions of its relationships toward them. Every function is pure: no model call, no clock, no
entropy. Each revision's provenance records `modelVersion` `none`.

## What a relationship is

A relationship is one actor's own, subjective feeling toward another actor, of one closed type:
`trust`, `affection`, `familiarity` or `fear` (`RELATIONSHIP_TYPES`, a contract change to extend).
Objective ties that are facts of the world, such as `parent-of` or `member-of`, are graph edges
projected from world events, not relationships. An edge runs one way: Alice's trust in Bob is
revised only from Alice's experience, and says nothing about Bob's trust in Alice. Its magnitude is
an integer in basis points, 0 to 10000; `fear` and `trust` are separate types, not one signed value.
The body is `RelationshipRevised` version 1
([cognitive events](../../../docs/protocols/cognitive-events.md#relationshiprevised-body-version-1)).

## IDs and scope

An edge's ID is `relationship:` plus the SHA-256 of the canonical `[worldId, fromActorId, toActorId,
type]` (`relationshipIdOf`): one per world, ordered pair and type, the same on every timeline of the
world, never shared across worlds. A revision's event ID is `relationship-revision:` plus the SHA-256
of the canonical `[relationshipId, timelineId, revision]` (`relationshipRevisionId`), so a second fold
of the same evidence on the same timeline gives the same ID. `previousRevisionId` is the previous
revision's event ID on the timeline its row was written on, or `null` at revision 1. A fold runs in
one `RelationshipScope`, `{worldId, timelineId}`.

## The policy resource

A world pack may install one `clockgrove.relationship-policy` resource (schema version 1) with
exactly these members:

| Member | Meaning |
| --- | --- |
| `type`, `schemaVersion` | `clockgrove.relationship-policy`, `1` |
| `relationships` | `on` or `off` for the whole world |
| `optOutActors` | unique, sorted actor ids that hold no relationships |
| `decayIntervalMs` | simulation milliseconds per decay step, a positive integer |
| `types` | exactly the four types, each exactly `{cap, decay}`: the highest magnitude, and what one decay step removes; integers 0 to 10000 |
| `evidence` | exactly `presence` and `harm`, each exactly the four types: the signed change one such experience makes, integers -10000 to 10000 |

`decodeRelationshipPolicy(value, policyVersion)` throws a `RelationshipPolicyError` (a `RangeError`
with a `path`, such as `policy.types.trust.cap`) on any breach. `relationshipPolicyOf(installed,
recordedVersion?)` behaves as `beliefPolicyOf`: the one installed policy, versioned `<id>@<version>`;
a second throws; none gives `DEFAULT_RELATIONSHIP_POLICY`, decoded from
`DEFAULT_RELATIONSHIP_POLICY_RESOURCE` at version `clockgrove.default-relationship-policy@1`.
Relationships are on by default; a world opts out with `relationships` `off`, an actor through
`optOutActors`. `relationshipsOn(policy, actorId)` is true when both allow it.

The default numbers are decisions:

- `presence` `familiarity` +500: twenty harmless arrivals bring a stranger to full familiarity.
- `presence` `trust` +100: trust grows slowly, a hundred arrivals to full trust.
- `harm` `trust` -2500: one harm undoes twenty-five arrivals' trust.
- `harm` `fear` +1500: one harm is felt at once, and seven make fear full.
- `decayIntervalMs` 604800000: an edge decays once per simulated week without evidence.
- `decay`: `fear` 500 fades fastest, `familiarity` 250 next, `trust` and `affection` 100 slowest.
- Every `cap` is 10000.
- `affection` has no evidence yet: every evidence weight for it is 0, so it never forms.

## Evidence

`relationshipEvidence(perception, seekingFood)` reads one of the owner's own `PerceptionRecorded`
bodies, with `seekingFood` null when the owner is seeking no food. It is evidence only at `full` detail, with a perceived actor who is not the owner:

- `presence`: the perceived event is `movement.completed`: the other actor arrived in view.
- `harm`: the perceived event is `resource.consumed` of the holder the owner is seeking food at,
  `seekingFood`, the target of the owner's `seek-food` selected action in the state after the event:
  the other actor ate the owner's meal.

Anything else is no evidence. The evidence names the other actor (`toActorId`), cites the perception
and its event, both provenance sources at the perception's source revision, and takes the perceived
time.

Evidence is the owner's own full-detail perception, not an `EpisodeRecorded`. The salience policy
(`episodes.ts`, `SALIENCE_POLICY`) forms no episode for a witness of movement (weight 0) or of
another's meal (weight 3, below the threshold 4). Raising those weights would add learned memory
entries that change routine decisions, which this policy must not do.

## Revisions

`reviseRelationship(history, evidence, type, policy, scope)` gives the next `RelationshipRevised`
draft (schema version 1, class `private_cognition`, payload hash `sha256:` of its canonical bytes)
or nothing. `history` is the edge's latest revisions visible on the fold's timeline, ascending and
contiguous, each `{timelineId, payload}`, validated as for beliefs: else a `RangeError`.

- Relationships off for the owner, or a type the evidence kind gives 0: nothing.
- Evidence older than the edge's latest revision: nothing. It was folded before that revision, or
  arrives out of order; either way a second fold of the same evidence is a no-op, even when the
  latest revision is a decay that cites no perception.
- Evidence at the latest revision's time or later: `history` must reach back to revision 1 or to a
  revision before the evidence's time, so every revision that could cite the perception is in it;
  else a `RangeError`. A perception `history` already cites gives nothing.
- A negative change with no history: nothing. An edge is never weakened into existence.
- Otherwise the magnitude is the previous one (0 without history) plus the change, between 0 and the
  type's `cap`. A revision is still made when the cap leaves the magnitude unchanged: it is
  reinforcing evidence, and it restarts the decay clock.

An evidence revision has cause `evidence`, cites `{kind, perceptionId, sourceEventId}`, and its
`reinforcedAt` and `simulationTime` are the perceived time. Its provenance is owned by the owner,
with the evidence's sources, `acquisition` `direct-perception`, `epistemic` `direct` and the policy's
version. Earlier revisions are never changed.

## Decay

`decayRelationship(history, until, policy, scope)` decays in simulation time, never wall time. From
the edge's latest revision `L`, while `L`'s magnitude is above 0 and `L.simulationTime +
decayIntervalMs` is at or before `until`, it makes a `decay` revision at that time, removing the
type's `decay` (at least 0), with no evidence, `L`'s `reinforcedAt`, and `L`'s provenance with
`acquisition` `consolidation` and the current policy version; that revision becomes `L`. Nothing for
an empty history (decay never forms an edge), relationships off for the owner, or a type whose
`decay` is 0.

## The fold

`reviseWorldRelationships(perceived, {policy, scope, history, decayUntil, decayCommandId})`
(`fold.ts`) needs no world state. For each `PerceptionRecorded` in order it reads the evidence, with
the `seekingFood` the entry carries; an entry without one is refused with a `RangeError`, since no
harm could be read from it. For each type the evidence kind changes, in `RELATIONSHIP_TYPES` order,
the edge first decays up to the evidence's time (a decay due at exactly that time comes first), then
is revised. At the end every known edge, from `history` or made here, decays up to `decayUntil`, in
relationship ID order. `history` and the revisions made earlier in the call are each edge's history.

It returns `{commandId, draft}` pairs, the shape of every other cognitive draft the fold records, so
a writer stores each under its command. An evidence revision, and any decay its edge makes up to the
evidence's time, belongs to the command that wrote the perceived event. The end-of-fold decay
revisions belong to `decayCommandId`, the command that brought the timeline to `decayUntil`.

The perceptions come from `perceiveWorldCognition(stateBefore, events, perception, {seekingFood:
true})`: with the option each perception carries `seekingFood`, the target of its observer's
`seek-food` selected action in the state after its event, or null. A caller that reads stored
history between perceiving and revising uses this two-step path; it gives exactly what the one-step
`foldWorldCognition(stateBefore, events, perception, beliefs, relationships?)` gives. That returns its
perceptions, belief revisions and state as before, and `relationships`, the pairs
`reviseWorldRelationships` gives, empty without the argument. Without the option or the argument,
neither adds `seekingFood`, so their output is unchanged. No decision, scorer or `DecisionTrace` reads
a relationship.

## Replay, authorization and storage

A replay passes the relationship-policy version its journal recorded: `null` (a journal recorded
before #541) or `none` replays under `UNRECORDED_RELATIONSHIP_POLICY`, with relationships off; any
other version must name the world's policy, else `RelationshipPolicyError` at `recordedVersion`.

Relationships never grant authorization: no authority decision reads one.

Relationships have no writer yet. The storage Objective decides it; until then both writers of
`clockgrove.cognitive_events`, the generic cognitive append and the perception pass
(`PostgreSqlPerceptionStore.record`), refuse a `RelationshipRevised` with `RelationshipRouteError`
before any transaction.
