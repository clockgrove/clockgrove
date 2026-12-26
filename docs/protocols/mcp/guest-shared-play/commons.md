# Commons

`shared_commons {kind,...}` [builds/makes/votes/farms/trades/plays games](../../../../packages/kernel/docs/commons.md#on-a-live-world)/[amounts](../../../../packages/domain/docs/amounts.md#visitors)/[owns](../../../../packages/domain/docs/ownership.md)/[takes back your last act](../../undo.md),
and shows, passes or plays a [private piece](../../../../packages/domain/docs/private-holdings.md#acts).

[word-budget]: # (14)

## `shared_plot {plotId?,since?}`

[Your, open, growers' plots/offers](../../../../packages/kernel/docs/commons.md#visitor-plots).

[word-budget]: # (7)

## `shared_games`

Your [games](../../../../packages/domain/docs/games.md#reading-and-acting): players, score, tests, what ends them.

When a [game opens knowledge](../../../../packages/domain/docs/games.md#knowledge-after-play), its players get `ended[].knowledge`. Read `words` or follow each character’s `facts` by `id` through `causes` to other facts and opening `moments`. Each fact gives the belief, its source, truth (null when unknown) and any recorded statement. Moments show witnesses, senses and positions.

[word-budget]: # (64)

## `shared_try`

Your player's [test of skill](../../../../packages/domain/docs/game-tests.md).

[word-budget]: # (7)
