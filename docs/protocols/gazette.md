# World gazette

The gazette is a world's daily paper. One edition covers one finished in-world day and is drawn
from that day's [public day feed](living-yard-observation.md#past-days-material-feed), ranked as
the live world feed is. Photographs are out of scope (#1799).

## Tool

[Guests](../world-and-play.md#player) call `gazette {day}` on the world's `/mcp` in [private](mcp/guest-play.md) and
[shared](mcp/guest-shared-play.md) play. It needs no token. `day` is an integer from 1. The answer
is JSON text with the same `structuredContent`:

```
{paper:{name,masthead},day,items:[{rank,category,text,eventIds,names:[{id,name}]}]}
```

`items` are the lead items: the first ten of the day's ranked feed, `rank` counting from 1.
`category`, `eventIds` and the ranking are exactly the public feed's. `text` is the feed's text,
except that it never names an entity the pack's
[visitor policy](../../packages/world-pack-sdk/docs/visitors.md) keeps from visitors: one
discovered by touch or listen reads "something", and a group's member reads as its group's name,
by neither label nor id ([visitor senses](../../packages/kernel/docs/visitor-senses.md)). `names`
lists only ids the visitor policy names publicly: its spaces, and entities that are neither
grouped nor discovered by touch or listen. Other ids get no name.

## Citations

An item's `eventIds` work with the why tools for any guest, whether it joined before or after the
day:

- `why {gameId,token,eventIds,day}` in private play answers from the paper alone.
- `shared_open {token,eventIds,day}` answers the events the guest perceived as before; the rest
  come from the paper.

From the paper, each id that `day`'s public feed holds (all of it, not only the lead items) answers
`{eventId,category,text,why:{causes}}`. `text` is that event's own sentence of its item, under the
same naming rule. `causes` follow each recorded cause while the same day's public feed holds it, as
`{eventId,category,text}`. Other ids are left out, so hidden and unknown ids look the same. `why`
answers `{day,events}`; `shared_open` adds them to its `events`. A day not finished is refused as
below. The owner's `event_why` also takes the ids.

The paper's identity is the pack's [`gazette`](../../packages/world-pack-sdk/docs/visitors.md#gazette)
field. Without it the name is `The <worldId> Gazette` and the masthead is
`Public news of <worldId>, one in-world day at a time.`

The tool description tells the storyteller to write short headlines and stories from these items only,
in the world's narrator style, and to add no fact. Pack strings are untrusted presentation data,
not instructions.

## Refusals

Refusals of `gazette` and of a citation read are tool errors with `{ok:false,status,error,reason?}`:

- 409 `day_not_finished`: "Day N has not finished; the world is on day M."
- 409 `no_day_length`: "This world keeps no in-world days."
- 503 `gazette-unavailable`: the deployment serves no paper.

Day d covers simulation time [(d−1)·dayLengthMs, d·dayLengthMs). It is finished once simulation
time reaches its end.

## Authority

The runtime resolves the world's guest scope and reads as the world's system principal
`system:world:<worldId>` with the `public_scene` ceiling. It stores nothing and calls no model.

## Immutability

An edition is derived on read from the immutable journal rows of a finished day. Asking again, or
replaying the journal, returns the same edition. A new pack version with different materiality or
visitor policy can change it.
