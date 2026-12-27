# play_media_delete

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_media_delete {thingId?, item?, uploadId?}`

Really deletes a photo or recording the player brought (the world's owner may delete anyone's): the media desk erases the file, the world erases its words, characters forget it, and the thing leaves the world. Name it by `thingId`, the thing in the world, or by `item`, the desk's item id, for one never brought in, or by `uploadId`, for a file sent and never heard the end of. `thing` is `withdrawn` once it left the world, `elsewhere` when it stands in another place (delete it from there too), or `standing` when the world couldn't take it out just now (ask again). It can't undo copies in the player's own messages or saved by anyone who opened it, a line a character has already said about it, or this chat until it ends.

See [the player's photos and recordings](../../media-desk.md#sending-a-file).
