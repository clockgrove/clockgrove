# play_hear

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_hear {sessionId, sequence, source, presents?}` or `play_hear {gameId, personId, from, until, presents?}`

What a character remembers hearing, as a clip with its transcript. A source in a `talk` reply that has a sound to play carries `hear`: pass its three fields. After an ended game releases its [knowledge](../../../../packages/domain/docs/games.md#knowledge-after-play), name a character and a window in simulation milliseconds. The transcript comes also without sound, with media off or with the budget spent.
