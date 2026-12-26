# Hints

The optional `hints` list is help a player may ask for: each has a `nudge`, a `pointer` and an `answer`, and
may name one of the score's points ([the pack's fields](../../world-pack-sdk/docs/visitors.md#games)).

`POST /v1/runtime/visitors/hint`, or `play_hint`, takes `{level?, gameId?}` and answers
`{hint: {gameId, game, level, text}}`: the first hint for a point the player has not earned, or for no
point. It reads and changes nothing. Refusals: `not-playing`, `no-hint`.
