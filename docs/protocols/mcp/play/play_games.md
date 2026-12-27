# play_games

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_games {}`

The state of their games: players, score and what would end each.

## Games

`play_games` answers with the player's [games](../../../../packages/domain/docs/games.md#reading-and-acting):
players, score, tests, what ends them, and whose [turn](../../../../packages/domain/docs/game-turns.md#playing)
it is. Acts start, join and leave one, `game-pass` passes the player's turn, `game-orders`, `game-choose` and
`game-withdraw` serve a [sealed round](../../../../packages/domain/docs/sealed-rounds.md), and `try` reports a
[test of skill](../../../../packages/domain/docs/game-tests.md) that the player's app ran.

A scored game shows `score.yours` and, when declared, `shared`, `maximum` and the attained `rank`.

When a [game opens knowledge](../../../../packages/domain/docs/games.md#knowledge-after-play), its players get
`ended[].knowledge`. Read `words`, or follow each character's `facts` by `id` through `causes` to other facts
and opening `moments`. Each fact gives the belief, its source, its truth (null when unknown) and any recorded
statement. Moments show witnesses, senses and positions.
