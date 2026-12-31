# play_look

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_look {clip?, placeId?, roster?, plot?, turnMedia?, presents?}`

The place, its exits, things and people, what the player carries, and optionally a [plot](#plot).

A player’s `look.you` gives their id, name and kind. `people` lists others they recognise. `residents` lists by name whoever lives there and is in sight, each `kind: "inhabitant"`, with `proper` or `article` as the author reads the name. One marked `silent` can't be talked to. A watcher has no `you`.

With `roster: true`, current players privately receive `roster` in join order, including players who stepped out. Each entry gives the world persona `id`, public `name` and whether they are the private world's `leader`. The leader also gets each watcher, with `watching: true`. This tells you nothing about their whereabouts. Leaving ends a stay. Returning starts a new one.

## Deliveries

Only the parties see `look.deliveries`. Each record gives the `deliveryId`, your `role`
(`debtor` or `creditor`), the `other` party, `promised` goods and `deadline` in simulation
milliseconds, plus any `storeId` or goods `inReturn`. An `offered` record names the role
that proposed it in `offeredBy`. Only an `accepted` record has a `remaining` balance.

When the deadline approaches, the debtor gets a private `delivery` item and sees
`dueSoon: true` until the obligation ends. The parties and witnesses receive private
items when they agree and when the promise is kept, released or broken. Read these
again in [play_recap](play_recap.md).

## Shared settings

Where the pack declares votes, `settings` gives each `settingId`, its `name`, the current
`optionId` and its `label`. An open proposal appears in `proposals` with its own `id`, the
proposed setting and option ids, the yes and no counts, the closing world time in milliseconds
(`closesAt`, a decimal string) and the required yes count (`needed`). The reader's `eligible` says
whether they have a say. When false, `reason` explains why without revealing another person's activity. Only a passing vote changes the reading.

## Plot

Send `plot: {}` for the land the player holds. Without a holding, the answer lists open plots,
known growers and the player's offers. Send `plot: {plotId}` for a particular holding the
player may inspect. The [plot read](../../../../packages/kernel/docs/commons.md#visitor-plots)
gives the crop, can, basket, store, wells and offers. Add `since` inside `plot` as a decimal
string in simulation milliseconds for `report.lines` since then. A refused plot read leaves
unread perceptions for the next look.

## Shared things

A visible player's `people[].carrying` lists hidden finds they carry openly by name and public id.
In darkness a look keeps names learned during this visit by sight, voice, contact or a direct
introduction. Silent presence alone reveals nobody. The same rule applies to an owner’s name
and to `leader`. Hearing a voice reveals no inventory. Giving a find teaches its recipient the thing.

An unseen resident asking for help with a lift appears as “Someone”. Use the `accept` or
`decline` action in `lifts` as given. Its anonymous handle expires with that invitation.
