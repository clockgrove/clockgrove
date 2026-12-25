# Games

A [game](../../../docs/world-and-play.md#game) in a living world is a named set of players, goals
written as conditions on the world, and endings. A whole private world can be one game, a town can
hold many at once, and a farm needs none. Which pack fields declare one:
[visitor policy](../../world-pack-sdk/docs/visitors.md#games).

Code: `src/games.ts` (state and facts), `packages/kernel/src/visitor/families/games.ts` (rules and the
view), `packages/application/src/world-command/games.ts` (what follows from an act).

## State and events

`WorldState.games` is absent until a game starts. It holds how often each declared game has started, the
`open` games with their players, scores and invitations, the last 32 `ended`, the scores `tables` carried
across games, and `over`, the game whose ending stopped the world.

Everything is a `visitor.commons` event whose `fact` has one of these actions, and `applyGameFact`
replays it without the pack: `game-start`, `game-invite`, `game-join`, `game-give-up`, `game-agree`,
`game-points`, `game-ended`. An ending holds each player's result (`win`, `loss` or `neither`) and score,
and the words it is told in, so a later pack never rewrites it.

## When they are decided

After every committed act, a character's, a visitor's or the clock's, the conditions are asked of the
state it left, in the pack's order: starts, then points, then endings. What follows is written with the
act or not at all. The first ending that holds ends the game. Time alone is noticed when the clock next
moves, so an ending on elapsed time falls at that act, not between two.

- A game that starts with the world begins when its first player arrives, and whoever arrives later joins.
- One that starts on an event takes in the visitors there, whoever caused it first.
- One that players start needs an invitation to join, given by a player to someone in the world. It begins
  once it has its fewest players.
- Giving up leaves the others playing while enough are left; otherwise the game ends `gave-up`.
- Once everyone still playing has agreed to stop, it ends `agreed`.
- A game whose players have all left the world makes way for a new one when no more may run at once. It
  ends `abandoned`, and counts toward no carried score.

A carried score belongs to one game and one set of players. It is complete after so many games or at so
many points, and the next game between them starts another.

## An ending in the world

An ending is heard as words said aloud are, in the game's place or wherever its players stand. A character
who hears it records a perception and an episode (`clockgrove-game-ending-salience@1`) and can recall the
pack's words; a visitor gets it with what else they perceived, under the category `game`.

If its ending says the world stops, a private world pauses its clock in the same commit. After that any
act is refused `world-over`, except joining, leaving, taking out one's media and the keeper's own `world.*`
and clock commands. A town always goes on, whatever its pack says.

## Reading and acting

`POST /v1/runtime/visitors/games`, or the guests' `shared_games`, answers one visitor with
`{playing, ended, invitations, mayStart, over}`. Each game in `playing` has its players, `turn`, `score` and
`endsWhen`. `turn` is null: no game has turn rules yet.

Players act with `visitor.commons`: `game-start {game}`, `game-invite {gameId, personaId}`, and `game-join`,
`game-give-up` and `game-agree` with `{gameId}`. Refusals: `unknown-game`, `not-allowed`, `already-playing`,
`game-running`, `not-invited`, `game-full`, `not-playing`, `absent`.

[word-budget]: # (565)
