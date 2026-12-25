# Trades

Actors trade goods with each other by offer and acceptance. A settled trade is two ordinary
transfers, so it creates and removes nothing.

## Policy and state

Optional `WorldBehaviorPolicy.trading` is `{schemaVersion: 1}`. `WorldState.trades` is present
exactly when the policy has trading: the open offers in `tradeId` order, at most 64 (genesis has
none). Each offer is `{tradeId, actorId, give, receiveObjectId, toActorId, want}`, where `give` and
`want` are `{objectId, kind, quantity}` with a `food`, `water` or [declared](amounts.md) kind and a positive quantity.

- `validateTradingPolicy` and `validateTradeState` throw at `policy.trading...` or `state.trades...`.
- `tradeDisagreement(policy, state)` names the first differing path; the kernel checks it before
  and after every command (`trades.state-matches-policy@1`, `trades.journaled@1`).
- `initialTrades()` is the genesis state.

## Commands and events

All are version-1 actor commands. The effective actor must equal `payload.actorId`, an active actor
that is not walking.

| Command | Payload | Journals |
| --- | --- | --- |
| `trade.offer` | an offer's fields | `trade.offered@1` with the same fields; nothing moves |
| `trade.accept` | `{tradeId, actorId, receiveObjectId}` | two `resource.transferred@1`, then `trade.settled@1` |
| `trade.decline` | `{tradeId, actorId}` | `trade.declined@1`, `{tradeId, actorId, offererActorId}`; nothing moves |
| `trade.withdraw` | `{tradeId, actorId}` | `trade.withdrawn@1` with the same fields |

- An offer names the offerer's `give` holder and `receiveObjectId` (for the `want` goods), and the
  counterpart's `want` holder. Each holder is its actor or carried by it, of the side's kind, and
  never a plant, so trading cannot bypass a [plot](plots.md)'s harvest gate.
- Only `toActorId` accepts, in the offerer's space, or declines, from anywhere. Acceptance revalidates every holder, then runs
  `give` into the acceptor's `receiveObjectId` and `want` into the offerer's `receiveObjectId`
  under ordinary transfer rules (quantity, headroom, perishable single batch). Each side pays from
  what it held before the trade. Either both move or the command is refused.
- `trade.settled@1` is `{tradeId, actorId, offererActorId, receiveObjectId}`; settling, declining or
  withdrawing removes the offer. Only the offerer withdraws.

## Refusals

| Check | Meaning |
| --- | --- |
| `trade.trading@1` | the world has no trading |
| `trade.actor@1` | wrong, inactive or walking actor, or not the effective actor |
| `trade.offer@1` | unknown or duplicate `tradeId`, or 64 offers already open |
| `trade.holder@1` | a holder is not the trader's, has the wrong kind, or cannot take a batch |
| `trade.quantity@1` | a side lacks the quantity or its receiver the headroom |
| `trade.reach@1` | the two actors are in different spaces |
| `ownership.consent@1` | a side is [another's](ownership.md#consent), who has not said its trader may |

## Visitor offers

A [visitor](../../../docs/world-and-play.md#player) persona trades too, never through an actor. Its goods are the can (`water`) and basket
(`food`) of the [open plot](plots.md#open-plots-and-visitors) it holds, while they are in place
(`visitorTradeHolder`); a visitor without a plot has none. A visitor's offer in `state.trades` has
`personaId` instead of `actorId`, and names `toActorId` (a grower) or `toPersonaId` (another
visitor). Between two visitors, either side may instead be a [declared kind](amounts.md) in their
hands; `receiveObjectId` is then `hands`, and acceptance records an `amounts` fact. Acceptance moves only
the things the offer names, and each side must be allowed to `give` theirs: the offerer's roles are checked
as they offer, all else again at acceptance. Its id is `visitor-offer-<revision>`. `isVisitorTradeOffer` tells the two apart.

The kernel's `decideVisitorTrade(policy, state, {personaId, spaceId}, action)` returns
`{ok: true, fact, state}` or `{ok: false, code, reason}`, and `applyVisitorTradeFact(state, fact)`
replays a `VisitorTradeFact` without policy.

| Action | Fact |
| --- | --- |
| `{kind: "trade-offer", to, give, giveQuantity, want, wantQuantity}` | `{action: "trade-offer", personaId, offer}` |
| `{kind: "trade-accept", tradeId}` | `{action: "trade-accept", personaId, tradeId, receiveObjectId}` |
| `{kind: "trade-decline", tradeId}` | `{action: "trade-decline", personaId, tradeId}` |
| `{kind: "trade-withdraw", tradeId}` | `{action: "trade-withdraw", personaId, tradeId}` |

- `to` is a grower, by the [public handle](../../kernel/docs/visitor-senses.md) the visitor knows it by
  (its actor id unless the pack hides or groups it), or a persona id. A grower's `want` holder is the first object of that
  kind, by id, it carries; a visitor's is its plot's. Every party's plot, or the grower, must be in
  the space where the offerer's plot grows, and the visitor stands there.
- An actor's `trade.offer` may name `toPersonaId` instead of `toActorId`: both sides are then food or
  water, and its `want` holder is that visitor's can or basket. The visitor accepts or declines it by the facts above, while the
  offerer still carries both its holders and is not walking.
- Only the offerer withdraws. Only a `toPersonaId` visitor accepts or declines; acceptance checks
  both sides again (holders still the parties' and in place, quantity, headroom) and moves both,
  as two `resource.transferred` reductions, or nothing.
- A grower answers an offer made to it only with its own `trade.accept` or `trade.decline`, as its
  [work](work.md#trading) or through its Talk: the world command route refuses `trade.accept`,
  `trade.decline`, `trade.withdraw`, and a `trade.offer` to a visitor. The kernel checks the
  visitor's holders as above, and `trade.settled@1` or `trade.declined@1` then names `offererPersonaId` instead of
  `offererActorId`. A grower cannot withdraw a visitor's offer.

| Code | Meaning |
| --- | --- |
| `no-trading` | the world has no trading |
| `no-plot` | the visitor holds no plot, or its can or basket is not in place |
| `not-here` | the visitor is not where its plot grows |
| `invalid-quantity` | a quantity is not a whole number of at least one |
| `unknown-party` | `to` is neither a grower nor a visitor holding a plot there, or the grower carries nothing of that kind |
| `offers-full` | 64 offers are open, or 8 of them are this visitor's (`MAX_VISITOR_OFFERS`) |
| `unknown-offer` | no open visitor offer has that id |
| `not-yours` | the visitor may not withdraw or answer that offer, or what a side gives is another's, who has not said they may |
| `out-of-reach` | the two plots are in different places |
| `unknown-kind` | the world has no such kind |
| `too-much` | someone could not carry what they would receive |
| `short` | a side lacks the quantity, or its goods moved |
| `policy-denied` | the mobility policy keeps one side from giving its goods |
| `full` | a receiving holder cannot take the goods |
