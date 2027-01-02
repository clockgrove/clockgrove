# Shops

A pack may add `shops` to its world behaviour policy. For example, a world that declares
`shell` in [amounts](amounts.md) can price a barrel at six shells.

```json
{
  "schemaVersion": 1,
  "money": "shell",
  "listings": [
    { "actorId": "yard.cooper", "stockId": "yard.barrels", "unitPrice": 6 }
  ]
}
```

- Money is a declared kind with `splits: true`. Each price counts whole units and must be a positive
  safe integer. The currency exists only inside this world.
- The seller and stock are placed actors. The stock's effective `clockgrove.resource` gives the
  kind and quantity for sale. An empty pile has no units to sell. A seller or the currency itself
  cannot be stock.
- A seller may list several piles. Each pile appears at most once. The list can be empty and has
  the same limit of 64 as the amounts catalog.

## Trust terms

Add `trustTerms` to `shops` to set up to 64 levels in increasing order.
Each `from` is inclusive, in trust points from 0 through 10000. Only the
highest level reached applies. Missing changes and levels leave amounts alone.

```json
[
  { "from": 0, "price": 2, "purchase": -1, "wages": -1, "rent": 1 },
  { "from": 3000 },
  { "from": 8000, "price": -1 }
]
```

Add the signed whole units to the current price, purchase payment, wage or
rent after votes and supply costs. The minimum is one. Replace a level with
`{ "from": 0, "refuse": true }` to refuse deals including barter until the
next level. Set `equalTerms: true` on a listing or purchase to ignore all
levels for those goods. Player stalls always use their posted prices.

## Terms for players

A listing can name a placed money pile as its `tillId` for player purchases.
Without one, place the stock and a money pile beside the seller at the same
coordinates. Assign the money pile to that character in
[`ownership.belongings`](ownership.md). The pack must have room for the highest
price including any premium in such a pile. At sale time the first available pile in declaration
order that still belongs to the seller and fits the payment receives it.

The resident
can also post up to 64 `playerOffers` under `shops`, the same bound as listings.

```json
[
  { "id": "oak", "purpose": "purchase", "name": "Oak log", "actorId": "yard.cooper", "tillId": "yard.till", "receiveId": "yard.logs", "amount": 2 },
  { "id": "hoops", "purpose": "wages", "name": "Make a hoop", "actorId": "yard.cooper", "tillId": "yard.till", "receiveId": "yard.hoops", "amount": 4 },
  { "id": "room", "purpose": "rent", "name": "Loft rent", "actorId": "yard.cooper", "tillId": "yard.till", "amount": 3 }
]
```

Each offer has a unique id and a public name. A purchase or piecework offer pays the
player the positive whole `amount` from the till for delivering one unit of the kind
held by `receiveId`. That pile can start empty. Rent goes from player to till without
goods. These declarations schedule no transfers. The resident must have needs or a
conversation mode. Keep the resident, till and any stock or receiving pile in one place.

For wages earned by an ordinary act, replace `receiveId` with `when`.

```json
{ "id": "desk", "purpose": "wages", "name": "Mend the desk", "actorId": "yard.cooper", "tillId": "yard.till", "when": { "is": "acted", "act": "mend", "thing": "yard.desk" }, "amount": 4 }
```

Use a declared visitor act and optionally its resolved subject. For example,
`plot-water` names the plant and pays per pour. To pay for bringing a person
out, use `{"is":"thing-in","thing":"yard.keeper","space":"yard.refuge"}`.
The [game conditions](../../world-pack-sdk/docs/visitor-policy/games.md)
`dropped`, `thing-inside`, `thing-state`, `amount`, `player-in` and `player-holds`
also work. Combine them with `all`, `any` and `not` up to 64 nodes per offer.

The first matching resident present after the act pays when the condition
becomes true. A completed act supplies fresh evidence each time. A standing
condition pays again only after it ceases to hold. Declare each condition
once per resident.

## Voted amounts and stall fees

A listing, player offer or stall fee can include a table like this.

```json
{ "bySetting": { "settingId": "rate", "amounts": { "usual": 2, "raised": 4 } } }
```

Give one positive whole amount for every option of the named [commons](commons.md)
setting. The current option replaces the numeric `unitPrice` or `amount` before
the seller adds any replacement cost and belief premium. This includes wages
earned by an act. Looks and settlement read the same current option.

Under `shops`, name at most one receiving pile per place in `stallFees`.

```json
{
  "stallFees": [
    { "tillId": "hall.fund", "amount": 2, "durationMs": 3600000, "warnMs": 600000 },
    { "tillId": "island.fund", "amount": 3 }
  ]
}
```

The pile must have room for the largest fee in the world's money. Its place
sets where the fee applies, including rooms away from the pile. Other places
are free. Give both times in positive world milliseconds, with the warning
shorter than the period. Omit both for a payment made once per person across
the world's once-only sites. See [posting and renewal](../../kernel/docs/prices.md#player-stalls).

## Personal limits

A listing or a `purchase` offer in `playerOffers` may set
`"limit": {"units": 3, "durationMs": 86400000}`. Both numbers are positive safe
integers. Each buyer can buy three units of that listing per world day. An offer
counts units sold to the resident instead. Omit the limit for unrestricted sales.

To pool listings across sellers, add the same `"group": "water"` inside each
limit. Group members must agree on units and duration. For player stalls use
`"stallLimits": [{"kind": "water", "units": 3, "durationMs": 86400000}]`
inside `shops`. Name each kind once and provide divisible, non-currency goods
available for posting. A seller may pass a positive integer `limit` on
`stall-post` up to that ceiling. Purchases count across all stalls of the kind
and against the seller's own cap, even after reposting.

Residents and visitors each have their own allowance. Windows start at world
time zero and renew at exact multiples of the duration. A look adds `remaining`
and `renewsAt` (absolute world milliseconds as a decimal string) to limited
prices. The sale records the charge with its transfers. Current usage travels
with the person. Expired counts stop applying immediately and are discarded on
the next limited transaction. See also [commons recipes](commons.md).
