# Belief update policy

The kernel folds firsthand episodes and testimony into beliefs for routine decisions.
Revisions record `modelVersion: none`.

[word-budget]: # (20)

## The policy resource

The [world-pack SDK](../../world-pack-sdk/docs/source-and-compatibility.md) validates the optional,
single `clockgrove.belief-policy` resource.

| Member | Meaning | Default |
| --- | --- | --- |
| `type`, `schemaVersion` | `clockgrove.belief-policy`, `1` | |
| `learning` | `on` or `off` worldwide | `on` |
| `optOutActors` | unique, sorted actor ids whose learning is off | none |
| `initialConfidence` | confidence of a firsthand belief's first revision | 7500 |
| `testimonyConfidence` | required testimony confidence before trust weighting | `7500` |
| `reinforcement` | confidence a supporting episode adds | 1000 |
| `weakening` | confidence a contradicting episode removes | 5000 |
| `contradictedBelow` | a weakened belief below this is `contradicted` | 3000 |
| `episodeMemoryValue` | value of an episode's memory entry | 0 |
| `policyShadowSampleBp` | policy shadow sampling in basis points | 0 |
| `bindingLifetime` | adopted policy lifetime in [simulation milliseconds](../../../docs/world-and-play.md#time) | 86400000 |
| `assumedFreshness` | `freshness` of unseen, believed food | 10000 |
| `guesses` | optional rules by which characters [guess](guesses.md) | none |

Confidence, freshness and sampling use integer basis points (0–10000). `bindingLifetime` requires a positive safe integer.
Default and fixture policies reconsider daily.

- `decodeBeliefPolicy(value, policyVersion)` throws `BeliefPolicyError` (a `RangeError` with a
  `path`) for invalid input.
- `beliefPolicyOf(installed)` returns the sole installed policy as `<id>@<version>`, or throws
  on multiple policies. Without one it decodes `DEFAULT_BELIEF_POLICY_RESOURCE` as
  `DEFAULT_BELIEF_POLICY`, version `clockgrove.default-belief-policy@1`.
- `learningOn(policy, actorId)` requires learning on and no actor opt-out. Otherwise the actor
  forms no revisions and gets no learned entries.

Why the defaults:

- 7500: the fixture keeper seeks the snack dish on its first hungry decision.
- 1000: each meal adds a tenth of certainty.
- 5000 with 3000: one contradiction of a once-seen belief (7500 - 5000 = 2500) makes it
  `contradicted`; a reinforced one is only `weakened`.
- 0: the episode reaches `expectation` through the belief it formed, so it is not counted twice. The
  memory still sets `remembered` and lifts `not-perceived`.
- 10000: unseen food is assumed as fresh as non-perishable food. The fixture's 7500 lets a seen
  fresh holder at equal travel win.

**Replay.** A replay passes its journal's recorded version: `beliefPolicyOf(installed,
recordedVersion)`. A recorded `null` replays under `UNRECORDED_BELIEF_POLICY` (version `none`,
learning off); the scenario runner takes it as `ports.recordedBeliefPolicy`. Any other recorded
version must name the world's policy, else `BeliefPolicyError` at `recordedVersion`. A live run
passes nothing.

[word-budget]: # (399)

## Evidence

`episodeEvidence(episode, ownerActorId, holder, observedShelter)` uses the post-event holder and shelter.

- A `direct` `resource.consumed` episode with owner and holder supports `relieves-hunger`
  (food) or `relieves-thirst` (water) while `quantityAfter > 0`, then contradicts it when empty.
- A `direct` `movement.completed` episode contradicts `relieves-hunger` when the owner arrives
  seeking food at an empty holder
  ([salience](../../../docs/protocols/cognitive-events.md#formation-and-the-salience-policy)).
- A full-detail `movement.completed` episode supports `shelters` when its actor seeks shelter
  and crosses into protective cover during rain. The belief cites that actor's firsthand episode.
  Dry arrivals, movement within cover and other actors' visits supply no evidence.

The evidence is of consumption, not relief. A `resource.consume` command naming a `consumerId`
emits `resource.consumed` without `needs.relieved` and without requiring the eater at the holder.
`episodeEvidence` reads neither, so it trusts that a named eater ate. `resource.consumer@1` lets an
actor's own command name only itself.

[Tell](tell.md) forms hearsay beliefs weighted by directed trust. Beliefs about what someone did follow
[their own rules](deeds.md).

[word-budget]: # (154)

## Revisions

`reviseBelief(history, episode, ownerActorId, evidence, policy, scope)` gives the next
`BeliefRevised` draft (schema version 2, class `private_cognition`, payload hash `sha256:` of its
canonical bytes) or nothing.

- The proposition is `{subject: holder, relation, object: owner}`. [`is-at`](belief-acts.md#the-belief)
  names a place as its object.
- `history` is the belief's latest revisions visible on the fold's timeline, ascending and
  contiguous, each `{timelineId, payload}`: all from 1, or only the latest. A branch's history may
  begin with revisions inherited from its parent.
- `scope` is the fold's `{worldId, timelineId}`.

| Case | Result |
| --- | --- |
| Learning off for the owner, or an episode `history` already cites | nothing (a second fold is a no-op) |
| `supports` | revision 1 at `initialConfidence`, else previous plus `reinforcement` (max 10000); `active` |
| `contradicts`, no belief | nothing; 0 and `contradicted` if a rule of the owner could [guess](guesses.md) it |
| `contradicts` or `supports`, a [guess](guesses.md) | sight decides it: 0 and `contradicted`, or as revision 1 |
| `contradicts` | previous less `weakening` (min 0); `contradicted` below `contradictedBelow`, else `weakened` |

Only a [guess](guesses.md) that lost its grounds becomes `superseded`. Each immutable revision cites its episode, time, sources and `policyVersion`. Firsthand evidence
uses `direct-perception` and `direct`. Tell uses `testimony` and `hearsay`.

[word-budget]: # (213)

## IDs and decision entries

- A belief's id is `belief:` plus the SHA-256 of the canonical `[worldId, actorId, proposition]`
  (`beliefIdOf`). It differs across worlds and is the same on every timeline of one world.
- A revision's event id is `belief-revision:` plus the SHA-256 of the canonical `[beliefId,
  timelineId, revision]` (`beliefRevisionId`), unique under the `(tenant_id, event_id)` primary key
  of `clockgrove.cognitive_events`.
- `previousRevisionId` is the previous revision's event id on the timeline it was written on, or
  `null` at revision 1. A branch's first revision links to the parent row it inherits.
- A history that is not contiguous, whose revision 1 links to a revision, or whose
  `previousRevisionId` does not name the prior event id is refused.

`learnedCognition(actorId, beliefs, episodes, policy)` builds the decision's `LearnedCognition`:

- `beliefs` must be the revisions visible on one timeline. Two revisions of one belief with the
  same number are refused.
- Each belief's latest revision, if `active` or `weakened`, is a `belief` entry on its subject,
  valued at its confidence, ref `learned:<beliefId>@<revision>`.
- Each `direct` episode is a `memory` entry per other participant, valued `episodeMemoryValue`, ref
  `learned:<episodeId>`. With several other participants each ref gets `#<participantId>`.
- Entries are sorted by ref and effective at their simulation time. At most 64 are kept, highest
  value then lower ref, matching the decision's own bound ([utility decisions](utility-decisions.md)).
- Only version-2 `BeliefRevised` bodies are read.
- With `learning` `on`, the record also carries the policy's `assumedFreshness` and
  `contradicted`: each `contradicted` latest revision as a `belief` entry, bounded the same way,
  never in `entries` ([utility decisions](utility-decisions.md)), and so is a thing believed
  [taken or broken](deeds.md#answers-and-choices). With learning off, neither.

[word-budget]: # (271)

## The fold

`packages/kernel/src/cognition/fold.ts` composes the pure steps over committed events.

| Function | Needs world state | Does |
| --- | --- | --- |
| `perceiveWorldCognition(stateBefore, events, perceptionPolicy)` | yes | Gives the drafts of `foldWorldPerceptions`, each episode with the holder it is evidence about |
| `reviseWorldBeliefs(perceived, {policy, scope, history})` | no | Revises against `history`, then [guesses](guesses.md), placing each event's revisions after its episodes |
| `foldWorldCognition(stateBefore, events, perceptionPolicy, {policy, scope, history}, relationships?)` | yes | Both steps in one call; returns `perceptions` (drafts in record order), `revisions`, `relationships` (empty without the argument; see [relationships](relationships.md#the-fold)) and `state` |
| `worldLearnedCognition(actorIds, beliefs, episodes, policy)` | no | Union of each actor's `learnedCognition`, sorted by ref |

- Each episode is read as evidence against the holder as the world stands after its event.
- A revision made in the fold joins `history` at once.
- The two steps are separate so a post-commit pass can revise against belief history stored in the
  database.
- The scenario runner uses both after every kernel call
  ([scenarios](../../simulator/docs/scenarios.md#cognition)). The native owner runs them in its
  post-commit perception pass
  ([cognitive events](../../../docs/protocols/cognitive-events.md#recording-revisions)).

[word-budget]: # (193)
