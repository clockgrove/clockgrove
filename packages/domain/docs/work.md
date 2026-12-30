# Work

A pack gives a resident a day of work with optional `UtilityPolicy.work` (`WorkPolicy`): it tends its
plot, draws water, stores food, helps a visitor and trades. The choice is part of the ordinary
[utility decision](../../kernel/docs/utility-decisions.md#work); no model is asked. It needs
[plots](plots.md).

## Policy

| Field | Contract |
| --- | --- |
| `schemaVersion` | `1` |
| `weight` | basis points, 1 to 10000: weighs a task's need as a meter weight weighs its need |
| `hours` | `{startMs, endMs}`, the working day as times of day, within the day |
| `turnMs`, `restMs` | how long one act takes; how far apart, from the start of work, the times are when a resident with nothing to do looks again |
| `reach` | positive spatial units: how near it works a thing. Drawing also keeps `plots.water.reach` |
| `watering` | `{below, to, unlessRain}` in basis points: a crop drier than `below` is watered up to `to`, unless rain is at `unlessRain` or more |
| `goods` | `{worth: {food, water}, keeps: {food, water}}`: what a unit is worth, and what a resident keeps |
| `market` | optional `{startMs, endMs}` within `hours`: when residents look for a trade. Without it they only answer. Needs `trading` |
| `residents` | at most 64 `{actorId, tasks, helps?, storeObjectId?, goods?}`, sorted by actor id |

- `tasks` is a nonempty, sorted list of `clear`, `draw`, `harvest`, `plant`, `store`, `trade` and
  `water`. `draw` needs `plots.water` and `trade` needs `trading`.
- `storeObjectId` goes with `store`, and with nothing else.
- `helps` lists the plot uses it will put to an [open plot](plots.md#open-plots-and-visitors) whose
  holder asks. `goods` replaces the policy's for this resident.
- `validateWorkPolicy` throws at `policy.utility.work...`. At genesis `workDisagreement` names a
  resident that is no actor, or a store that is no food holder, or is an actor or a plant.

Durations and times are decimal strings in pack JSON.

## What a resident does

Work adds seven `RoutineAction` kinds: `clear-plot`, `draw-water`, `harvest-plot`, `plant-plot`,
`store-food` and `water-plot`, each with a `targetObjectId`, and `trade`, which has none. Each act is
an ordinary command, so every rule for that command holds and a task it would refuse is no option.

| Task | When | Need |
| --- | --- | --- |
| harvest | the crop holds food | 9500 |
| plant | the plot is `fallow` with seed in store | 9000 |
| clear | the crop is spent and there is seed to plant | 8500 |
| answer an offer, or withdraw its own | see below | 8000 |
| water | the crop is below `watering.below`, the can holds water and it is not raining | 4000, to 7500 when bone dry |
| draw | the can is half empty, or an offer waits for water | 1500, to 3000 when empty |
| store | food above `keeps`, once the market has ended | 1000 |
| offer | within `market` | 500 |

On a visitor's plot a need counts half, so its own plot comes first. There it uses the plot's own can
and basket.

It draws at the nearest source that holds water, that the draw's own rules allow and that it can walk to.

## Trading

- It accepts an offer when what it gets is worth at least what it pays, and it can pay from what it
  neither `keep`s nor has promised in an open offer of its own. A good it holds less of than it keeps is worth double to it.
- It deals in food and water alone: it declines an offer of a whole thing or a [declared kind](amounts.md) on either
  side, and leaves standing one it made in talk.
- It lets an offer wait while only water is lacking and it can still draw some that day. It declines
  any other, and one whose goods have moved.
- Within the market, a resident short of one good and with the other to spare offers a visitor an even
  swap by its own worths. It has one offer open at a time, and a visitor one resident's offer at a
  time, and only to one whose plot grows in its own space. It spends nothing it has offered, on its
  plot or otherwise, and withdraws an offer it can no longer keep from its spare goods, no longer
  needs, or whose visitor's goods are no longer in its space. The offer's id is
  `resident-offer-<32 hex digits>`, a hash of the resident and the time, so it never shows a resident's id.
- An offer is answered at the resident's next look: at most `restMs` after its last one, in `hours`.
