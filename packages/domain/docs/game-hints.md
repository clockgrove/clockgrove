# Hints

The optional `hints` list is help a player may ask for: each has a `nudge`, a `pointer` and an `answer`, and
may name one of the score's points ([the pack's fields](../../world-pack-sdk/docs/visitors.md#games)).

`POST /v1/runtime/visitors/hint`, or `play_hint`, takes `{level?, gameId?}` and answers
`{hint: {gameId, game, level, text}}`: the first hint for a point the player has not earned, or for no
point. It reads and changes nothing. Refusals: `not-playing`, `no-hint`.

For directions, send `{backTo}` instead, with the id of a place the visitor has been.
No game is needed. The reply is `{hint: {backTo, exits, text}}`. Follow the exit names
in order. The fewest exits through visited places win, in pack order for ties, skipping
passages held shut. In darkness only lit or remembered passages count.
At the destination the list is empty. An unknown or unreachable
destination gives the same `no-route` refusal. Asking takes no time and moves nobody.
