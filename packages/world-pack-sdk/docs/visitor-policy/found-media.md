# Found media

An entity can hold a found recording, photograph or film in an optional `media`
record. A recording is `{"kind":"recording","transcript":...}`; a photograph or
film is `{"kind":"photograph","description":...}` or `{"kind":"film",...}` with a
`description`. A recording refuses `description` and a picture or film refuses
`transcript`. The text is written in the pack, nonempty and at most 4000 UTF-16
units, so a short caption and the text fit one 4096-unit perception description.

Optional `assetId` names the author's file. The engine holds no media files: it
checks only that the id has identity form and does not require it in `assets`.
Optional `file`, with an `assetId`, is the path of that file inside the pack's own
`media/` directory. The build refuses one the pack doesn't carry, reaches through a
symbolic link, or whose bytes are of the wrong kind, naming the thing and the file:

| Kind | Formats | At most |
| --- | --- | --- |
| `photograph` | JPEG, PNG, WebP | 3,750,000 bytes, what a guest tool's answer can hold |
| `recording` | M4A, MP3, WAV | the same |
| `film` | MP4 with a picture track; one with sound alone is a `recording` | 25 MiB |

Things that share an `assetId` name the same file. The world's deploy gives the files
to its [player files](../../../../docs/protocols/player-media.md#opening-it), from which only a player who has
played or viewed the thing gets one. It is sent exactly as given, so remove any
metadata, such as where a photo was taken, before you add it. A built artifact holds
nothing of the file, not even a hash. It does hold this policy, so keep it to yourself.
A [published web page](../../../simulator/docs/cli.md#published-copies) leaves out the file's name,
its `assetId` and its words.
Optional `playerId` names another entity that must be in reach and working to
play the media. Optional `"needsLight": true` requires light to view it. Other
fields and invalid values fail with `INVALID_POLICY`; a malformed asset id fails
with `INVALID_IDENTITY`.

A visitor plays, views or watches the media with the `visitor.play` command (see
`docs/protocols/visitor-anchors.md`), and its text reaches the perception feed.
With no asset id, a client may make the media live from the text, the object's
current state and the world's reference media; with one, it plays the author's file,
its own copy by the id or the one the world opens.

```json
{"id":"cave.cassette","name":"cassette","article":"a","description":"A cassette with a cracked case.","media":{"kind":"recording","transcript":"Day nine. The river took the lower passage.","assetId":"cave.cassette-tape","playerId":"cave.walkman"}}
```
