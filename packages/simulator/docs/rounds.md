# Rounds: secret orders settled together

Rounds belong to the private-game engine, which is being retired. How players wait for each other in
any world is in [several players](../../../docs/world-and-play.md#several-players).

An ordinary [private game](private-game.md) whose pack declares `game.rounds`
([declaration](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#rounds)) can be played in rounds. In each
round every orderer gives orders in secret. When the round closes, all the orders settle
together. A round can wait hours or days. Four Valleys' one set of orders a day is
`"waitMinutes": 1440`.

```ts
import { createRoundTable, resumeRoundTable } from "@clockgrove/simulator";

const table = createRoundTable(session, definition, Date.now()); // round 1 opens
table.order(guestId, 1, [{ kind: "pickup", objectId: "beacon.hammer" }], Date.now());
table.withdraw(guestId, 1, Date.now());
const record = table.record(); // store it beside session.snapshot().journal
const again = resumeRoundTable(world.resume(issuer, journal), definition, record);
```

`session` is any visitor's session of the game, and `definition` is the one the world was
created from. The host routes every visitor's play through the table while rounds run. It does
not call `act` directly.

## Time

Every call that takes `now` uses the host's clock, in epoch milliseconds. Before answering, the
call settles any round that is due. A round closes:

- when every orderer still in the game has committed orders, at that call's `now`;
- otherwise at its deadline, `opensAt + waitMinutes`, settled on the first call made after it.

Nothing runs while a round waits: no timer, no polling. `due()` gives the deadline of the open
round, the one moment a host may wake to settle it and send its notices. A round that ends with
nothing given and nobody leaving, whose next round has the same orderers, changes nothing, so a
host that was away for several such rounds skips straight to the round open at `now`; the
latest settlement is then the last of them, as if each had been settled at its deadline. Once the game is finished (won, or at the turn
limit), the state is `over` and every order is refused `game-over`.

## Giving orders

`order(guestId, round, orders, now)` gives the visitor's orders for `round`, and giving commits
them. Giving again replaces them; `withdraw(guestId, round, now)` takes them back. An empty list
commits "no orders". The answer is `{ ok, view }`, or `{ ok: false, refusal, view }` with:

| Code | When |
| --- | --- |
| `round-closed` | `round` is not the open round ("That round has closed; this is round 3.") |
| `not-ordering` | the visitor is not an orderer of this round, or has left |
| `orders-invalid` | too many orders, a kind the pack does not allow, a missing or extra field, or an operand that is empty or over 512 characters (the scene protocol's spoken-text limit) |
| `game-over` | the game is finished |

The orderers are fixed when a round opens: every present visitor (`orderers: "everyone"`) or the
leading one (`"leader"`). Someone who joins later orders from the next round. Someone who leaves
drops out of the round.

`view(guestId, now)` is `{ round, state, closesAt?, ordering, orders }`, where `orders` holds the
visitor's own committed orders or `null`. Until a round settles, no answer to one visitor
reflects anything another gave: not their orders, and not whether they have committed. That
covers `view`, `report`, `why` and every session read.

## Settlement

When the round closes, an orderer who committed nothing gets the pack's `missing` rule. `hold`
does nothing. `leave` leaves the game as `leave()` does, except that the last visitor holds.
Then the orders settle in steps: a visitor's n-th order is in step n. Within a step:

1. Orders that name the same thing clash. A thing is an object, container, tool or target,
   compared by pack id; each operand (an id, a name or an issued handle) resolves as that
   visitor's own act would resolve it at the start of the step. The pack's
   `conflicts` rule decides the clash. `none` stops every clashing order. `seat` lets the
   earliest-joined visitor's order happen. `lot` lets one happen, chosen by the SHA-256 of the
   canonical `{ gameId, round, step, clash }`.
2. The orders that remain apply as each visitor's own action, journalled with `by`. They apply
   in the pack's `sequence` of kinds, then in seat order.

Arrival order never counts. The same orders on the same state settle to the same journal and
the same report.

## Results and why

`report(guestId, now)` is the latest settled round as that visitor, present when it settled,
took part in it or perceived it:
`{ round, closedAt, closedBy: "everyone" | "time", guestId, ordering, gave, left?, outcomes, perceived }`.
A visitor who was not an orderer (`ordering: false`) has no outcomes and only `perceived`.
Each outcome is `{ order, step, result: "done" | "refused" | "clashed", why }`. `perceived` is
the visitor's own [feed](private-game.md#play-together) of the settlement: what they saw and
heard of the others' orders as they resolved, and nothing they could not perceive. A clash's
why names only the things the visitor's own order named that another order also named.

`why(guestId, now)` lists each outcome's `why`, for example:

- "Step 1: your order to pickup beacon.hammer happened. It clashed with another order and this
  game gives a clash to whoever joined first."
- "Step 2: your order to pickup beacon.hammer clashed with another order for beacon.hammer; this
  game stops every order in a clash."
- "Step 1: your order to move north could not happen: …" (the game's own refusal)
- "You gave no orders in time, so you held, as this game rules."
- "This round was not yours to order."

## Restarts and messages

`record()` is the whole table as JSON: the open round, its orderers and orders, consent, pending
notices and the last settlement. It is replaced, never appended, so it stays bounded. Store it
with the journal. After a restart, `resumeRoundTable` on the resumed session continues exactly
where the round stood. The record holds every visitor's orders, so like the journal it is for
the host only.

`notify(guestId, true)` records that the visitor agrees to messages. It is off by default and
`false` turns it off. When a round opens with that visitor as an orderer, and also at the moment
they agree while their orders are still owed, the table queues
`{ guestId, round, closesAt, text: "Round 2 is open: give your orders." }`; the host states
`closesAt` in the recipient's own time.
`takeNotices()` hands the queue to the host to deliver and empties it. A newer notice replaces
an undelivered one for the same visitor. When a round opens, the consent of visitors who have
left retires and every notice for a closed round goes; when the game is over, both are cleared.
Every view returns a copy of the visitor's orders: editing it changes nothing committed.
