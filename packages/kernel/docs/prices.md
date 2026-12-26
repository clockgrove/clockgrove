# Shop quotes and payments

A [listing](../../domain/docs/shops.md) can include a pricing rule.

```json
{
  "inputId": "yard.oak",
  "lowAt": 1,
  "replacementCost": 2,
  "beliefRef": "scripted:oak",
  "premium": 1,
  "reason": "I doubt I can replace this oak."
}
```

At or below the input threshold, add the replacement cost per unit. Add the premium only if
the seller holds that positive scripted belief about the input at the current simulation time.
That belief can target a declared pricing resource in addition to ordinary utility targets.
`shopPrice(policy, state, stockId)` gives the seller's explanation, available stock and quote.
The reference is for tracing the choice. Only the author's explanation is meant for speech.

`shop.pay` takes schemaVersion 1, actorId (effective payer), payeeId, purseId, tillId,
purpose and quantity. Wages (`wages`) and rent (`rent`) count money. A `sale` counts goods
and adds stockId, receiveId and the agreed unitPrice. Both parties must be at the same location
and hold their respective accounts. Listed stock may also stand loose at the seller's location.

The kernel checks the current quote and both transfers at the command revision. One
`shop.paid` records the money and, for sales, the goods. Replay applies those exact quantities
without re-evaluating beliefs. No scheduled work or outside payment is involved.

An actor can propose `shop.pay` only when its world declares that command and the member
holds the existing world command grant. As for resource transfers, the runtime supplies
quantity one (one good for a sale, one money unit otherwise). Raw member commands are refused.
