# Objects in a living world

Set these fields directly on the visitor policy.

## Fastenings

Omit `fastenings` to leave doors and things without fastenings. Otherwise list
one or more [fastenings](../../../kernel/docs/fastenings.md). A visitor can
speak a `word` aloud to open one. With a word, set `allowWhisper: true` to
accept a whisper too.

```json
[
  {
    "id": "blue-door",
    "kind": "lock",
    "on": { "spaceId": "hall", "exit": "north" },
    "keyId": "hammer",
    "withstands": 60
  },
  { "id": "chair-chain", "kind": "chain", "on": { "entityId": "chair" }, "to": "desk", "withstands": 50 }
]
```

- `id` is distinct. `kind` is `lock`, `latch`, `bar`, `wedge`, `chain` or `nail`.
- `on` is an exit, `{ spaceId, exit }`, or a listed entity, `{ entityId }`. An exit
  fastens its door in both directions. Pair it with the
  exit's `reverse`, else the exit back that names it as its `reverse`, else the only
  way back when no other way joins the two places. One door, or one thing, carries at
  most one fastening.
- `to` names the entity a thing is held to, by a `chain`, `nail` or `lock`. On
  an entity, a `chain` or `nail` needs it. Without `to`, a fastening shuts the lid. A
  container stands shut while it is fastened and open once it is opened or broken,
  whatever its archetype's `container.open` says.
- `alternateKeys` lists distinct additional entity ids beside `keyId`.
  Any one carried key suffices, with the primary key checked first, then list order.
- `keyId` names the entity whose carrying opens and fastens it, and `word`
  (one line, at most 64 characters, matched ignoring case and spacing) the word
  that does. Either works from both sides. A fastening with neither opens by hand
  only from its `on.spaceId` side, its inside.
- `withstands` is the force it stands before it breaks, a positive integer in
  kilogram-force.
- `fastened` is `false` for one that starts open; the default is `true`.
- `sealed: true` means only its key opens it: it needs `keyId`, takes no `word`,
  and no force breaks it. Seal a fastening to close a route you did not write:
  [`pack winnability`](../../../simulator/docs/private-game.md#routes-traps-and-seals)
  lists each route the seal closes.

Faults refuse the pack with `INVALID_POLICY` at the field.

## Structures

Omit `structure` for no load-bearing relationships between parts. Otherwise
list 1 to 64 parts. Taking away a support can bring down what it carried.

```json
[
  { "id": "post", "part": "post", "bears": 400000 },
  { "id": "beam", "part": "beam", "bears": 400000, "restsOn": ["post"] },
  { "id": "door", "part": "door", "bears": 100000, "joinedTo": ["beam"] }
]
```

- `id` is a listed entity, at most once. `part` is `post`, `beam`, `panel`, `floor` or `door`.
- `restsOn` lists the parts that carry its weight, and `joinedTo` the parts it hangs
  from; each names another part of the structure, at most once. No part may hold itself
  up through others.
- `bears` is the load in grams it bears on top of its own `mass` fact, a nonnegative
  integer.

Add `"build": { "site": "yard", "interior": "barn" }` to
each part that starts loose. Both are listed spaces. The interior must differ
from the site and the entry space. Give it ordinary ways in and out. A grounded
part can serve as a footing, a post rests on it, a beam rests on posts and
floorboards rest on the beam. Set the beam's `people` fact to 4 for a four-person
lift. See [placing parts](../../../kernel/docs/breakage.md#placing-parts).

## Fire and harm

Set `fire` to `true` to enable fire. Omit it to leave fire off.
Set `harm` to `true` to allow bodily harm with the affected visitor's consent.
Omit it to leave harm off. See [player needs](../player-needs.md) for injury
and the consequences of death.
