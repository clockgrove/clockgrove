# play_why

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_why {eventIds?, day?, gameId?, thing?, before?}`

The recorded causes of what they perceived, by default the last of it; or their score history by `gameId`, perceived changes to a `thing` or who left media.

Ask `play_why` with a game’s `gameId` for that game’s score and its private `changes`. Each gives the signed `worth`,
the author’s `says`, world milliseconds `at` and the player’s `act` and `commandId` (`world` for other causes). The act’s
`outcome.scoreChanges` adds the game id to each change. For ordinary things, `thing` gives perceived
entries only. Pass `earlier` as `before` for older entries.
