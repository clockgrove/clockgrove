# Relationship update policy

`packages/kernel/src/cognition/relationships.ts` purely revises directed relationships from
perception. Every revision records `modelVersion` `none`.

[word-budget]: # (16)

## What a relationship is

- One actor's subjective feeling toward another, of one closed type: `trust`, `affection`,
  `familiarity` or `fear` (`RELATIONSHIP_TYPES`). Adding a type is a contract change.
- Objective ties such as `parent-of` or `member-of` are graph edges projected from world events,
  not relationships.
- Directed edges reflect their owner's experience.
- Magnitude is an integer in basis points, 0 to 10000. `fear` and `trust` are separate types.
- The body is `RelationshipRevised` version 1
  ([cognitive events](../../../docs/protocols/cognitive-events.md#relationshiprevised-body-version-1)).
- Relationships never grant authorization. Directed trust weights testimony beliefs. Repertoire destinations use belief confidence after Personality rank; traces and replay retain those beliefs.

[word-budget]: # (103)

## IDs and scope

- Edge id: `relationship:` plus the SHA-256 of the canonical `[worldId, fromActorId, toActorId,
  type]` (`relationshipIdOf`); identical across timelines.
- Revision event id: `relationship-revision:` plus the SHA-256 of the canonical `[relationshipId,
  timelineId, revision]` (`relationshipRevisionId`).
- `previousRevisionId` is the previous revision's event id on the timeline it was written on, or
  `null` at revision 1.
- A fold runs in one `RelationshipScope`, `{worldId, timelineId}`.

[word-budget]: # (66)

## The policy resource

A pack may install one `clockgrove.relationship-policy` resource:

| Member | Meaning |
| --- | --- |
| `type`, `schemaVersion` | `clockgrove.relationship-policy`, `1` |
| `relationships` | `on` or `off` for the whole world |
| `optOutActors` | unique, sorted actor ids that hold no relationships |
| `strangerTrust` | optional basis points from 0 to 10000 used for testimony without a trust edge or prior, default 5000 |
| `decayIntervalMs` | simulation milliseconds per decay step, a positive integer |
| `types` | exactly the four types, each exactly `{cap, decay}` (highest magnitude; what one decay step removes); integers 0 to 10000 |
| `evidence` | exactly `presence` and `harm`, each exactly the four types: the signed change one experience makes, -10000 to 10000 |

- `decodeRelationshipPolicy(value, policyVersion)` throws `RelationshipPolicyError` (a `RangeError`
  with a `path`, e.g. `policy.types.trust.cap`) on any breach.
- `relationshipPolicyOf(installed)` gives the one installed policy, versioned `<id>@<version>`. A
  second throws. None gives `DEFAULT_RELATIONSHIP_POLICY`, decoded from
  `DEFAULT_RELATIONSHIP_POLICY_RESOURCE` at version `clockgrove.default-relationship-policy@1`. It
  takes no recorded version.
- `relationshipsOn(policy, actorId)` is true when the world has relationships on and the actor is
  not opted out.

Default values:

| Setting | Value | Effect |
| --- | --- | --- |
| `presence` → `familiarity` | +500 | twenty harmless arrivals reach full familiarity |
| `presence` → `trust` | +100 | a hundred arrivals reach full trust |
| `harm` → `trust` | -2500 | one harm undoes twenty-five arrivals' trust |
| `harm` → `fear` | +1500 | seven harms make fear full |
| `strangerTrust` | 5000 | testimony without a trust edge |
| `decayIntervalMs` | 604800000 | one decay step per simulated week |
| `decay` | `fear` 500, `familiarity` 250, `trust` and `affection` 100 | |
| `cap` | 10000 for every type | |
| `affection` evidence | 0 | it never forms |

[word-budget]: # (314)

## Evidence

`relationshipEvidence(perception, seekingFood)` reads one of the owner's own `PerceptionRecorded`
bodies. `seekingFood` is null when the owner seeks no food. Only `full` detail with a perceived
actor other than the owner counts:

- `presence`: the perceived event is `movement.completed` (the other actor arrived in view).
- `harm`: the perceived event is `resource.consumed` of the holder in `seekingFood`, the target of
  the owner's `seek-food` action in the state after the event (the other actor ate the owner's
  meal).

When two actors seeking the same food arrive at the same simulation time, each still
perceives the other. Their arrivals and consumption at that holder at that instant
supply neither presence nor harm evidence. This keeps the order of simultaneous
arrivals from deciding how much the diners trust each other.

The evidence names the other actor (`toActorId`), cites the perception and its event at the
perception's source revision, and takes the perceived time.

`SALIENCE_POLICY` forms no episode for witnessed movement (weight 0) or another's meal
(weight 3, below threshold 4). Raising these weights changes routine decisions through memory.

[word-budget]: # (126)

## Revisions

`reviseRelationship(history, evidence, type, policy, scope)` gives the next `RelationshipRevised`
draft (schema version 1, class `private_cognition`, payload hash `sha256:` of its canonical bytes)
or nothing. `history` is the edge's latest visible revisions, ascending and contiguous, each
`{timelineId, payload}`, validated as for beliefs (else `RangeError`).

| Case | Result |
| --- | --- |
| Relationships off for the owner, or the evidence kind gives this type 0 | nothing |
| Evidence older than the edge's latest revision | nothing (a second fold is a no-op) |
| Evidence at or after the latest revision, but `history` does not reach revision 1 or a revision before the evidence's time | `RangeError` |
| A perception `history` already cites | nothing |
| A negative change without history or prior trust | nothing (never weakened into existence) |
| Otherwise | previous magnitude (prior trust or 0 without history) plus the change, clamped to 0 to `cap` |

A revision is made even when the cap leaves the magnitude unchanged; it restarts the decay clock.
An evidence revision has cause `evidence`, cites `{kind, perceptionId, sourceEventId}`, and its
`reinforcedAt` and `simulationTime` are the perceived time. Provenance is the owner's, with the
evidence's sources, `acquisition` `direct-perception`, `epistemic` `direct` and the policy version.

[word-budget]: # (206)

## Decay

`decayRelationship(history, until, policy, scope)` uses [simulation time](../../../docs/world-and-play.md#time) only. From the latest
revision `L`, while `L`'s magnitude is above 0 and `L.simulationTime + decayIntervalMs <= until`,
it makes a `decay` revision at that time:

- removes the type's `decay` (minimum 0);
- carries no evidence and `L`'s `reinforcedAt`;
- uses `L`'s provenance with `acquisition` `consolidation` and the current policy version;
- becomes the new `L`.

It does nothing for an empty history, relationships off for the owner, or a type whose `decay` is
0.

[word-budget]: # (85)

## The fold

`reviseWorldRelationships(perceived, {policy, scope, history, decayUntil, decayCommandId})`
(`fold.ts`) needs no world state.

1. For each `PerceptionRecorded` in order, it reads the evidence with the entry's `seekingFood`. An
   entry without `seekingFood` is refused with `RangeError`.
2. For each type the evidence changes, in `RELATIONSHIP_TYPES` order, the edge first decays up to
   the evidence's time (a decay due at exactly that time comes first), then is revised.
3. At the end, every known edge decays up to `decayUntil`, in relationship id order.

It returns `{commandId, draft}` pairs. An evidence revision, and its edge's decay up to the
evidence's time, belong to the command that wrote the perceived event. End-of-fold decays belong
to `decayCommandId`.

`perceiveWorldCognition(stateBefore, events, perception, {seekingFood: true})` attaches the
observer's post-event `seek-food` target or null. `foldWorldCognition(stateBefore, events,
perception, beliefs, relationships?)` returns equivalent `relationships` pairs, empty without the
argument.

[word-budget]: # (139)

## Storage

The world's perception pass records each revision once, as `system:world:<world>`, with its
current-relationship row in `clockgrove.actor_relationships`
([recording relationships](../../../docs/protocols/cognitive-events.md#recording-relationships-issue-542)).
The generic cognitive append refuses a `RelationshipRevised` with `RelationshipRouteError`.

A full perception of `lifecycle.died` gives existing observer edges a `death` revision citing
that perception and event, preserving magnitude and reinforcement. It creates no edge and adds no
policy evidence key. Household reads expose it through the existing relationship projection.

The outgoing freeze is a terminal `owner-death` revision on each existing edge, after any decay
up to the canonical death time. It preserves magnitude and reinforcement, cites only the journal
`lifecycle.died` event, and uses consolidation provenance; it does not claim the dead actor
perceived anything. Replay captures this input directly from committed kernel events, including
when a later birth in the same batch evicts the actor's lineage entry. Once recorded, both evidence
and decay stop at that terminal revision even after the physical lineage is evicted. This adds at
most one revision per existing outgoing edge, retained with its existing private history, and no
new tombstone collection. A death with no outgoing edge creates none.

[word-budget]: # (185)

## Prior trust

A resident's `manner.trusts` sets directed trust before the first revision,
bounded by the trust cap. The first perception adjusts this starting amount.
Thereafter the recorded magnitude governs, including decay to zero. No synthetic
perception or relationship event is created. Opted-out holders ignore prior trust.
