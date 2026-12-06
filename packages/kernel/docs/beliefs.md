# Belief update policy

`packages/kernel/src/cognition/beliefs.ts` turns an actor's firsthand episodes and received testimony into belief
revisions, and its beliefs and episodes into routine-decision input. Every function is pure: no
model call, clock or entropy. Each revision's provenance has `modelVersion` `none`.

## The policy resource

A world pack may install one `clockgrove.belief-policy` resource (schema version 1; the
[world-pack SDK](../../world-pack-sdk/docs/source-and-compatibility.md) checks it structurally) with
exactly these members:

| Member | Meaning | Default |
| --- | --- | --- |
| `type`, `schemaVersion` | `clockgrove.belief-policy`, `1` | |
| `learning` | `on` or `off` for the whole world | `on` |
| `optOutActors` | unique, sorted actor ids whose learning is off | none |
| `initialConfidence` | confidence of a belief's first revision | 7500 |
| `reinforcement` | confidence a supporting episode adds | 1000 |
| `weakening` | confidence a contradicting episode removes | 5000 |
| `contradictedBelow` | a weakened belief below this is `contradicted` | 3000 |
| `episodeMemoryValue` | value of an episode's memory entry | 0 |
| `assumedFreshness` | `freshness` of unseen, believed food | 10000 |

The last six are integer basis points, 0 to 10000.

- `decodeBeliefPolicy(value, policyVersion)` throws `BeliefPolicyError` (a `RangeError` with a
  `path`) on any breach.
- `beliefPolicyOf(installed)` returns the one installed policy, versioned `<id>@<version>`. A second
  one throws.
- A pack without one gets `DEFAULT_BELIEF_POLICY`, decoded from `DEFAULT_BELIEF_POLICY_RESOURCE` at
  version `clockgrove.default-belief-policy@1`.
- `learningOn(policy, actorId)` is true when learning is on and the actor is not opted out. An actor
  with learning off forms no revisions and gets no learned entries.

Why the defaults:

- 7500: the confidence at which the fixture's routine weights carry the keeper to the snack dish on
  its first hungry decision.
- 1000: each further meal adds a tenth of certainty.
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

## Evidence

`episodeEvidence(episode, ownerActorId, holder)` reads one episode with the holder it names, as the
world stands after the episode's event.

- A `direct` `resource.consumed` episode whose participants are the owner and a food or water
  holder is evidence: `relieves-hunger` (food) or `relieves-thirst` (water), about the holder.
  It `supports` the belief while the holder still holds some (`quantityAfter > 0`), and
  `contradicts` it once empty.
- A `direct` `movement.completed` episode with an empty food holder `contradicts` `relieves-hunger`:
  it forms only when the owner arrives at the empty holder it seeks food at
  ([salience](../../../docs/protocols/cognitive-events.md#formation-and-the-salience-policy)).
- No firsthand episode produces a `shelters` belief. The fold has no `superseded` transition.

The evidence is of consumption, not relief. A `resource.consume` command naming a `consumerId`
emits `resource.consumed` without `needs.relieved` and without requiring the eater at the holder.
`episodeEvidence` reads neither, so it trusts that a named eater ate. `resource.consumer@1` lets an
actor's own command name only itself.

## Tell

The `social.tell` version 1 world command takes `recipientId`, `subjectId`, and a belief
`relation`. The sender is the effective actor of an authorized actor proposal. Both actors must be
active within the same space and frame. The recipient must be within the world behavior perception
range, or at the speaker’s position when the pack declares no range. The subject must be active.

The journal's `social.told` event records the statement. Its only potential cognitive observer is the
recipient, who needs full perception and attention to form a private `hearsay` episode and
`testimony` belief revision. The view still respects the world's modality, occlusion and privacy
policy. The statement leaves the subject's physical state unchanged.

Confidence is `floor(base × trust / 10000)`. The base is the belief policy's `initialConfidence`,
capped by the speaker's confidence in the same proposition when their belief is hearsay.
Trust is the recipient's directed trust toward the speaker at the statement's simulation time,
with the relationship policy's `strangerTrust` when there is no edge. A zero weight forms no belief.
A stronger statement can replace a weaker hearsay belief. Further testimony leaves firsthand
beliefs intact. An actor that later gains firsthand evidence revises from that episode under the
ordinary reinforcement and weakening rules.

## Revisions

`reviseBelief(history, episode, ownerActorId, evidence, policy, scope)` gives the next
`BeliefRevised` draft (schema version 2, class `private_cognition`, payload hash `sha256:` of its
canonical bytes) or nothing.

- The proposition is `{subject: holder, relation, object: owner}`.
- `history` is the belief's latest revisions visible on the fold's timeline, ascending and
  contiguous, each `{timelineId, payload}`: all from 1, or only the latest. A branch's history may
  begin with revisions inherited from its parent.
- `scope` is the fold's `{worldId, timelineId}`.

| Case | Result |
| --- | --- |
| Learning off for the owner, or an episode `history` already cites | nothing (a second fold is a no-op) |
| `supports` | revision 1 at `initialConfidence`, else previous plus `reinforcement` (max 10000); `active` |
| `contradicts`, no belief | nothing |
| `contradicts` | previous less `weakening` (min 0); `contradicted` below `contradictedBelow`, else `weakened` |

Each revision is caused by exactly one episode. It carries the `episodeId`, its time and its
provenance sources and the policy's `policyVersion`. Acquisition and epistemic label are
`direct-perception` and `direct` for firsthand evidence, or `testimony` and `hearsay` for Tell.
Earlier revisions never change.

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
  never in `entries` ([utility decisions](utility-decisions.md)). With learning off, neither.

## The fold

`packages/kernel/src/cognition/fold.ts` composes the pure steps over committed events.

| Function | Needs world state | Does |
| --- | --- | --- |
| `perceiveWorldCognition(stateBefore, events, perceptionPolicy)` | yes | Gives the drafts of `foldWorldPerceptions`, each episode with the holder it is evidence about |
| `reviseWorldBeliefs(perceived, {policy, scope, history})` | no | Revises against `history`, placing each event's revisions after its episodes |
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
