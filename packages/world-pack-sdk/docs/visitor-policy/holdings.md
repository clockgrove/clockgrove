# Holdings

An optional `holdings` list declares up to 16 sets of [private holdings](../../../domain/docs/private-holdings.md):
pieces that only their holder and the rules know. Each is `{id, stream, pieces, deal, outside, game?, crossing?}`.

- `stream` names a declared random stream for shuffling. Set `deal` from 1 to the number of pieces.
  Set `outside` to `"count"` to show others the hand size or `"nothing"` to hide it.
- List up to 64 `pieces`, each with `id`, `name` and an optional `description`.
  No two pieces of the policy share an `id`. In a living world, a piece may declare an `article`
  (up to 64 characters) to precede its name in sentences. Without one, the name stands alone.
- `game` names one of `games`, whose players are dealt a hand each time it is played. Without it, every
  visitor is dealt one on joining the world.
- In a living world, `crossing` declares what should happen to this hand when its holder goes to
  another [place](../../../../docs/protocols/places.md). Choose `"keep"` to set it aside here for
  their return, `"return"` to hand it back to the deck (the default), or `"carry"` to take it with them.
  This choice is independent of what others can see through `outside`.

```json
{
  "id": "roles",
  "stream": "cards",
  "pieces": [
    { "id": "wolf", "name": "Wolf" },
    { "id": "miller", "name": "Miller" }
  ],
  "deal": 1,
  "outside": "nothing",
  "game": "moot"
}
```

## Table piles and move rules

A game holding can include `piles`, for example `[{id: "meld", face: "up"}, {id: "discard", face: "up"}]`.
Use `face: "down"` for a hidden pile. The shuffled stock is always called `draw`.
See [table play](../../../domain/docs/private-holdings.md#table-play) for the acts.

A game can list `actRules`. Each has a distinct `id`, an `act` (a turn act, `lay` or
`draw-card`) and a goal condition `when`. Limit a card rule to one `pile` by id.
The first failed condition refuses the act with `game-rule`. The owner’s journal records the rule id.
For example, `{id: "three sevens", act: "lay", pile: "meld", when: {is: "move-is",
pieces: ["7C", "7D", "7H"]}}` requires exactly those cards in any order.
Combine alternatives with `any`. A goal or rule can test `{is: "player-laid",
piece: "7C", pile: "meld"}` while that player's card remains there.

Each private world starts every named stream independently from server entropy.
The town and previous worlds supply no part of the next deal. Repeating a start
key returns the recorded world.

For repeatable tests set `"fixedPrivateSeed": true` on the visitor policy.
Every private world then uses the pack's seeded streams, or the recorded streams
at arrival after an opening. Leave this off for games with secret hands.
