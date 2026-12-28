# Starting, scoring and ending games

The pack declares how each game starts, when players earn points and which ending wins.

[word-budget]: # (21)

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

A group point records its id on the open game and credits only the performer. Leaving a side
does not release the point. A bank point also requires evidence of the matching placement.

A carried score belongs to one game and one set of players. It is complete after so many games or at so
many points, and the next game between them starts another.

[word-budget]: # (327)
