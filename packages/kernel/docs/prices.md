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
and adds stockId, receiveId and the agreed unitPrice. Resident parties must hold their respective
accounts. Buying work can settle a visible listing anywhere in the same space.
Other payments require both residents at the same location. Listed stock and the designated or owned till may also stand
loose at the seller's location. For a player stall, the posting authorizes one unit at its price
in its space while the two piles remain the owner's. The absent owner is the payee.

The kernel checks the current quote and both transfers at the command revision. One
`shop.paid` records the money and, for sales, the goods. Replay applies those exact quantities
without re-evaluating beliefs. For [buying work](utility-decisions.md#work), the decision
runs this command directly. A stall sale records the posting owner and full witnesses,
and clears the posting when the last unit sells. The owner's away account can name a
known buyer when someone witnessed the sale.

An actor can propose `shop.pay` only when its world declares that command and the member
holds the existing world command grant. As for resource transfers, the runtime supplies
quantity one (one good for a sale, one money unit otherwise). Raw member commands are refused.

## Player stalls

In a world with shops, claim a divisible pile of goods and a pile of the world's money.
Put both down in the same space. Use these `visitor.commons` actions while joined.

- `stall-post` takes `stockId`, `tillId` and a positive whole `unitPrice`. Posting replaces
  your previous stall. A world holds at most 64 player stalls alongside its resident listings.
- `stall-buy` takes the visible `stockId`, the posted `unitPrice`, and your held `purseId`
  and `receiveId` (a pile of the same goods). One act buys one unit. Both transfers replay
  together. A stale price or insufficient funds moves nothing.
- `stall-withdraw` ends your posting. Selling the last unit also ends it.

Where a fee applies, the look shows `stallFee` with the current amount, currency,
paid status and any duration and deadline. Include the quoted `fee` and a held
`purseId` on the first paid post. One fact records the transfer and posting.
A changed amount, short purse or unavailable receiving pile refuses the whole act.

Repost for free while paid, even after withdrawal or selling out. To extend
a timed posting, supply `renewFee` and `purseId` instead. The new period starts
at the paid deadline. During the warning period the keeper sees the remaining
time. At the deadline the posting stops counting toward the limit, disappears
from sale and leaves a closure notice for the keeper. This uses world time on
read and replay, so an idle world needs no wake. Neither pile moves.

Leaving the world does not close a stall. The piles must remain loose in that space and
belong to the seller at purchase time. Normal claim lapse rules still apply.

## Personal terms

For shops with [trust terms](../../domain/docs/shops.md#trust-terms), pass
the buyer's id as the fourth argument of `shopPrice`. Reads and commands
use `withDealEvidence` with the current private deeds, ties and policies.
The resident's regard at world time selects the level, independently of
their answer to requests. A missing tie uses authored or stranger trust.
Refused offers appear in `shopRefusals` with a reason. Sale stories in
these worlds omit amounts. The stock revision tracks shared changes and
payment also checks the person's amount. Resident wage and rent payments
use the posting for the paying or receiving resident and till when posted.
Unposted amounts remain caller-specified unless the resident refuses.

## Resident quotes

A lit guest look shows `quotes` for stock still available when both seller and goods are
visible and known. Each quote gives the stock handle, money kind, unit price and `speakers`
with public handles and reasons. The seller speaks first. Pricing may include
`dissent: { actorId, reason }` from another placed resident. That resident speaks only
when visible and known and the seller adds the belief premium. Private belief references
stay out of the look.
When a visitor asks why the price changed, the speaker can repeat a single unambiguous
reason from those visible quotes. Asking reveals no additional listings.

## Buying and working for residents

Each quote includes a `stockTag`. A private random UUID from the world
installation salts the stock identifier, quantity and last change revision.
Each committed world command compares the available count and effective unit price
per listing. A change, even one reversed by a later command, invalidates the old
tag. Unrelated activity leaves it valid. One private `visitor.holding` fact
records the latest revisions for replay without consulting the seller's beliefs. Only the tag leaves the
visitor read. Without the salt, buying from that listing is unavailable. Use `play_act` with `kind: "shop-buy"`,
`stockId`, `stockTag` and `unitPrice` from that quote, plus your held `purseId` and
`goodsId` (a matching receiving pile). A changed price or stock count refuses the
purchase and gives the current price while the listing remains visible.

For `shopOffers`, pass `offerId`, `unitPrice` and `purseId`. Use `shop-rent` to pay
rent. For `shop-sell` (purchase) and `shop-work` (wages), add the held `goodsId`
to deliver one unit. The pack chooses the resident's accounts. Each accepted act
records both sides in one commons fact. Replay uses that fact without repricing.
Visible residents tell their latest purchase or sale in `saleStories`, without
identifying the other party. For player trades only the resident participant receives a sale perception.
For resident sales both parties remember the exchange. Other residents remember it
only with full sight of the transaction. Their story reports the quantity and unit
price. Each resident takes their latest story on departure, arrival or return.
Rent and wages produce no sale story or sale episode.

For a service wage, hold a purse and complete the [posted work](../../domain/docs/shops.md).
The performer must finish in the resident's room with the till available. The first eligible held purse in
object id order receives the wage. If none can receive it, the work is refused
without spending materials. A following commons event records payment for replay in the same commit.
There is no separate `shop-work` claim for services.
