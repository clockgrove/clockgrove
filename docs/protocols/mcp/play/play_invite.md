# play_invite

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_invite {kind?, singleUse?, personId?}` or `{kind?, withdraw}`

The leader issues an invitation to `play` (the default) or to `watch`. Earlier ones stay open.
The answer includes `validUntil` with the [terms](../../private-worlds.md). `singleUse: true` admits
one person. To let a removed player back in, pass their `personId` for a single-use play
invitation that only they can use. Send `withdraw: true` to end all invitations of that kind.
The answer gives `withdrawn: true`.
