# Games

A [game](../../../docs/world-and-play.md#game) in a living world is a named set of players, goals
written as conditions on the world, and endings. A whole private world can be one game, a town can
hold many at once, and a farm needs none. Which pack fields declare one:
[visitor policy](../../world-pack-sdk/docs/visitors.md#games).

Code: `src/games.ts` (state and facts), `packages/kernel/src/visitor/families/games.ts` (rules and the
view), `packages/application/src/world-command/games.ts` (what follows from an act).

## State and events

`WorldState.games` is absent until a game starts. It holds how often each declared game has started, the
`open` games with their players, scores and invitations, the last 32 `ended`, the last 64 `tables` of scores
carried across games, and `over`, the game whose ending stopped the world. A table still running that is
no longer among the 64 is found in the journal by its `key`, the hash of its game and players, when its
players end or read their next game.

A player is a person: a principal, their membership and their persona, since several people may use one
persona. What a persona holds in hand counts for each of them.

Everything is a `visitor.commons` event whose `fact` has one of these actions, and `applyGameFact`
replays it without the pack: `game-start`, `game-invite`, `game-join`, `game-give-up`, `game-agree`,
`game-points`, `game-ended`. An ending holds each player's result (`win`, `loss` or `neither`) and score,
and the words it is told in, so a later pack never rewrites it.

## When they are decided

After every committed act, and every control of the clock or the rules, the conditions are asked of the state it left, in the pack's order: starts, then points, then endings. What follows is written with the
act or not at all. The first ending that holds ends the game. Time alone is noticed when the clock next
moves, so an ending on elapsed time falls at that act, not between two.

- A game that starts with the world starts with its first act, and whoever arrives joins. Play begins once
  it has its fewest players, but its `elapsed` time runs from the world's start.
- One that starts on an event takes in the visitors there, whoever caused it first. An event names a
  `thing` only in the payload fields `src/events/event-things.ts` lists for its type, never in words. An event of an act done in several parts counts at its last.
- One that players start needs an invitation to join, given by a player to someone in the world. It begins
  once it has its fewest players.
- Giving up leaves the others playing while enough are left; otherwise the game ends `gave-up`. Before play
  begins, whoever gives up only makes room for another, unless nobody else is left.
- Once everyone still playing has agreed to stop, it ends `agreed`.
- A game whose players have all left the world makes way for a new one when no more may run at once. It
  ends `abandoned`, and counts toward no carried score.

A carried score belongs to one game and one set of players. It is complete after so many games or at so
many points, and the next game between them starts another.

## An ending in the world

An ending is heard as words said aloud are, in the game's place or wherever its players stand. A character
who hears it records a perception and an episode (`clockgrove-game-ending-salience@1`) and can recall the
pack's words; a visitor gets it with what else they perceived, under the category `game`.

If its ending says the world stops, given up and agreed ones included, a private world pauses its clock in
the same commit. After that any act is refused `world-over`, `world.advance` and the weather too, except
joining, leaving, taking out one's media, the keeper's clock and rule controls and promoted changes, and
the world's own due work. A town always goes on, whatever its pack says.

The receipt of the act that brought it about does not say so: only those who may perceive an ending do.

## Reading and acting

`POST /v1/runtime/visitors/games`, or the guests' `play_games`, answers one visitor with
`{playing, ended, invitations, mayStart, over}`. Each game in `playing` has its players (`you` marks the one
asking), `turn`, `score` and `endsWhen`: each declared ending with its condition `when` and `who` it must hold
for, giving up with the number of players it needs (`fewerThan`), and agreeing. `turn` is null: no game has turn rules yet.

Players act with `visitor.commons`: `game-start {game}`, `game-invite {gameId, personaId}`, and `game-join`,
`game-give-up` and `game-agree` with `{gameId}`. Refusals: `unknown-game`, `not-allowed`, `already-playing`,
`game-running`, `not-invited`, `game-full`, `not-playing`, `absent`.

`POST /v1/runtime/visitors/hint`, or `play_hint`, takes `{level?, gameId?}` and answers
`{hint: {gameId, game, level, text}}` from the pack's `hints`: the first for a point the player has not
earned, or for no point. It reads and changes nothing. Refusals: `not-playing`, `no-hint`.

[word-budget]: # (810)
