# Hints

The optional `hints` list is help a player may ask for: each has a `nudge`, a `pointer` and an `answer`, and
may name one of the score's points ([the pack's fields](../../world-pack-sdk/docs/visitor-policy/games.md)).

`POST /v1/runtime/visitors/hint`, or `play_hint`, takes `{level?, gameId?}` and answers
`{hint: {gameId, game, level, text}}`: the first hint for a point the player has not earned, or for no
point. Asking advances no time. Refusals are `not-playing` and `no-hint`. The latter uses
the game's optional `noHints` sentence.

Only a referee decision that the words reveal nothing unknown releases the hint.
The referee compares the hint with the player's view and discoveries under the usual
model budget. A spoiler, an uncertain answer or no model gives the game's plain
`hintFallback` or “Take another look around.” The author must keep both replies
safe for everyone. They are shown verbatim.

A game can set `hintCosts` by level. Missing prices are zero. Unless
`allowNegativeHintScore` is true, the price stops at the player's remaining points.
A cleared hint with a positive price gives `hint.cost` and `hint.action` with a
question in place of the words. Show the price. If the player agrees, submit that
action as `visitor.commons` (guest tool `play_act`) and ask again with the returned
gameId and level. A changed quote is refused. Each player pays once per hint
position and level in that game. Undo keeps the deduction like a kept point,
including on restart if the start itself went back. If undo also removed earnings, the remaining
cost comes out of future gains to keep the score above or at zero. All reads
still screen the words.

For directions, send `{backTo}` instead, with the id of a place the visitor has been.
No game is needed. The reply is `{hint: {backTo, exits, text}}`. Follow the exit names
in order. Prefer the fewest exits the visitor can take now through visited places,
in pack order for ties. If all known routes need help, a change of load or
a condition met, choose the shortest route, breaking ties by fewer blocked exits
then pack order. The text gives each known obstacle at its exit in the move's words. Both searches skip passages held shut. In darkness only lit or remembered passages count.
At the destination the list is empty. An unknown or unreachable
destination gives the same `no-route` refusal. Asking takes no time and moves nobody.
