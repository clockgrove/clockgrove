# play_look

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_look {clip?, placeId?, plot?, turnMedia?, presents?}`

The place, its exits, things and people, what the player carries, and with `plot` a [plot](../../../../packages/kernel/docs/commons.md#visitor-plots).

A player’s `look.you` gives their id, name and kind. `people` lists others they recognise. A watcher has no `you`.

## Shared things

A visible player's `people[].carrying` lists hidden finds they carry openly by name and public id.
Hearing a voice in darkness reveals no inventory. Giving a find teaches its recipient the thing.
