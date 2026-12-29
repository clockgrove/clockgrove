# play_why

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_why {refusalId?, eventIds?, day?, gameId?, thing?, before?}`

The recorded causes of what they perceived, by default the latest perception or your own refusal if it came last; or their score history by `gameId`, perceived changes to a `thing` or who left media.

Ask `play_why` with a game’s `gameId` for that game’s score and its private `changes`. Each gives the signed `worth`,
the author’s `says`, world milliseconds `at` and `act`. Your acts have a `commandId`. Another's has an
`actor` if you perceived it, otherwise the cause is `world`. For other players' contributions see
`sharedChanges` and the signed balance `unseenWorth`. A carried `table.fromGameId` names its source.
`outcome.scoreChanges` adds game ids and includes points during a wait. For ordinary things, `thing` gives perceived
entries only. Pass `earlier` as `before` for older entries.

Pass `refusalId` alone from a refused play_act or a recap act’s outcome.
Only the player in that world can read the `refusal`, with its act kind, code and reason.
An unknown or inaccessible reference returns null.
