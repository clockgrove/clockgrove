# play_leave

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_leave {stepOut?, peer?, follow?}`

Leaves; `play_join` with the same token comes back; with `stepOut`, only [steps out](#stepping-out-while-play-moves-time).

## Stepping out while play moves time

`play_leave` with `stepOut: true` steps out. Apps send `visitor.stand` with `stepOut: true`. Optional `peer`
names another player by persona id. Optional `follow` names a leader in their room. The pack chooses the body
rule. Stepping out keeps the player's place and skip vote. Their next committed act returns them and tells
them `steppedOutBy` when a peer declared the absence.

Act outcomes include `others` (persona ids with optional `steppedOut` mode) and `clockChanges` (intervening
milliseconds as decimal `elapsedMs` grouped by `act`, including `wait`). Joining returns these directly. Only
the player's own committed act consumes the summary.
