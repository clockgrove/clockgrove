# play_media_send

[Guest play](../guest-play.md) · Pass the player’s `token`.

App-only `play_media_send {kind, upload, agree?}`

Sends one photo (`kind: photo`, at most 25 MiB) or recording (`kind: sound`, at most 10 MiB) the player chose into this world, and answers where it stands, as `play_media` does. For the player's app, which holds the file. Before their first one, show them the `notice` from `play_media` and, only when they say yes to it, pass its `version` as `agree`. A file the media desk refused may come with an `appealToken`.

See [the player's photos and recordings](../../media-desk.md#sending-a-file).
