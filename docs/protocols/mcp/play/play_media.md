# play_media

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_media {uploadId?, appealToken?, find?, pictures?, sound?}`

The photos and recordings the player is bringing into this world. Without uploadId: `notice` (who will see one, the services that check it and how to delete it, and its `version`), whether they `agreed` to it, and `uploads`, what they sent lately, newest first. With uploadId, where that one stands: `upload.state` is `checking` (ask again in a moment), `passed` (`upload.item` is what play_act's `bring` takes, with its `words` and what was `kept`), `refused` (with the `reason`) or `unchecked` (it couldn't be checked; `outcome` says why). The player sends a file themselves, signed in, from an app that offers it; nobody can send one for them by a link.

`appealToken`, from a refusal, asks a person to look again and says where that stands. `find` takes a description and gives `candidates` among the brought things the player can see, where the world has [search](../../../runbooks/media-search.md) on. `pictures` and `sound` keep what comes with each turn.

See [the player's photos and recordings](../../player-media.md#sending-a-file).
