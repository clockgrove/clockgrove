# play_invite

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_invite {kind?, withdraw?}`

The leader issues a new invitation, to `play` or to `watch`, in place of the last of its kind.
The answer includes `validUntil` with the [terms](../../private-worlds.md). Send `withdraw: true`
to cancel that kind without replacing it. The answer gives `withdrawn: true`.
