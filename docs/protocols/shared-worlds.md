# Author a shared world

Build a small community from the repository checkout. The [example builder](../../packages/simulator/examples/shared-world.ts)
uses the visitor fixture for its map and guest tools. It writes an ordinary pack, including
a first-shift scenario and its reviewed reference. Choose a new output directory.

```sh
node packages/simulator/examples/write-shared-world.mjs station ./station
node scripts/check-world-pack.mjs --pack ./station
node packages/simulator/examples/write-shared-world.mjs monastery ./monastery
node scripts/check-world-pack.mjs --pack ./monastery
```

The first shift checks one resident sale and replay in Node and workerd. The
[ten-day journey](../../apps/runtime/test/shared-economy.journey.test.ts)
also checks every resident's work and return home. Run it with
`pnpm run test:one apps/runtime/test/shared-economy.journey.test.ts`.

## Start with the flow of goods

In [the economy](../../packages/simulator/examples/shared-economy.ts), follow the maker from
the dock to the lab, or from the hives to the kitchen. The rooms connect through
`visitors.spaces[].exits`. Give workers a home, a rest target there, time to walk
and access to the stores. A recipe names its inputs and output. Its
[work kind](../../packages/domain/docs/work.md) binds those to specific piles.
The maker fetches one unit in a bag and makes two goods. The buyer carries money and
a matching basket and seeks the maker while below the pack's target stock.

| Pack | Input → output | Price before, during and after shortage |
| --- | --- | --- |
| Station | Gauze → dressings | 2 → 5 → 2 ration credits |
| Monastery | Honey → cakes | 2 → 4 → 2 pennies |

One example day lasts 60 world minutes. Work ends at minute 30. Three inputs are
available initially. The next shipment transfers twelve from reserve at the start
of day seven. The store runs dry, the shop in the next room sells down its stock
and the listing's replacement cost applies until supplies return. A separate
belief premium needs evidence. To hear the cause, ask the seller “Why has the price
gone up?” while you can see the quote. The answer uses that speaker's visible
reason when it is unambiguous. See [prices](../../packages/kernel/docs/prices.md).

## Open the hall to guests

Use `play_start` and share its invitation with other players for `play_join`.
Read the handles and available actions from `play_look`. Submit actions with
`play_act`. In play time, guests who stay behind need to agree to skip ahead.

- To run a stall, pick up the filter case or candle box and the purse. Give the
  keeper one good and five money units with `amount-give`. Claim each remaining
  pile with `own-claim` and drop it. Use `stall-post` with those stock and till
  handles and a unit price of three. Leave with `play_leave`. When another guest
  sleeps past minute 15, the keeper can buy to replenish supplies. Rejoin with
  your token and read `away.lines` and the till.
- For [a vote](../../packages/simulator/examples/shared-council.ts), join three
  guests before proposing `rate` → `low`. The proposer and one supporter vote
  yes. The keeper weighs lost sales income and votes no. Leave the third guest
  undecided so the four-minute deadline matters. Ask “How did you vote and why?”
  and buy with the latest `stockTag` and price. The setting cuts the base price
  from four to two. Low stock adds one. The listing allows two per person per
  day and shows `remaining` and `renewsAt`.
- To [set personal terms](../../packages/simulator/examples/shared-trust.ts),
  combine delivery rules, hearing, trust between residents and a rent adjustment.
  Offer the keeper two filters or candles before the deadline. Use `make_pass`
  and redeem the pass with `use_pass` on the signed-in account. Check inventory
  and outstanding deliveries. After default, rent rises from three to five with
  the keeper and the pilot who heard about it. The porter still asks three.
- To protect a guest, report a perceived event with `play_report` and mute the
  speaker with `play_mute`. Walk north and up, claim the tower and use `exclude`
  with the other persona's id. The world owner can read the exchange through
  `moderation_reports` and use `moderation_decide` to remove the speaker.
  Muting is private and exclusion applies to the claimed place.

The [stall](../../apps/runtime/test/shared-stall.journey.postgres.test.ts),
[council](../../apps/runtime/test/shared-council.journey.postgres.test.ts),
[sign-in](../../apps/runtime/test/shared-trust.journey.postgres.test.ts) and
[safety](../../apps/runtime/test/shared-safety.journey.postgres.test.ts) journeys
show the tool arguments and expected replies for both packs.
