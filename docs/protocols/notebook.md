# A player's notebook

A world keeps a notebook for each [player](../world-and-play.md#player) when its
[visitor policy](../../packages/world-pack-sdk/docs/visitors.md#notebook) declares one. It holds what
the player perceived and what they were told. The world writes it; nobody writes in it.

## Reading it

`POST /v1/runtime/visitors/notebook` (`scope`, `about?`, `before?`) answers a visitor of the shared space from their
own credential. The client SDK's `readNotebook` and the guest tool
[`shared_notebook`](mcp/guest-shared-play.md) read the same page:

```
{version:1,entries:[…],earlier?,partial?}
```

- `entries` are oldest first, at most 100, and the first page is the latest.
- `earlier` is there when there may be entries before these. Pass it as `before`, as it is, also when the page is empty.
- `partial` is `true` when some of the record behind the page is too long to replay now, so entries, sources or place names
  may be missing.
- `about` is the id or name of a person, place or thing. It keeps the entries about it and those whose
  words name it.

Reading takes no time and leaves nothing on the record. In a world without the declaration the answer is 409 with
`code: "no-notebook"`. An `about` that names nothing the notebook has gives no entries and no other sign.

## Entries

| Field | Meaning |
| --- | --- |
| `kind` | `perceived`, or `told` for what somebody said to them or near them |
| `text` | The entry in plain words: `Told by Bettany Crake: “The well is sweet. A visitor told me.”` |
| `eventId`, `at` | The recorded event, or the command of an act a character declined, and the world's own time, in milliseconds |
| `about` | `{kind,id,name}` of each `person`, `place` and `thing` in it |
| `private` | `true` for a whisper, which nobody else there heard |
| `by` | Told only: the teller, `{id,name,kind}`, a `visitor` (another player) or an `inhabitant` |
| `said` | Told only: the exact words |
| `sources` | Told only: `{claim,words,way,from?}` for each thing a character said with [its source](answer-grounding.md#how-a-speaker-knows) |

A `told` entry says that it was said, by whom, and how they said they knew. No field says whether it is true, and
the world doesn't check.

`sources` holds what the character gave aloud. `from` is whoever those words name, when the player knows them. A
character who says only "A visitor told me" gives no `from`, though the journal could tell. When the claim and its source
were said in different lines, the source is given only to a player who heard them all.

A dark place is `Darkness`, or the name the player has seen it by.

## What gets in

- What the player's [own feed](perception-feed.md) would tell them, by the same rules: where they were, what they
  could see, hear and make out.
- Word of an order they gave, from whoever brings it.
- What their own acts told them: a place they came into, a close look, a find, a listen, a character's answer or its no.

Their own words and deeds are not entries. Neither is anything from before they joined, while they were gone, out
of their reach or in another's ear. A private Talk session is not part of the world, so it isn't here either.

## Where it is kept

The notebook is read out of the world's journal each time, so there is no second copy. It is the same after a
restart. It has only events in play: when an act is taken back, its entries go with it.
A [preview](preview.md)'s notebook starts at its fork, also for a player who was there before.
