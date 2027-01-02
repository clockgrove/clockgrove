# A player's notebook

Private worlds keep a notebook for each [player](../world-and-play.md#player) by default. Towns opt in.
The [visitor policy](../../packages/world-pack-sdk/docs/visitor-policy/notebook.md) can override either default. It holds what
the player perceived and what they were told. The world writes it; nobody writes in it.

## Reading it

`POST /v1/runtime/visitors/notebook` (`scope`, `about?`, `before?`) answers a visitor of the shared space from their
own credential. The client SDK's `readNotebook` and the guest tool
[`play_notebook`](mcp/play/play_notebook.md) read the same page:

```
{version:1,entries:[…],earlier?,partial?}
```

- `entries` are oldest first, at most 100, and the first page is the latest.
- `earlier` is there when there may be entries before these. Pass it as `before`, as it is, also when the page is empty.
- `partial` is `true` when some of the record behind the page is too long to replay now, so entries, sources or place names
  may be missing.
- `about` is the id or name of a person, place or thing. It keeps the entries about it and those whose
  words name it.

Reading takes no time and leaves nothing on the record. In a world with notebooks disabled the answer is 409 with
`code: "no-notebook"`. An `about` that names nothing the notebook has gives no entries and no other sign.

## Entries

| Field | Meaning |
| --- | --- |
| `kind` | `perceived`, or `told` for what somebody said to them or near them |
| `hearingCause` | For a sound change the player caused, their `act` and `commandId` |
| `heard` | Perceived only. `true` for a listen or a sound perception |
| `text` | The entry in plain words: `Told by Bettany Crake: “The well is sweet. A visitor told me.”` |
| `eventId`, `at` | An opaque citation for the event or declined act, and the world's own time, in milliseconds |
| `about` | `{kind,id,name}` of each `person`, `place` and `thing` in it |
| `private` | `true` for what nobody else there perceived: a whisper, a personal turn notice, or a [hidden piece](../../packages/domain/docs/private-holdings.md) dealt, shown or passed to them |
| `by` | Told only: the teller, `{id,name,kind}`, a `visitor` (another player) or an `inhabitant` |
| `said` | Told only: the exact words |
| `sources` | Told only: `{claim,words,way,from?}` for each thing a character said with [its source](answer-grounding.md#how-a-speaker-knows) |

A `told` entry says that it was said, by whom, and how they said they knew. No field says whether it is true, and
the world doesn't check.

The notebook reads the journaled speech. An ordinary claim without spoken attribution has no
`sources` here, even when the conversation has a source for every claim. When the speaker
explains how they know, `sources` holds what they gave aloud. `from` is whoever those words name, when the player knows them. A
character who says only "A visitor told me" gives no `from`, though the journal could tell. When the claim and its source
were said in different lines, the source is given only to a player who heard them all.

A character asked "How do you know?" may answer with its source alone. The world then looks for the claim's line
where the character last gave that source to that player or, the first time, in the last 16 lines it said to them within
4,000 events. Asked for the first time later than that, the entry has the character's words and no `sources`.

A dark place is `Darkness`, or the name the player has seen it by. That name is looked for in their last 16 visits there
before the stretch of the record the page reads. After 16 visits in the dark it may be `Darkness` again. No entry is lost by
that, and `about` with the place's id still finds them all.

## What gets in

- What the player's [own feed](perception-feed.md) would tell them, by the same rules: where they were, what they
  could see, hear and make out.
- Word of an order they gave, from whoever brings it.
- What their own acts told them: a place they came into, a close look, a find, a listen, a character's answer or its no.

Their own words and deeds are not entries. `play_notebook` gives the player's own acts and refusals beside them, as `acts`. Neither is anything from before they joined, while they were gone, out
of their reach or in another's ear. A private Talk session is not part of the world, so it isn't here either.

## Where it is kept

The notebook is read out of the world's journal each time, so there is no second copy. It is the same after a
restart. It has only events in play: when an act is taken back, its entries go with it.
A [preview](preview.md)'s notebook starts at its fork, also for a player who was there before.

## Damage and the history of a thing

Even without a general notebook, a visitor can ask the notebook route or SDK
`readNotebook` for `{thing: idOrName}` or `{damage: true}`. The same options go
to `play_why` and the living client's `why`. Media in reach keep their media account.
A thing answer has the usual pages of handling and observations, including the
player's own acts. The damage option asks for all readable damage without those pages.

Both give `changes` in order, independent of the handling cursor. A `change`
has `thing`, `how` and `to`. As known, it gives `from`, the initiating event’s opaque citation
`cause`, `act`, `by`, `target` and `tool`, the `pieces` and `spilled` contents,
the material `used` and any distinct thing `made`. A fall gives the failed
support in `after`, the landing room in `place` and a remaining support in `on`.
What burned gives the ash in `left` when its mass is known.

Everything else that changes a thing is there too, whoever or whatever did it.
`from` and `to` are then short words of that aspect, never what the thing `shows`:

| `how` | `from` and `to` |
| --- | --- |
| `wetness`, `heat` | `dry`, `soaked`; `cold`, `warm`, `frozen` |
| `contents` | How much of what: `3 oil`, `none` |
| `light` | `lit`, `out`. The `act` is `out of fuel` when nothing is left to burn |
| `fastening` | `fastened`, `open`, `broken`, `closed`, `barred`, `unbarred` |
| `used-up` | `whole`, `used up` |

A resident's act names the resident in `by`. An exact id, or a handle a look issued
because names clash, means that one thing alone. A name means every thing called so.
A thing query follows pieces and failed supports back to their causes.

Players read their own acts and what they could make out. An anonymous sound
identifies nothing. They see what is soaked, frozen or burning, but feel dampness and
warmth only in what they hold, where they also count exactly. Where later evidence shows a gap, the thing account gives
only `{kind: "missed"}`. It ends with `shows`, the last known condition, when known.
Nothing flags further unseen changes. The private world's starter reads the
complete damage record. A personal claim includes the thing's material ancestry.
Neither right opens another player's notebook.

## Firsthand comic

`WorldClient.readWhyComic(access, thing, { draw: true })` returns ordered `steps`
and `captions` before painting finishes. Await `strip` for an image with
`madeBy: "ai"` and alt text, or a reason to keep reading the words.
Omit `draw` for just the words. Even a starter or claimant sees only
firsthand changes and generic gaps here.

On the notebook route send `thing` and `why: true` for this account. Send
the returned `key` as `why` to request its latest three to six panels.
The server derives them again, refuses changed panels and applies the
visitor's comic grant and world media budget. The key grants no access.

The steps keep the full firsthand account. The captions follow the strip.
One witnessed change shows the prior state, the act and the outcome. For
two steps, each witnessed change shows its act and outcome. For three or
more steps, the latest six get one panel each. A missed step always takes
one question-mark panel, with no details sent to the painter.

An empty or entirely missed history gives only words explaining that you
saw no changes. Incomplete history or disabled pictures also leave you
with words and a reason. Asking again for the same panels reuses the
strip without another charge.
