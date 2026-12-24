# News while away

A visitor can agree once that the [world](../../world-and-play.md#world) may tell them when there is news while they are away. It is
off until they turn it on. `GET /v1/private-games/{gameId}/news` answers their own agreement, and
`POST` with any of its fields changes those and answers the same:

| Field | Meaning |
| --- | --- |
| `on` | Whether signals may be sent. Turning off keeps the other choices. |
| `kinds` | The kinds they want, from `offered`; needed to turn it on. |
| `timeZone` | Their IANA time zone, or null. |
| `quietHours` | Null, or `{startMinute, endMinute}` from their local midnight. Needs a time zone. Equal values disable it. |
| `limit` | The most signals this game ever sends them, 1 to 256 (default 14: one a day for a guest game's 14 idle days). It cannot go below `used`. |
| `handle` | Null, or where their app wants signals: opaque text of at most 256 bytes, [screened](../sensitive-text.md) as all text is and otherwise never read. |
| `used` | Signals sent or waiting so far. Read-only. |
| `offered` | The kinds this world has, as `{kind, description}`. Read-only. |

A game for several visitors offers `letter` (words for them alone), `speech`, `visitor` (someone
came or left), `act` and `outcome`. A pack that declares rounds offers `turn`. In any other game
nothing happens while its player is away, so it offers nothing and cannot be turned on. A change that
cannot be made answers 400 `news-refused` with its `reason`, and one of the wrong shape 400
`invalid-body`.

The agreement covers every app they play from. It is stored beside the game, never in its journal or
call records, and no other visitor, nor the world owner, can read it. It is deleted with the game, or
when they leave it.

The store's `signal(gameId, viewer, kind, eventId)` decides whether they may be told of one event.
The engine's [delivery policy](../channels.md#governed-outbound-delivery) (`evaluateDeliveryPolicy`)
decides, with the agreement as its consent, so a signal in quiet hours is `delayed`. Ask again with
the same `eventId` to settle it. If the agreement changed meanwhile it is refused for good, as
`consent_changed`. Approved and delayed signals count toward `limit`; refused ones do not. Nothing sends signals yet.

[word-budget]: # (384)
