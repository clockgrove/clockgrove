# News of a world

A [player](../world-and-play.md#player) can agree once that a [world](../world-and-play.md#world) may
tell them when something happens there while they are away. It holds in any world, a town or a
[private one](private-worlds.md), and is off until they turn it on. The fields and their limits are
those of a [private game](private-games/news.md).

Code: `apps/runtime/src/world-news.ts`, `world-news-kinds.ts`, `db/schema/29_member_news.sql`.

## Setting it

- A guest uses the `news` tool with their `shared_join` token and no `gameId`. It serves the world
  that token plays in.
- `POST /v1/runtime/visitors/news` takes `{scope, change?}` from anyone who may observe the world.
  `scope` has `version: 1`. Without `change` it only reads. A change that cannot be made answers 400
  `news-refused` with its `reason`.

Both answer the caller's own agreement, `used` and `offered`.

## What a world offers

A world offers a kind only where its rules let that happen while the player is away:

| Kind | Tells of | Offered where |
| --- | --- | --- |
| `turn` | It is your turn. | A game waits for whose go it is. |
| `skip` | The others wait for your word to skip ahead. | Time skips on every player's word. |
| `friend` | Someone you share the world with did something. | Its pack admits more than one player, and it was not started for one person. |
| `claim` | A place you claimed is about to lapse. | Its pack says when an untended [claim](../../packages/domain/docs/claims.md) lapses. |

Turns and skips are not in the shared runtime yet, so no world offers those two today. Each rule, when it lands, sets its field in `worldNewsRules`.

## Where it is kept

The agreement is a row beside the world, one per member, never in the journal. No other player and
no owner can read it: its database functions answer only for the caller. It is deleted in the
transaction that ends the membership, and with the world. `shared_leave` keeps the membership, so it
keeps the agreement too.

## Deciding a signal

`signalWorldNews` decides whether a member may be told of one event. The engine's
[delivery policy](channels.md#governed-outbound-delivery) (`evaluateDeliveryPolicy`) decides, with the
agreement as its consent. A signal in quiet hours is `delayed`; ask again with the same event id to
settle it. Nothing sends signals yet.
