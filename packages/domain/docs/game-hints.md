# Hints

The optional `hints` list is help a player may ask for: each has a `nudge`, a `pointer` and an `answer`, and
may name one of the score's points ([the pack's fields](../../world-pack-sdk/docs/visitor-policy/games.md)).

`POST /v1/runtime/visitors/hint`, or `play_hint`, takes `{level?, gameId?, preview?}` and answers
`{hint: {gameId, game, level, text}}`: the first hint for a point the player has not earned, or for no
point. Asking advances no time. Refusals are `not-playing` and `no-hint`. The latter uses
the game's optional `noHints` sentence only if it passes the same check as a hint. Otherwise the reply is “Nobody here has a hint to give.”

Omit level to start at nudge, then pointer, then answer. Further requests stay
at answer. An explicit level sets the starting point for the next increase.
Each player progresses separately in each game. New discoveries, visible
things, newly visible or traveled passages, earned points or following a walkthrough step restart at
nudge. Steps match the committed act by object identity, including public
handles. Revisiting familiar rooms preserves progress. The player remembers things and ways seen at earlier hints and when leaving a room. Written hints have no machine-readable step.

Pass `preview: true` to see the level and current cost without the words,
even when free. Preview uses the usual screen. Withheld previews give the fallback without a quote. Quotes, withheld replies and
refusals stay in history without advancing the level.

Before offering words or a price for a point, the engine checks its condition against
the player's own view, possessions, discoveries and visited places. For a goal to reach a place, a way there that the player can see
is enough. It checks every
branch, including sound sources and the acts behind skill tests. An earlier point
must have been earned. A missing prerequisite or a private condition the view cannot
establish gives the free `hintFallback`. The engine keeps the point first in line
and checks again at payment. Hints without a point need only the usual name screen.

With `walkthroughHints` the engine looks for the fewest acts to a win from the
player's current position, possessions, score and elapsed time. It explores exits in
map order before handling things, settling the game's points and endings after each
imagined act. A nudge suggests a kind of action, a pointer draws attention to a
visible choice, and the answer gives the act. An exit is named by its local label alone.
If the first act needs an exit the player cannot see or remember, or names that
do not distinguish its operands, the player gets the free fallback.
Each level counts as one hint position throughout the game.

An author can install a `walkthroughHints.route` from the CLI's
`pack walkthrough --hints fair`. This replaces local search with up to 512
recorded steps. A step matches the player's seat, room, inventory, awarded points,
lights and discoveries. Repeated positions also match elapsed game time.
The engine compares the recorded command with acts it can describe here.
Only the live view supplies names. An unmatched position or an act without
words gives the free fallback.

Search projects living visitor commands and settles points and endings after each act.
It considers fastenings, gifts and help from visitors even outside the game.
Each visitor acts from their own view. Only the first instruction reaches the player.
Answers need notebook evidence. Other players’ secret submissions stay private.
A proven dead end gives the screened `unwinnable` reply (default “You can no longer
win from here.”). An uncertain result or an exhausted attempt budget gives the
plain fallback without charge.

The referee compares the hint with the player's view and discoveries under the usual
model budget. With models off, the runtime instead checks for
unseen place, exit, group and thing names, including private identifiers.
Players can use public handles shown to them. A single unfamiliar word of an unseen
name can give it away, even with a common English plural ending.
This checks declared names only. Authors should avoid indirect spoilers.
A spoiler, an uncertain answer or a failed referee call gives the game's plain
`hintFallback` or “Take another look around.” The author must keep the fallback
safe for everyone. It is shown verbatim.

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
then pack order. The text gives each known obstacle at its exit in the move's words. A passage held shut counts as blocked.
Directions remember rooms seen on walks since undone. Asking while busy shows the way for when free. In darkness only lit or remembered passages count. If only an undone walk reveals the passage, directions report the move’s darkness refusal.
At the destination the list is empty. An unknown or unreachable
destination gives the same `no-route` refusal. Asking takes no time and moves nobody.

### Reading past hints

Pass `history: true` to `play_hint` (or POST the scope to
`/v1/runtime/visitors/hint-history`). The newest 50 requests come first in
`history`. Pass `earlier` as `before` to read the preceding page. A player sees
their own replies. A world owner or private keeper sees the timeline's replies
for all players. The tool marks this reply private. Reading history spends nothing and adds no request.

Each entry includes position, personaId, gameId, level, exact text, cost,
outcome and ruling. Directions have no level or game. A quote records its
price. A given hint reports the original charge for that position, including
a score cap. Repeated reads do not charge it again. Withheld and refused
replies record only the free fallback or refusal, never the hidden words.

For the same player in a town and its private worlds, the same words and
knowledge reuse the name or referee ruling, even across undo, replay and
restart. A disabled referee still withholds. A pending decision withholds
without sending again. A failed call records the free fallback and releases
the claim so a later request can ask again. A restart creates a new world's history. Only the
ruling and an opaque key survive in the town.
