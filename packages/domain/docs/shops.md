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

For work without a delivery, replace the wages offer's `receiveId` with a service
and a placed target. Use the damaged object for `mend` or the plot's plant for
`plot-water`. Declare only one wage per service and target.

```json
{ "id": "desk", "purpose": "wages", "name": "Mend the desk", "actorId": "yard.cooper", "tillId": "yard.till", "service": "mend", "targetId": "yard.desk", "amount": 4 }
```

Each completed act earns the stated amount, independent of the quantity poured.
