# Guesses

A character can conclude one thing from others it believes, though nobody told it and it did not see
it. It can be wrong. Rules of the pack decide; no model draws, words or judges a guess.

Code: `packages/contracts/src/guesses.ts` (the rules and the record) and
`packages/kernel/src/cognition/guesses.ts` (the guessing).

[word-budget]: # (50)

## The rules

`guesses` in the [belief policy](beliefs.md#the-policy-resource) holds 1 to 64 rules, sorted by `id`:

```json
{
  "id": "taker-has-it",
  "actorIds": ["fixture.keeper"],
  "when": [{ "relation": "took", "thingId": { "any": "thing" }, "doerId": { "any": "taker" } }],
  "conclude": { "relation": "is-at", "subjectId": { "any": "thing" }, "placeId": { "any": "taker" } },
  "confidence": 6000
}
```

| Field | Meaning |
| --- | --- |
| `actorIds` | who reasons so: unique, sorted |
| `when` | 1 to 3 premises, each something the character must believe |
| `conclude` | what it then guesses: `relieves-hunger`, `relieves-thirst`, `shelters` or `is-at`, never a deed |
| `confidence` | how much of its least certain ground's confidence the guess keeps, 1 to 9999 basis points |

A premise names a `relation` and any parts it cares about: `subjectId` and, for `is-at`, `placeId`; for
a kind of [deed](deeds.md), `doerId`, `thingId`, `ownerId` and `placeId`. A part is an ID, or
`{ "any": name }` for any one ID, the same wherever the rule repeats the name. The conclusion uses only
names from `when`. A premise on a part the character does not know is not met. A deed done to only some
of a thing names no thing here.

[word-budget]: # (206)

## What a guess rests on

When an episode revises a character's beliefs, its rules are read against its own beliefs and nothing
else: not the world, nor what anyone else believes. A ground must still be believed: not contradicted,
nor overtaken by a later deed. Of the times a thing was taken, broken or returned, only the last counts.
A guess is no ground for another.

Each premise reads the 64 newest beliefs that fit it, and a character forms no new guess while it holds
64: the decision's own bound.

[word-budget]: # (92)

## The record

A guess is a `BeliefRevised` like any other, with `acquisition` `inference`, `epistemic` `inferred` and
`modelVersion` `none`. Its `guess` holds `source: "guessed"`, the `ruleId`, and `from`: the ID and
revision of each belief it came from. It cites the episode that set it off and then those revisions.

Its confidence is `floor(least certain ground × confidence / 10000)`, and at most one less than
`initialConfidence`, what one sighting gives. Of several ways to one conclusion the surest stands.

[word-budget]: # (80)

## Giving way

| What happens | The guess |
| --- | --- |
| the character sees that it is so | becomes an ordinary belief, as sure as one first seen |
| it sees that it is not so | `contradicted`, confidence 0 |
| it sees the thing somewhere else | `superseded`, confidence 0 |
| a ground no longer holds | `superseded`, confidence 0 |
| a ground's certainty changes | is as sure as its grounds now make it |
| it is told so, more surely | becomes hearsay |

`superseded` means given up, not found false. The same grounds bring such a guess back. A guess never
revises what the character saw or was told. What it saw not to be so counts though it had believed
nothing of it: where a rule could conclude it, that is recorded as `contradicted`. One exception: where
it looked and did not find a thing, it can guess the thing to be again after a deed done since.

The character [acts](belief-acts.md), answers and [tells](tell.md) on a guess as on any belief. A
listener takes it for no more than the teller's own confidence. Consolidation may fade a guess and asks
its model about none.

[word-budget]: # (272)
