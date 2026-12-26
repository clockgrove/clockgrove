# Games

A [game](../../../docs/world-and-play.md#game) in a living world is a named set of players, goals
written as conditions on the world, and endings. A whole private world can be one game, a town can
hold many at once, and a farm needs none. Which pack fields declare one:
[visitor policy](../../world-pack-sdk/docs/visitors.md#games).

Code: `src/games.ts` (state and facts), `packages/kernel/src/visitor/families/games.ts` (rules and the
view), `packages/application/src/world-command/games.ts` (what follows from an act).

[word-budget]: # (66)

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
`game-try`, `game-points`, `game-ended`. An ending holds each player's result (`win`, `loss` or `neither`) and score,
and the words it is told in, so a later pack never rewrites it.

[word-budget]: # (169)

## When they are decided

After every committed act, and every control of the clock or the rules, the conditions are asked of the state it left, new hands dealt, in the pack's order: starts, then points, then endings. What follows is written with the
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

[word-budget]: # (296)

## Tests of skill

A client may settle how well its player did something, never what is so. A game can declare
[tests of skill](../../world-pack-sdk/docs/visitors.md#tests-of-skill-in-a-game), and one that declares none
takes no claims. Only a game that players start may, so everyone in it began it or was invited.

`visitor.try {gameId, result, type, action, confirmCommandId?}` carries one ordinary command: `type` is
`visitor.move`, `visitor.use`, `visitor.mobility` or `visitor.sense`, and `action` that command's own payload
fields. `result` is `good`, `fair` or `poor`. One rule (`packages/kernel/src/visitor/families/trying.ts`)
settles it in every world:

1. The world's rules decide the act as if it were sent alone. What they refuse stays refused, and what they warn
   of is warned of first, whatever is claimed.
2. The claim picks the result the pack declared for that act. One that `happens` is the act, with everything
   it causes. One that does not changes nothing, and nobody perceives it.
3. The journal keeps a `game-try` fact after the act's own events: the player, `test`, `result`, `happens` and
   `source: "client"`. The claim is that client's word, attributed to it.
4. The game it names is settled before any other, so no other game's ending changes what it comes to.

The receipt's `skill` is `{test, result, happens, words}`. The same act sent plainly is no claim: it happens as ever.
A preview branch takes none.

[word-budget]: # (223)

## An ending in the world

An ending is heard as words said aloud are, in the game's place or wherever its players stand. A character
who hears it records a perception and an episode (`clockgrove-game-ending-salience@1`) and can recall the
pack's words; a visitor gets it with what else they perceived, under the category `game`.

If its ending says the world stops, given up and agreed ones included, a private world pauses its clock in
the same commit. After that any act is refused `world-over`, `world.advance` and the weather too, except
joining, leaving, taking out one's media, the keeper's clock and rule controls and promoted changes, and
the world's own due work. A town always goes on, whatever its pack says.

The receipt of the act that brought it about does not say so: only those who may perceive an ending do.

[word-budget]: # (142)

## Reading and acting

`POST /v1/runtime/visitors/games`, or the guests' `shared_games`, answers one visitor with
`{playing, ended, invitations, mayStart, over}`. Each game in `playing` has its players (`you` marks the one
asking), `turn`, `score`, any `tests` of skill and `endsWhen`: each declared ending with its condition `when` (which says that a
[piece](private-holdings.md) decides it, never which) and `who` it must hold for, giving up with the number of players it needs
(`fewerThan`), and agreeing. `turn` is null: no game has turn rules yet.

Players act with `visitor.commons`: `game-start {game}`, `game-invite {gameId, personaId}`, and `game-join`,
`game-give-up` and `game-agree` with `{gameId}`. Refusals: `unknown-game`, `not-allowed`, `already-playing`,
`game-running`, `not-invited`, `game-full`, `not-playing`, `absent`. A claim's own are `no-skill-test`,
`unknown-skill-result` and `not-begun`.

[word-budget]: # (115)

## Playing on sides

For [side games](../../world-pack-sdk/docs/game-sides.md), use `sideId` on `game-start` or
`game-invite` to choose a side. Default to the first side for starts and the least occupied available side for invitations, counting offers and breaking ties in pack order.
Joining takes the invited side. Filling its last seat cancels outstanding invitations to it.
On an `invite` side the last player can invite a successor before vacating their seat.

Qualifiers earn ending results and points for their side.
Ordinary score awards stay individual. The minimum starts play. Giving up frees a seat even
after play starts. Temporary absence keeps the seat. An empty game ends as `abandoned`
unless someone still has an invitation.

A side game can set `abandonAfterMs` to a positive whole number of simulation milliseconds.
On settlement the acting player's seat renews first. Anyone inactive for that interval
since joining or last acting abandons their seat, even if their body remains present.
Without this setting only giving up abandons a seat.

Players see each side’s latest departure and its effect. With members remaining, play continues. Otherwise
`hold` closes the side, `invite` lets a player invite a replacement visitor (human or AI),
and `dissolve` closes the side and releases its title.

[word-budget]: # (214)

## What a side can see

In `shared_commons`, start and invite take an optional `sideId`. In `shared_games` and the
visitor games route, players see each side's id, name, capacity and latest departure.
Only current members see their side's `holds` and its pending invitees in `invited`.
An invitation tells its recipient which side they could join. It gives no access to
holdings until they join. Giving up removes access immediately.

Ordinary sight still reveals visible objects. A look describes a side owner generically
and checks the looking player's identity for permission to use the object.

[word-budget]: # (103)
## A player's account

A game may declare a `question`, an ordered list of one to eight claims. Turn on `notebook` in the
visitor policy so players can support their answers. For example, ask
`{ask: "Who arrived first?", event: "joined", answer: "person"}`. Players see each prompt and answer
kind in their game's `question`. The rules use the first matching event in the history in play.

- `joined` and `moved` name the visitor (`person`) or destination (`place`).
- `pickup` and `drop` also name the `thing` handled.
- A semantic world event takes `role` (`actor` or `target`) with `person` for a character or `thing` for another entity.

Send `visitor.commons` with action `{kind:"game-account", gameId, answers:[{answer, citation}]}`.
Supply the person, thing or place id and the notebook entry's event id for each claim in order. Cite the event
itself or one of up to 32 recorded causes. The limits bound notebook reads and causal walks per act.

Each player still playing confirms the same list. Changing it replaces the proposal. At least one
of those players must have each entry in their own notebook when confirming. Only the deciding
confirmation returns `held`, one boolean. If a departure settles the vote, the game view shows
`accountHeld`. A no allows another round. A yes lasts for this game.
Use `{is:"account-held"}` in points or endings.

[word-budget]: # (230)
