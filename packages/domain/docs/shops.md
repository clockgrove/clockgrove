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
