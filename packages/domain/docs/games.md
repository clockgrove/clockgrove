# Games

A [game](../../../docs/world-and-play.md#game) in a living world is a named set of players, goals
written as conditions on the world, and endings. A whole private world can be one game, a town can
hold many at once, and a farm needs none. Which pack fields declare one:
[visitor policy](../../world-pack-sdk/docs/visitor-policy/games.md).

Code: `src/games.ts` (state and facts), `packages/kernel/src/visitor/families/games.ts` (rules and the
view), `packages/application/src/world-command/games.ts` (what follows from an act).

## State and events

`WorldState.games` is absent until a game starts. It holds how often each declared game has started, the
`open` games with their players, scores and invitations, the last 32 `ended`, the last 64 `tables` of scores
carried across games, and `over`, the game whose ending stopped the world. A table still running that is
no longer among the 64 is found in the journal by its `key`, the hash of its game and players, when its
players end or read their next game.

Visitors play as principal, membership and persona. A shared persona's hand counts for each
visitor using it. A [character seat](game-turns.md#character-seats) uses the actor id and
game-only identity fields.

Each game change is a `visitor.commons` event whose `fact` has an action, and `applyGameFact`
replays it without the pack. An ending holds each player's result (`win`, `loss` or `neither`) and score,
and the words it is told in, so a later pack never rewrites it.

## Battle losses

A declared battle charges each losing body once at the ending. Missing agreement
refuses the visitor act. An automatic ending still settles but withholds harm.
Private `battleHarm` beside the ending fact records the refusal or the health
changes and critical threshold for replay. Only the affected player learns
their own injury.

## Knowledge after play

Set `revealKnowledge: true` on a game to allow its players to review character knowledge after any
ending, including agreement and giving up. The default is off. The start fact records the opt-in.
Only games that reached their minimum player count carry it into the ending.

When the pack offers opening alternatives, `shared_games` includes
`ended[].knowledge.opening`. Compare `actual` with the chosen entry in
`alternatives` by id. Its `outcome` shows positions, containment, quantities,
latches and beliefs at arrival. A null `firstDifference` means nothing changed.

## An ending in the world

An ending is heard as words said aloud are, in the game's place or wherever its players stand. A character
who hears it records a perception and an episode (`clockgrove-game-ending-salience@1`) and can recall the
pack's words; a visitor gets it with what else they perceived, under the category `game`.

If its ending says the world stops, given up and agreed ones included, a private world pauses its clock in
the same commit. After that any act is refused `world-over`, `world.advance` and the weather too, except
joining, leaving, taking out one's media, the keeper's clock and rule controls and promoted changes, and
the world's own due work. A town always goes on, whatever its pack says.

An act that ends a game for its player returns `outcome.endings` with each `gameId`, `game`,
`ending`, the author's `says` and the player's own `result` and `score`. Each player gets a
private `game` item even across places or while stepped out. It names no other player.

## Reading and acting

`POST /v1/runtime/visitors/games`, or the guests' `play_games`, answers one visitor with
`{playing, ended, invitations, mayStart, over}`. Each game in `playing` has its players (`you` marks the one
asking), `turn`, `score`, any `tests` of skill (`id` and what the player `does`) and `endsWhen`: each declared ending with its condition `when` (which says
that a thing, place, act, [piece](private-holdings.md) or earned point decides it, never which) and `who` it must hold for, giving up with the number of players it needs
(`fewerThan`), and agreeing. `turn` shows the [current phase](game-turns.md) or null for play without turns.

In open and ended games the player's own `score.changes` explains `yours`, with a signed value, the
author's words, simulation time and act. Your own tested act includes `skill` with the test id in `test` and its `result`.
Only your acts include a command id. After a held wait runs, your look lists its points in `acts` until you act again.
You can also repeat the wait with its original key. Another's act names its
actor when you perceived them doing it, otherwise it appears as `world`. A shared score lists others'
perceived contributions in `sharedChanges`. Add both lists and `unseenWorth` (zero if absent) to get the shared or individual score. `truncated` marks discarded changes, even if they cancel.
A multiplayer ending names the triggering `actor` by id and name only to that actor and those who perceived the act.
A running table names the previous game in `fromGameId`. Each score lists the last 32 game totals in `parts` by `fromGameId`,
with `truncated` and `unseenWorth` for earlier games. A change kept through undo into a new game also carries its original `fromGameId`. Each declared award records its point id, worth and full `when` condition in the owner journal. Hint charges record the level paid for as `hint-paid`. An ending bonus is a final
`game-points` fact marked `ending`, separate from the declared points that can survive undo.

Players act with `visitor.commons`: `game-start {game}`, `game-invite {gameId, personaId}`, and `game-join`,
`game-give-up` and `game-agree` with `{gameId}`. Refusals: `unknown-game`, `not-allowed`, `already-playing`,
`game-running`, `not-invited`, `game-full`, `not-playing`, `absent`.

## Finding an option

Each file in [game-options](../src/game-options) has a matching `game-<filename>.md` here.
Search that directory for the pack key. The build discovers each exported `option` and sorts
files by name where no `// game-order: before <filename>` or `// game-order: after <filename>`
constraint applies. Use names without extensions. Missing targets and cycles stop the build.

Extend the interfaces beside the option. Its reader checks each game with policy-local state.
After the common identity checks, `finish` supplies late checks and defaults. Saved fields
extend the strict open game, seat or player schemas in place. An act uses the existing
commons path after membership checks. Its fact schema and reducer also serve journal replay.
See `scripts/check-feature-merges.mjs` for a complete example.
