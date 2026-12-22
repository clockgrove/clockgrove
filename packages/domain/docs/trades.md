# Trades

Actors trade goods with each other by offer and acceptance. A settled trade is two ordinary
transfers, so it creates and removes nothing.

## Policy and state

Optional `WorldBehaviorPolicy.trading` is `{schemaVersion: 1}`. `WorldState.trades` is present
exactly when the policy has trading: the open offers in `tradeId` order, at most 64 (genesis has
none). Each offer is `{tradeId, actorId, give, receiveObjectId, toActorId, want}`, where `give` and
`want` are `{objectId, kind, quantity}` with a `food` or `water` kind and a positive quantity.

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
| `trade.withdraw` | `{tradeId, actorId}` | `trade.withdrawn@1` with the same fields |

- An offer names the offerer's `give` holder and `receiveObjectId` (for the `want` goods), and the
  counterpart's `want` holder. Each holder is its actor or carried by it, of the side's kind, and
  never a plant, so trading cannot bypass a [plot](plots.md)'s harvest gate.
- Only `toActorId` accepts, in the offerer's space. Acceptance revalidates every holder, then runs
  `give` into the acceptor's `receiveObjectId` and `want` into the offerer's `receiveObjectId`
  under ordinary transfer rules (quantity, headroom, perishable single batch). Either both move or
  the command is refused.
- `trade.settled@1` is `{tradeId, actorId, offererActorId, receiveObjectId}`; settling or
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
