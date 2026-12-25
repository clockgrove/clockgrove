# News of a world

A [player](../world-and-play.md#player) can agree once that a [world](../world-and-play.md#world) may
tell them when something happens there while they are away. It holds in any world, a town or a
[private one](private-worlds.md), and is off until they turn it on. The fields and their limits are
those of a [private game](private-games/news.md).

Code: `apps/runtime/src/world-news.ts`, `world-news-kinds.ts`, `visitor-news.ts`, `news-signals.ts`,
`db/schema/29_member_news.sql`, `30_news_signals.sql`.

## Setting it

- A guest uses the `news` tool with their `shared_join` token and no `gameId`. It serves the world
  that token plays in.
- `POST /v1/runtime/visitors/news` takes `{scope, change?}` from anyone who may observe the world.
  `scope` has `version: 1`. Without `change` it only reads. A change that cannot be made answers 400
  `news-refused` with its `reason`.

Both answer the caller's own agreement, `used` and `offered`: each kind with its `description` and
`staleAfterHours`.

## What a world offers

A world offers a kind only where its rules let that happen while the player is away:

<<<<<<< 9f7ddb20b670468a12bd1ecf0edac317ffdfe198
| Kind | Tells of | Offered where | Stale after |
| --- | --- | --- | --- |
| `turn` | It is your turn. | A game waits for whose go it is. | 72 h |
| `skip` | The others wait for your word to skip ahead. | Time skips on every player's word. | 24 h |
| `friend` | Someone you share the world with did something. | Its pack admits more than one player, and it was not started for one person. | 24 h |
| `resident` | Someone who lives there said or did something where you are. | Its pack's perception policy names actors. | 24 h |
| `claim` | A place you claimed is about to lapse. | Untended claims end. | 24 h |
=======
| Kind | Tells of | Offered where |
| --- | --- | --- |
| `turn` | It is your turn. | A game waits for whose go it is. |
| `skip` | The others wait for your word to skip ahead. | Time skips on every player's word. |
| `friend` | Someone you share the world with did something. | Its pack admits more than one player, and it was not started for one person. |
| `claim` | A place you claimed is about to lapse. | Its pack says when an untended [claim](../../packages/domain/docs/claims.md) lapses. |
>>>>>>> 26abc8a26cfe43d62945e4eb49eaa648171c98fe

Turns and skips are not in the shared runtime yet, so no world offers those two today. Each rule, when it lands, sets its field in `worldNewsRules`.

## Where it is kept

The agreement is a row beside the world, one per member, never in the journal. No other player and
no owner can read it: its database functions answer only for the caller. It is deleted in the
transaction that ends the membership, and with the world. `shared_leave` keeps the membership, so it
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
registered in is looked at on its own. News there since their last act makes one signal for all their
addresses in it:

- It is a Standard Webhooks post, signed with the secret the storyteller chose. Its `data` is
  `{handle}`, the subscription's id, and its `eventId` means nothing elsewhere. It names no world, kind
  or time of the news.
- Later news joins a signal that waits for quiet hours to end. The latest of each kind is kept, so one
  they still agree to goes when they drop another.
- Once told of a kind, they hear no more of it until they act or the news they were told of is stale. What
  comes meanwhile waits, and goes then if it is still fresh.
- A refused signal is forgotten after 72 hours, when any news is stale.
- The agreement is read again before each post. A failed post is tried after 5 minutes, then twice as
  long each time, until the news is stale. The same signal keeps its `eventId`.

A repeated or lost signal does no harm: the storyteller reads the member's account as it always does
(`shared_wait` or [Visitor Events](mcp/visitor-events.md)), from its own position.

`turn`, `resident` and `claim` can come with time alone. While someone with an address agreed to one of
them and has signals left, a private world [does not rest](private-worlds.md#its-clock).
