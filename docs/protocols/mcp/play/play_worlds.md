# play_worlds

[Guest play](../guest-play.md)

`play_worlds {token}`, or `{guest}` from a [trusted program](../guest-play.md#programs)

Private list of the joined shared world and private worlds with name, worldId, keeper, lastVisit and visible players and residents (null if unavailable). `watching: true` marks a world they only watch.

When the token is for a world the player was removed from, the private list of remaining memberships accompanies the `player-removed` error.
