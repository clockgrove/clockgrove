# Trades

Two people swap goods by offer and acceptance: residents and [visitors](../../../docs/world-and-play.md#player),
in any pairing. Each side is anything its person holds, whole or some of an amount. A trade settles as
one act that creates and removes nothing, or not at all.

## Policy and state

Add `trading: {schemaVersion: 1}` to the behaviour policy. Optional positive safe integers:

- `offerDurationMs` overrides the world’s `environment.dayLengthMs`. Without either, offers last
  86,400,000 simulation milliseconds (24 hours).
- `maxOpenOffers` (default 1,024) counts residents and visitors together. `maxPlayerOffers`
  (default 128) counts one persona’s offers. Both apply independently in each [place](../../../docs/protocols/places.md).
  The defaults let eight players share a market equally. Each setting is capped at 16,384 to
  bound the sorted list and validation work while allowing 256 Wickerfold-sized markets.

`WorldState.trades` is present
exactly when the policy has trading: the open offers in `tradeId` order, within those limits (genesis has
none). Each is `{tradeId, actorId, give, receiveObjectId, toActorId, want, deadline}`; a visitor's has
`personaId` for `actorId`, and one made to a visitor `toPersonaId` for `toActorId`.

- `give` and `want` are each `{objectId, kind, quantity}`, some of a `food`, `water` or
  [declared](amounts.md) kind, or `{objectId}`, a whole thing with all that is in it.
- `receiveObjectId` is the offerer's store that `want` is poured into. Without it, `want` is a whole
  thing or a declared kind, taken by hand.
- `deadline` is the offer time plus the duration. The kernel records `durationMs` as decimal text
  for policy-independent replay. The caller cannot set it.

What someone holds is what is in their hands (`heldBy`), what a resident carries in or on it, and the
food and water of the [open plot](plots.md#open-plots-and-visitors) a visitor holds. Never a plant,
someone who acts, or, whole, a thing the pack gives a part in its plots or stores: a can, a basket, a well.

- `validateTradingPolicy` and `validateTradeState` throw at `policy.trading...` or `state.trades...`.
- `tradeDisagreement(policy, state)` names the first differing path; the kernel checks it before
  and after every command (`trades.state-matches-policy@1`, `trades.journaled@1`).
- `initialTrades()` is the genesis state.

## Commands and events

All are version-1 actor commands. The effective actor must equal `payload.actorId`, an active actor
that is not walking.

| Command | Payload | Journals |
| --- | --- | --- |
| `trade.offer` | an offer's fields | `trade.offered@1` with the same fields and `durationMs`; nothing moves |
| `trade.accept` | `{tradeId, actorId, receiveObjectId?}` | `trade.settled@1`, which holds all that moved |
| `trade.decline` | `{tradeId, actorId}` | `trade.declined@1`, `{tradeId, actorId, offererActorId}`; nothing moves |
| `trade.withdraw` | `{tradeId, actorId}` | `trade.withdrawn@1` with the same fields |

- An offer names what its actor and its counterpart hold at that moment, of the side's kind.
- Only `toActorId` accepts, in the offerer's space, or declines, from anywhere. Acceptance checks both
  sides again, each paying from what it held before the trade, under the ordinary rules of a transfer
  (quantity, headroom, perishable single batch), of dividing an amount, and of consent.
- A thing goes with all that is in it: each thing in it that was its giver's becomes the receiver's, and a
  third's inside it needs that owner's leave. Nothing is poured into what its receiver hands over.
- `trade.settled@1` is `{tradeId, actorId, offererActorId, receiveObjectId?, moves}`. `moves` is
  `{changes, hands, passes?}`: the amounts divided or poured, whose hands each thing is now in, and what
  became whose.
- Settling, declining or withdrawing removes the offer. Only the offerer withdraws.

## When an offer lapses

`trade.lapsed@1`, `{tradeId, reason, from, to, give, want}`, ends an offer nobody answered:

- `time`: the world reached its `deadline`, which wakes a world at rest.
- `goods`: a side can no longer be delivered. A thing or amount it names is no longer that person's or
  is used up, less of an amount is left in hand than was offered, or a resident party has died. It
  ends with the act that caused it, or as time next passes. Food and water poured both ways from store to
  store come and go: too little there refuses an acceptance (`short`) and ends nothing.

Both are told: a resident perceives it and remembers it, wherever it is, and a visitor reads it among
what they perceived.

## Refusals

| Check | Meaning |
| --- | --- |
| `trade.trading@1` | the world has no trading |
| `trade.actor@1` | wrong, inactive or walking actor, or not the effective actor |
| `trade.offer@1` | unknown or duplicate `tradeId`, or market full |
| `trade.holder@1` | a holder is not the trader's, has the wrong kind, or cannot take a batch |
| `trade.quantity@1` | a side lacks the quantity or its receiver the headroom |
| `trade.reach@1` | the two actors are in different spaces |
| `ownership.consent@1` | a side is [another's](ownership.md#consent), who has not said its trader may |

## Visitor offers

A hand trade keeps each thing’s first placement and updates its last visitor carrier, including contents. The direct recipient remembers a hidden thing. The offer and settlement retain the receiving visitor’s key privately so another member using that persona learns nothing from the transfer.

A visitor's persona trades for itself, never through an actor, and needs no plot. The offerer's roles are
checked as they offer, all else again at acceptance. An offer's id is `visitor-offer-<revision>`.
`isVisitorTradeOffer` tells whose an offer is.

The kernel's `decideVisitorTrade(policy, state, {personaId, spaceId}, action)` returns
`{ok: true, fact, state}` or `{ok: false, code, reason}`, and `applyVisitorTradeFact(state, fact)`
replays a `VisitorTradeFact` without policy.

| Action | Fact |
| --- | --- |
| `{kind: "trade-offer", to, give, giveQuantity?, want, wantQuantity?}` | `{action: "trade-offer", personaId, offer, durationMs}` |
| `{kind: "trade-accept", tradeId}` | `{action: "trade-accept", personaId, tradeId, receiveObjectId?, moves?}` |
| `{kind: "trade-decline", tradeId}` | `{action: "trade-decline", personaId, tradeId}` |
| `{kind: "trade-withdraw", tradeId}` | `{action: "trade-withdraw", personaId, tradeId}` |

- `to` is a resident, by the [public handle](../../kernel/docs/visitor-senses.md) the visitor knows it by
  (its actor id unless the pack hides or groups it), or a persona id. Both stand in one space.
- With a quantity, `give` and `want` are a kind: the visitor's plot's store of it or, without one, the most
  of it in their hands; of a resident, the first store it carries. Or they are the thing the amount comes
  from, such as a satchel in the hands of a visitor with a plot. Without a quantity they are a whole
  thing. The visitor names things by the handles it knows.
- For a visitor accepting a store-to-store exchange, `receiveObjectId` and the offer specify both transfers.
  A visitor trading by hand records `moves`.
- Only the offerer withdraws. Only a `toPersonaId` visitor accepts or declines, a resident's offer too.
- A resident answers an offer made to it only with its own `trade.accept` or `trade.decline`, as its
  [work](work.md#trading) or through its Talk: the world command route refuses `trade.accept`,
  `trade.decline`, `trade.withdraw`, and a `trade.offer` to a visitor. The kernel checks the
  visitor's holders as above, and `trade.settled@1` or `trade.declined@1` then names `offererPersonaId` instead of
  `offererActorId`. A grower cannot withdraw a visitor's offer.

| Code | Meaning |
| --- | --- |
| `no-trading` | the world has no trading |
| `no-plot` | the visitor has nothing that holds the food or water they would give or take |
| `not-here` | the visitor is not where the plot they trade from grows |
| `invalid-quantity` | a quantity is not a whole number of at least one |
| `unknown-party` | `to` is nobody here, or has nothing of that name |
| `offers-full` | the local market or visitor has reached its offer limit |
| `unknown-offer` | no open visitor offer has that id |
| `not-yours` | the visitor may not withdraw or answer that offer, or what a side gives is another's, who has not said they may |
| `out-of-reach` | the two sides are in different places |
| `unknown-kind` | the world has no such kind |
| `too-much` | someone could not carry what they would receive |
| `short` | a side lacks the quantity, or its goods moved |
| `policy-denied` | the mobility policy or a tie keeps one side from giving its goods |
| `full` | a receiving holder cannot take the goods |
