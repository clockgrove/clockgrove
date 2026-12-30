# News of a world

A [player](../world-and-play.md#player) can agree once that a [world](../world-and-play.md#world) may
tell them when something happens there while they are away. It holds in any world, a town or a
[private one](private-worlds.md), and is off until they turn it on. In `change`, send only the fields to set (`private-game-news.ts`):

- `on` enables news for the chosen `kinds` from `offered`. Turning it off keeps the choices.
- `timeZone` is an IANA name or null. With a zone, set `quietHours` to
  `{startMinute, endMinute}` from local midnight. Equal minutes or null disable the interval.
- `limit` is 1–256 signals (default 14), at least `used`.
- `handle` is null or an opaque string up to 256 bytes.

Code: `apps/runtime/src/world-news.ts`, `world-news-kinds.ts`, `visitor-news.ts`, `news-signals.ts`,
`db/schema/29_member_news.sql`, `30_news_signals.sql`.

## Setting it

- A guest uses the `news` tool with their `play_join` token and no `gameId`. It serves the world
  that token plays in.
- `POST /v1/runtime/visitors/news` takes `{scope, change?}` from anyone who may observe the world.
  `scope` has `version: 1`. Without `change` it only reads. A change that cannot be made answers 400
  `news-refused` with its `reason`.

Both answer the caller's own agreement, `used` and `offered`: each kind with its `description` and
`staleAfterHours`.

## What a world offers

A world offers a kind only where its rules let that happen while the player is away:

| Kind | Tells of | Offered where | Stale after |
| --- | --- | --- | --- |
| `turn` | It is your turn. | A game there has ordered or together [turns](../../packages/domain/docs/game-turns.md#ordered-seats) or [sealed rounds](../../packages/domain/docs/sealed-rounds.md). | 72 h |
| `skip` | The others wait for your word: to skip ahead, take something back or start over. | Time skips on every player's word, or it is a private world for several. | 24 h |
| `friend` | Someone you share the world with did something. | Its pack admits more than one player, and it was not started for one person. | 24 h |
| `resident` | Someone who lives there said or did something where you are. | Its pack's perception policy names actors. | 24 h |
| `claim` | A place you claimed is about to lapse. | Its pack says when an untended [claim](../../packages/domain/docs/claims.md) lapses. | 24 h |
| `speech` | Words you hear, including whispers to you. | Other players or residents. | 24 h |
| `visitor` | A visitor arrives or leaves. | Other players. | 24 h |
| `act` | Other acts, including gestures and requests for help. | Other players or residents. | 24 h |
| `outcome` | A game ends for you or you witness its ending. | A game is declared. | 24 h |

Choose these independently. The broader `friend` and `resident` choices include all kinds of
activity by those people. A signal still covers all the selected news together.

Only a personal turn entry triggers turn news. A together round asks unfinished players according
to its presence rule. In a multiplayer world where time moves with play, a held skip asks only
players whose word is missing. Their private entry names neither the requester nor the destination.
An [undo or return](undo.md#with-several-players) and a [restart](private-worlds.md#starting-again-or-giving-up)
ask each player whose yes is missing, once per question. No event tells of these: asking puts the question with
the member's waiting news, so it is found while the world rests, and the look shows it.
The sweep drops requests that no longer need their word, including on delayed or retried posts.

## Where it is kept

The agreement is a row beside the world, one per member, never in the journal. No other player and
no owner can read it: its database functions answer only for the caller. It is deleted in the
transaction that ends the membership, and with the world. `play_leave` keeps the membership, so it
keeps the agreement too.

## Deciding a signal

`signalWorldNews` decides whether a member may be told of one event. News that is stale is dropped.
Otherwise the engine's [delivery policy](channels.md#governed-outbound-delivery)
(`evaluateDeliveryPolicy`) decides, with the agreement as its consent. A signal in quiet hours is
`delayed`; ask again with the same event id to settle it.

## Telling a storyteller that has gone

A storyteller that will not stay connected subscribes once to the MCP event `visitor.news` on `/mcp`
(`events/subscribe`, webhook only), with a guest's `{token}` or, signed in, the world's scope. Its
address must be HTTPS on an origin the world's operator listed in `CLIENT_ORIGINS`, and must answer the
MCP SDK's check. A member may have eight. A registration needs no renewal: it lasts until
`events/unsubscribe`, a 410 from the address, or the end of the membership of that place or the world.
Subscribing again at the same address replaces it, and an answer to an earlier post then changes nothing.

The address is sealed under the versioned `ARTIFACT_KEYRING`, without which nobody can register. The cron
seals 100 a run again under a new current key ([rotation](../runbooks/database.md#artifact-key-rotation)),
so registrations outlast a key change. An old key can go once `SELECT count(*) FROM
clockgrove.member_news_addresses WHERE sealed LIKE '<old>.%'` returns 0.

The five-minute cron then looks, for each registered member who agreed and did nothing for ten minutes,
at what they themselves would perceive since they last read or were looked at. Each place a storyteller
registered in is looked at on its own. A claim's warning is no event: it is news from when their own
account first warns of it, worked out from every speed the clock ran at since and then kept, once for
each time the claim comes due. News there since their last act makes one signal for all their
addresses in it:

- It is a Standard Webhooks post, signed with the secret the storyteller chose. Its `data` is
  `{handle}`, the subscription's id, and its `eventId` means nothing elsewhere. It names no world, kind
  or time of the news.
- Later news joins a signal that waits for quiet hours to end. Each skip request and game turn is kept
  separately, so withdrawing one leaves the others. A sealed round's reminder is
  a wait of its own and replaces its opening. A paused clock keeps a turn past its deadline
  while the player can still move. For other news the latest of each kind is kept.
- Each distinct wait can trigger a signal. For other news, once told of a kind, they hear no more of
  it until they act or the news is stale. What comes meanwhile waits and goes then if still fresh.
  A claim tended or lapsed holds back no other. The next to come due makes a signal of its own.
- Turning news off, or ending the last registration in a place, lets go of a signal that waits, which
  then uses up nothing.
- A refused signal is forgotten after 72 hours, when any news is stale.
- An [undo](undo.md) takes the events it takes back out of a signal no post of which succeeded; one left empty is
  let go of and uses no allowance. A delivered signal stays.
- The agreement, and any claim it tells of, is read again before each post: a claim tended or lapsed
  since is dropped. A failed post is tried after 5 minutes, then twice as
  long each time, until the news is stale. The same signal keeps its `eventId`.

A repeated or lost signal does no harm: the storyteller reads the member's account as it always does
(`play_act` with `wait`, or [Visitor Events](mcp/visitor-events.md)), from its own position.

`turn`, `resident`, `speech`, `act`, `outcome` and `claim` can come with time alone. While someone with an address agreed to one of
them and has signals left, a private world [does not rest](private-worlds.md#its-clock). For `turn` alone
it does while each game with ordered or together turns, or with sealed rounds that an event starts, waits on a sealed
round, whose deadline and reminder wake it.
