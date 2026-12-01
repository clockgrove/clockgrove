# Belief update policy (issue 485)

`packages/kernel/src/cognition/beliefs.ts` turns an actor's `direct` episodes into revisions of its
beliefs, and its beliefs and episodes into routine-decision input. Every function is pure: no
model call, no clock, no entropy. Each revision's provenance records `modelVersion` `none`, so
belief update never goes through a decision model.

## The policy resource

A world pack may install one `clockgrove.belief-policy` resource (schema version 1; the
[world-pack SDK](../../world-pack-sdk/docs/source-and-compatibility.md) checks it structurally) with
exactly these members:

| Member | Meaning |
| --- | --- |
| `type`, `schemaVersion` | `clockgrove.belief-policy`, `1` |
| `learning` | `on` or `off` for the whole world |
| `optOutActors` | unique, sorted actor ids whose learning is off |
| `initialConfidence` | confidence of a belief's first revision |
| `reinforcement` | confidence a supporting episode adds |
| `weakening` | confidence a contradicting episode removes |
| `contradictedBelow` | a weakened belief below this is `contradicted` |
| `episodeMemoryValue` | the value of an episode's memory entry |

The last five are integer basis points, 0 to 10000. `decodeBeliefPolicy(value, policyVersion)`
throws a `BeliefPolicyError` (a `RangeError` with a `path`) on any breach. `beliefPolicyOf(installed)`
returns the one installed policy, versioned `<id>@<version>`; a second one throws. A pack without one
gets `DEFAULT_BELIEF_POLICY`, decoded from `DEFAULT_BELIEF_POLICY_RESOURCE` at version
`clockgrove.default-belief-policy@1`, with learning on and no opt-outs:

- `initialConfidence` 7500: the confidence at which the fixture's routine weights carry the keeper
  to the snack dish on its first hungry decision, the scripted `favorite-snack-house` total.
- `reinforcement` 1000: each further meal adds a tenth of certainty.
- `weakening` 5000: one observed emptying halves a fresh belief's support.
- `contradictedBelow` 3000: one contradiction of a once-seen belief (7500 - 5000 = 2500) marks it
  `contradicted`; a reinforced one is only `weakened`.
- `episodeMemoryValue` 0: the episode's weight reaches `expectation` through the belief it formed,
  so it is not counted twice, while the memory still sets `remembered` and lifts `not-perceived`.

A replay passes the belief-policy version its journal recorded as `beliefPolicyOf(installed,
recordedVersion)`. A journal recorded before #485 carries none, `null`, and replays under
`UNRECORDED_BELIEF_POLICY`, version `none`, with learning off, so it reaches its recorded hashes
(the scenario runner takes it as `ports.recordedBeliefPolicy`). A
recorded version must name the policy the world resolves to, else `BeliefPolicyError` at
`recordedVersion`. A live run passes nothing and gets the world's policy.

`learningOn(policy, actorId)` is true when learning is on and the actor is not opted out. An actor
whose learning is off forms no revisions and gets no learned entries.

## Evidence

`episodeEvidence(episode, ownerActorId, holder)` reads one episode with the holder it names, as the
world stands after the episode's event. Only a `direct` `resource.consumed` episode whose
participants are the owner and a food or water holder is evidence: `relieves-hunger` for food,
`relieves-thirst` for water, about the holder. It `supports` the belief while the holder still holds
some (`quantityAfter > 0`) and `contradicts` it once empty. Anything else is no evidence; no rule
here produces `shelters` or `superseded`.

The evidence is of consumption, not of relief. An actor that eats on arriving at food emits
`resource.consumed` with `needs.relieved`, but a `resource.consume` command that names a
`consumerId` emits `resource.consumed` alone: it relieves no need and does not require the eater to
be at the holder. `episodeEvidence` reads neither the relief nor the eater's position, so it assumes
that a named eater is one the world, or an authority outside it, vouches ate from the holder: the
`resource.consumer@1` precondition lets an actor's own command name only that actor. A later fold of
the same events (the native owner, storage) reads them under the same assumption.

## Revisions

`reviseBelief(history, episode, ownerActorId, evidence, policy, scope)` gives the next `BeliefRevised`
draft (schema version 2, class `private_cognition`, payload hash `sha256:` of its canonical bytes)
or nothing. The proposition is `{subject: holder, relation, object: owner}`. `history` is that
belief's latest revisions visible on the fold's timeline, ascending and contiguous, each as
`{timelineId, payload}` with the timeline its row was written on: all of them from 1, or only the
latest ones. The world's perception pass passes only the last, so its read does not grow with the
belief's age; it knows no earlier revision cites the batch's episodes, because those episodes are
written in the batch's own transaction. A branch's history may begin with revisions it inherits from
its parent. `scope` is the fold's `{worldId, timelineId}`.

- Learning off for the owner, or an episode `history` already cites: nothing, so a second fold of
  the same evidence is a no-op.
- `supports`: revision 1 at `initialConfidence`, else the previous confidence plus `reinforcement`
  (at most 10000); status `active`.
- `contradicts`: nothing without a belief; else the previous confidence less `weakening` (at least
  0), `contradicted` below `contradictedBelow`, else `weakened`.

Each revision is caused by exactly one episode: it carries its `episodeId`, its time and its
provenance sources, with `acquisition` `direct-perception`, `epistemic` `direct` and the policy's
`policyVersion`. Earlier revisions are never changed.

## IDs and decision entries

A belief's ID is `belief:` plus the SHA-256 of the canonical `[worldId, actorId, proposition]`
(`beliefIdOf`): two worlds of one tenant built from the same pack hold different beliefs, and a
belief keeps its ID on every timeline of its world, so it keeps its identity when a timeline
branches. A revision's event ID is `belief-revision:` plus the SHA-256 of the canonical
`[beliefId, timelineId, revision]` (`beliefRevisionId`), unique per row under migration 0088's
`(tenant_id, event_id)` key; a second fold of the same evidence on the same timeline gives the same
ID. `previousRevisionId` is the previous revision's event ID, or `null` at revision 1: the ID of
the row it was written as, on its own timeline, so a branch's first revision links to the parent's
row it inherits. A history whose revisions are not contiguous, whose revision 1 links to a
revision, or whose `previousRevisionId` does not name the event ID of the revision given before it
is refused.

`learnedCognition(actorId, beliefs, episodes, policy)` builds the decision's `LearnedCognition`.
`beliefs` must be the revisions visible on one timeline, its own and those it inherits: a belief ID
is the same on every timeline and a payload carries no timeline, so two revisions of one belief with
the same number mean two timelines' rows were mixed, and are refused.
Each belief's latest revision, when `active` or `weakened`, is a `belief` entry on its subject,
valued at its confidence, ref `learned:<beliefId>@<revision>`. Each `direct` episode of the actor is
a `memory` entry per other participant, valued `episodeMemoryValue`, ref `learned:<episodeId>`; an
episode with several other participants suffixes each ref `#<participantId>` so refs stay unique.
Entries are sorted by ref, effective at their simulation time. At most 64 are kept, the highest value
and then the lower ref: the decision's own bound and order (`utility-decisions.md`), so the record
is bounded per actor, not by its episodes, and no decision reads differently. Only version-2 `BeliefRevised` bodies
are read; version-1 rows carry no body and are never passed in.

## The fold

`packages/kernel/src/cognition/fold.ts` composes the pure steps over committed events.
`foldWorldCognition(stateBefore, events, perceptionPolicy, {policy, scope, history})` applies each
event to the state. Per event it gives the perceptions and episodes `foldWorldPerceptions` gives
(`perceptions.ts`, `episodes.ts`, moved here from the application layer and re-exported there
unchanged). Then each episode the event formed is read as evidence against the holder as the world
stands after that event, and revises its owner's belief, after that event's episodes. `history` is
the revisions visible on the fold's timeline, and a revision this fold makes joins it at once. The
answer is the drafts in record order, the new revisions and the state after the last event.
It is two pure steps composed. `perceiveWorldCognition(stateBefore, events, perceptionPolicy)` needs
the world state: it gives the same drafts as `foldWorldPerceptions`, each episode carrying the holder
it is evidence about. `reviseWorldBeliefs(perceived, {policy, scope, history})` needs no world state:
it revises against `history` and places each event's revisions after its episodes. They are separate
so a post-commit pass can revise against the belief history stored in the database, after the world
command that perceived the events has committed.
`worldLearnedCognition(actorIds, beliefs, episodes, policy)` is the union of each actor's
`learnedCognition`, sorted by ref. The scenario runner uses both after every kernel call
([scenarios](../../simulator/docs/scenarios.md#cognition)). The native owner runs the same two steps
in its post-commit perception pass, and its decisions read what that pass has recorded; once the pass
has settled between commands, a fixture world reaches the golden's beliefs and decisions
([cognitive events](../../../docs/protocols/cognitive-events.md#recording-revisions-issue-498)).
