# play_look

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_look {clip?, placeId?, plot?, turnMedia?, presents?}`

The place, its exits, things and people, what the player carries, and with `plot` a [plot](../../../../packages/kernel/docs/commons.md#visitor-plots).

A player’s `look.you` gives their id, name and kind. `people` lists others they recognise. `residents` lists by name whoever lives there and is in sight, each `kind: "inhabitant"`, with `proper` or `article` as the author reads the name. One marked `silent` can't be talked to. A watcher has no `you`.

## Shared things

A visible player's `people[].carrying` lists hidden finds they carry openly by name and public id.
In darkness a look keeps names learned during this visit by sight, voice, contact or a direct
introduction. Silent presence alone reveals nobody. The same rule applies to an owner’s name
and to `leader`. Hearing a voice reveals no inventory. Giving a find teaches its recipient the thing.

An unseen resident asking for help with a lift appears as “Someone”. Use the `accept` or
`decline` action in `lifts` as given. Its anonymous handle expires with that invitation.
