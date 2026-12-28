# play_recap

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_recap {before?, at?}`

Their opening, location, games and up to 20 perceptions, oldest first. With a notebook, pass `earlier` as `before` until absent. Paging leaves unread perceptions alone.

Pass `at` alone with an event ID from your recap to see the room at that perception, or
`"last"` for the moment before you last left or stepped out. The historical look includes
the last 20 lines you heard there. It carries no current offers or clock and leaves unread
perceptions alone. Removal ends access.

Each game's `endsWhen` describes the conditions in `how` and gives the outcomes for players.
The recap omits ending names and raw conditions so a goal can mention an object or place without identifying it.
