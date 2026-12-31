# Delivery agreements

A place keeps its open offers and accepted deliveries in `WorldState.deliveries`, sorted by id.
The list is absent when empty. It shares the order count limit because the clock scans both
lists and can spend one event per due record. Each proposer may have up to eight
unanswered offers in a place across both roles, matching the per-player order limit.
Accepted deliveries count only toward the shared limit. The journal retains the outcomes.

- Either party may offer. The other may accept or decline, and the proposer may withdraw.
  An offer lapses at the deadline without an obligation. Only the creditor may release an
  accepted delivery, strictly before the deadline.
- The terms name the debtor and creditor by holder, a whole object or a quantity of a kind,
  and optionally a receiving store and goods in return. The caller must resolve the store
  and commit any immediate exchange in the same act as acceptance. The domain operations
  calculate the change of obligations alone and never move goods.
- Credit only a completed movement from the debtor to the creditor or the agreed store.
  A split does not transfer the named source. One movement counts once, earliest deadline
  first with id as tie breaker, even when a whole object also carries units of a kind.
- The next wake is the deadline for offers. Acceptance schedules a warning for the final
  quarter of the term, rounded up to a millisecond and capped at one simulation hour.
  This gives short terms a warning too and keeps long ones from warning days ahead.
  After the warning the next wake is the deadline. Any balance left then breaks the promise.
  The clock journals each wake as `delivery.due` before other work at that instant.

Free words and scheduled walks remain in `WorldState.promises`.

## What counts as delivery

A completed gift credits its giver, including a resident acting on request or on a round.
A player gift offered for acceptance counts only on acceptance. Picking up, holding for
someone, selling or trading a thing gives no credit. A whole object counts by identity
or by the units it carries. Giving a split part leaves the original object where it was.

Putting a thing in the agreed container counts, as does pouring units into the agreed
store by joining amounts. Only the units that fit count. The giver must hold or own the
source before the move. Rearranging loose or creditor-owned stock earns no credit. Direct containment and resource
commands record the acting holder as `handedBy` on the event so replay can distinguish
the giver from an operator or a scheduled flow. These facts contain no agreement ids.

## Making an agreement

A joined player sends a `visitor.commons` action with kind `delivery-offer`. Give their
`role` (`debtor` or `creditor`), the `other` holder, `promised` and a future `deadline` in
decimal simulation milliseconds. Goods are either `{objectId}` or `{kind, quantity}`.
The optional `storeId` is a receiving container or matching resource store both approve.
Optional `inReturn` goods go from creditor to debtor at acceptance. The command id
identifies the offer. The receipt gives the action and delivery id.

Use `delivery-accept`, `delivery-decline`, `delivery-withdraw` or `delivery-release`
with `deliveryId`. Both parties must be together to offer and accept. No stock is
locked. Acceptance checks immediate payment against current holdings and the usual
hand trade rules. A quantity comes from a single pile, with food or water poured
into a matching store. Payment and acceptance share one fact. If payment fails,
the offer stands and nothing moves. Each act takes the same default time as a trade.

## Selling while in debt

A resident sets aside named things and their contents first, then outstanding amounts
across carried and listed stock in object id order. An unanswered proposal sets aside
nothing. Shop quotes show only the surplus. Barter checks the outgoing goods at offer
and again for both sides at acceptance, so even an older offer cannot spend a new
reserve. This rule changes no title or possession. It ends with the obligation.

During world advance, an available resident with an accepted debt gives what they
carry when the creditor is present in the same room. They do not travel to deliver.
The earliest feasible delivery goes first. Ordinary carrying, ownership and amount
rules still apply. If the next round step gives the same named thing to the same
resident before the deadline, the ordinary `resident.gave` credits it instead.
Each automatic `delivery.given` records one movement. Replay uses the
movement to credit the recipient, including partial amounts.

## Resident answers

A resident answers immediately. Add a row to `trading.deliveryRules` for each
exchange the pack allows. Match the resident's `actorId`, their `role`
(`creditor` or `debtor`), `promised`, optional `inReturn` and optional `storeId`
exactly as in the resolved offer. Omitting payment or a store allows only its absence.
The remaining term must fit within the row's positive `maxTermMs`. The resident's
current trust in the proposer must meet `minTrust` (0 to 10000, inclusive).
No matching row means refusal, with no pending offer or payment.

An agreed offer records the answering character in `acceptedBy` with any payment
moves. The receipt shows `accepted: true`. Replay applies both acts without consulting
later beliefs. A player recipient still chooses whether to accept.

## Resident proposals

A pack may grant an actor model `delivery.act` through `world.command`. Supply
`actorId` and an `action` in the same form as a player's delivery action, using
resolved ids. The actor can offer, withdraw its own pending offer or release a
debt owed to it. A resident recipient answers immediately under the same rules
as for a player's proposal. A player recipient chooses through `visitor.commons`.
The actor's private scene includes its open deliveries and their ids.

The kernel checks the effective actor and records the action, any resident answer
and payment in one `delivery.acted` event. Replay uses that fact. Members cannot
send this command on behalf of an actor. Without a model turn residents only answer.
