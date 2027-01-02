# Work

A pack assigns named work through `policy.utility.work`. At each
[utility decision](../../kernel/docs/utility-decisions.md#work), the resident weighs
eligible acts, walks to a target if needed and attempts the ordinary command as
itself. The command still has to pass its own checks.

## Policy

- Use `schemaVersion: 1`, a positive `weight` in basis points and positive `reach`
  in spatial units. Set `turnMs` for one act and `restMs` for the interval between
  idle looks. Both are simulation durations.
- List `kinds` by unique `kind` and `residents` by unique `actorId`. Each resident
  names its work in a sorted, unique `tasks` list. Each list has the resident
  limit of 64 to bound the work examined at a decision.
- Each kind supplies a name (`kind`), public `words`, `urgency` (1–10000 basis points),
  an `act` and its bindings below. Two kinds can use the same act. An optional
  [`when` condition](utility.md) tests a physical fact at decision time.
- Both work and individual kinds may specify `hours` as `{startMs, endMs}`
  within a day, start inclusive and end exclusive. A kind's hours must fit the
  working day. A kind can instead set `hours` to `"after-market"` to start at the
  declared market’s closing time and continue until the working day ends.
  This requires a `market` window. Without hours a resident can work at any time. Omit all time
  windows in a world with no day cycle.

For example, a baker assigned `bake` can replenish bread while the shelf holds
less than four loaves. The flour and shelf must be at hand under the recipe rules.

```json
{
  "kind": "bake",
  "words": "baking bread",
  "urgency": 7000,
  "act": "amount.make",
  "targetObjectId": "shelf",
  "recipeId": "bread",
  "fromObjectIds": ["flour"],
  "intoObjectId": "shelf",
  "times": 1,
  "when": {"source": "target", "path": ["resource", "quantity"], "op": "lt", "value": 4}
}
```

## Binding ordinary commands

- `amount.make` runs a declared [recipe](amounts.md) at `targetObjectId`, using
  `recipeId`, `times`, `fromObjectIds` and optional `intoObjectId`.
- `resource.transfer` carries a `good` to `targetObjectId` or the resident's
  `storeObjectId`. Specify `quantity` or transfer everything above reserves and
  promises.
- `plot.claim`, `plot.harvest`, `plot.clear`, `plot.plant` and `plot.water` can
  specify `plotId` or consider all [plots](plots.md). A resident may help on a
  visitor's plot for uses in both the holder's grant and the resident's `helps`,
  at half urgency and with that plot's stores. Watering below `below` aims for
  wetness `to` unless rain reaches `unlessRain`. Urgency increases linearly
  with the shortfall up to `dryBonus`.
- `water.draw` fills a vessel at or below `atMost` basis points of capacity
  or to cover a waiting offer. It uses `sourceObjectId` if supplied, otherwise
  the nearest reachable permitted source. An empty vessel adds `emptyBonus`
  to urgency, scaled by the empty fraction. Bonuses must keep urgency at most 10000.
- `shop.pay` buys one unit in person from a listing or player stall. Declare
  [shops](shops.md) and include the currency in the buyer's `goods`. Provide
  carried piles for money and purchases. The buyer looks for goods below
  `keeps`, paying at most the good's `worth` divided by the currency's `worth`.
  Promised money and the currency reserve stay in hand. A hungry buyer with
  no food can buy `food` even outside hours or with a zero food reserve.
- `trade.accept` authorizes weighing incoming offers and making the corresponding
  ordinary response, including decline. It needs [trading](trades.md) and `goods`.

## Trading

`goods` on a resident replaces the work policy's `goods`. Map the same amount
kinds to positive unit values in `worth` and nonnegative reserves in `keeps`.
For whole objects, add a sorted list of `{archetypeId, worth, keeps}` to
`goods.things`, using pinned archetype IDs. Each whole object counts once.
The resident accepts when the goods received are worth at least what it pays
and it can pay without spending reserves or promised stock. A good below its
reserve counts double. It counts stock across carried stores and things
in hand, and declines unpriced goods. Water must fit a declared vessel when one is in use.
A resident may wait for a draw if only water is lacking.

To initiate offers to visiting plot holders, set a `market` window within
the working day and `offerUrgency` on the trade kind. A resident short of
one good offers another it can spare at its own exchange rate. It withdraws
an offer it can no longer keep or no longer needs.

## Work across rooms

Install a visitor map with ways between the rooms. Give each worker a carried
pile for each input and output, initially empty. For example, to move ore from
a pit to a smelter and deliver ingots to a foundry:

- Set the worker's `supplyObjectIds` to the pit's ore pile ids. These are leads.
  Ownership, availability and load limits still apply.
- Give an `amount.make` task a target at the smelter, ore piles there in
  `fromObjectIds`, and the worker's carried ingot pile as `intoObjectId`.
  The worker counts missing inputs at the smelter and stages them there,
  repeating the trip for each load.
- Give a higher urgency `resource.transfer` task the ingot good and the
  foundry's ingot pile as target. It delivers the surplus before making more.

A buyer can name sellers or listed stock in `sellerObjectIds`. Supply and
seller lists are sorted and unique, with at most 64 entries each like tasks.
Residents can also remember a source they saw or learned about. They check
stock and prices locally. An empty source needs fresh evidence before another trip.

With a day and working hours, set `restObjectId` to an object in the resident's
`manner.home`. Closing time sends them there to rest until opening. Without a
day the rest target has no effect.
