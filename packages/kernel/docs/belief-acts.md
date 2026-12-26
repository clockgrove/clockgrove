# Acting on a belief

A character can go and look for a thing, take it, or put it somewhere because of what it believes
about where the thing is. It can be wrong. No model is involved.

Code: `packages/domain/src/belief-acts.ts` (acts, wants, reducer),
`packages/kernel/src/systems/utility/belief-acts.ts` (the choice) and
`packages/kernel/src/world/belief-acts.ts` (what comes of it).

[word-budget]: # (52)

## The belief

`is-at` holds that a thing (`subject`) is at a place, or in someone's hands (`object`). It comes from:

- a [telling or lesson](tell.md) with `relation: "is-at"` and `placeId`, which must exist and differ
  from the subject. The telling is not checked against the truth;
- an act on a belief that its owner did, or fully saw done;
- a [guess](guesses.md) by a rule of the pack.

Its [revisions](beliefs.md) differ from other relations' in two ways. One firsthand miss sets the
confidence to 0 and the status to `contradicted`. A later telling may revive a contradicted belief.

Beliefs still held reach a decision as `learnedCognition.whereabouts`, apart from `entries`: at most
64 an actor, highest confidence first. Of a thing it believes [taken or
broken](deeds.md#answers-and-choices), only those learned from that deed or since,
not counting upkeep.

[word-budget]: # (138)

## The wants

`policy.utility.wants` says what the world's rules have characters do once they believe where a thing
is: 1 to 64 entries sorted by unique `actorId` and `thingId`.

| Field | Meaning |
| --- | --- |
| `actorId`, `thingId` | who wants it done, and with what |
| `want` | `look`: see for itself where it was told. `take`: have it. `put`: have it at `placeId` |
| `placeId` | exactly with `put` |
| `weight` | 1 to 10000 |

[word-budget]: # (85)

## The choice

Each want goes by the surest belief the actor can walk to, and scores
`10000*weight - travelMs*travelWeight*10000/decisionIntervalMs` among the other
[routine candidates](utility-decisions.md#candidates-features-and-score). Traces are public, so a
candidate never shows the confidence.

| Action | Offered when |
| --- | --- |
| `look-for` | a `look` want, and the belief is hearsay or a guess |
| `take-thing` | a `take` or `put` want, the thing is not in hand, and a hand is free |
| `put-thing` | a `put` want, and the thing is in hand and believed to be |

The choice reads beliefs, places and the actor's own hands. It never reads where a thing it does not
hold really is, so a false belief is chosen exactly as a true one is, and without a belief there is no
candidate. A place that can itself be carried (it has `containment` and no shelter, portal or
`blockingRadius`) is `not-perceived` unless the actor sees it standing there. `RoutineAction` carries
the `thingId` and `beliefRef`; the target is the place.

[word-budget]: # (176)

## The act

On arrival the belief meets the truth. One `belief.acted` event records `{actorId, act, objectId,
placeId, outcome, beliefRef, planId}`, where `objectId` is the thing.

| Act | Outcomes |
| --- | --- |
| `look-for` | `found`, `missing` |
| `take-thing` | `taken`, `missing`, `refused` |
| `put-thing` | `put`, `missing`, `refused` |

- `taken` changes only the container. `put` also stands the thing where its place stands.
- Nothing is taken from, found in or put in a place that is in someone's hands or was carried off.
- `refused` means the thing is there and cannot be had: no room, or not a thing to carry (people,
  food and water holders, shelters, portals, anything that blocks the way or holds up another).
- The same act on the same belief revision is not repeated while the actor stands at the place.
- A dead holder's things are put down where they lie.

`WorldKernelInput.outOfReach` names what the kernel's state does not show: things visitors `carried`
off (`missing`) and things the visitor policy has `fixed` in place (`refused`).

The act forms an episode for those who fully perceive it. The doer learns whether the thing was there;
a witness learns of a take or a put.

[word-budget]: # (209)

## Why

`beliefRef` names the belief revision that led to the act. [Following a decision
back](../../../docs/protocols/cognitive-events.md#following-a-decision-back) with the act's `eventId`
gives that revision, its episode, its perceptions and the world event it came from. Scenes and the
public Why show the action's kind and place only. Command results and the causal chain leave out
`beliefRef`, and a choice's `thingId`; the journal keeps both.

[word-budget]: # (65)
