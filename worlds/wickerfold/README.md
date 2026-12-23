# Wickerfold

Wickerfold is a sample farming neighbourhood: one village space (`wick.village`) with two lanes
of garden plots, Lantern Lane and Millbrook Row, and a green with a well, two rain barrels and a
weathervane. Twenty-four growers (`wick.<name>`) each own one plot (`wick.plot-<name>`), whose
crop is an ecology plant (`wick.crop-<name>`) that starts as a seed. Each grower carries a water
can (`wick.can-<name>`, 10 water) and an empty basket (`wick.basket-<name>`); the seed commands
put both in the grower's inventory. Crops grow while their owners are away, ripen into a finite
yield, and spoil if nobody harvests them. Neighbours help under a plot grant, trade over the fence,
and sell produce to the Lowwater Exchange, a finite market beyond the map that pays in water.

Growers act only through the `wick.tend@1` capability (plot grant, water and harvest, trade offer,
accept and withdraw, and boundary exchange, each bound to the acting grower). It binds no bare
`resource.transfer`, which names no actor: goods leave a grower's basket or can only by that grower's
own command or a trade they offered or accepted. They
have needs but no hunger, thirst or routine repertoire, and wear oilskins (rain protection 10000), so
they never act on their own. The weathervane holds `wick.sky-reading@1` (weather). The rule
`wick.cloudburst-eases` and Bettany's memory of the well satisfy the engine-contract coverage; the
scenarios run with rules off and the utility policy gives memories no weight.

## Open plots on the green

The green also has four open plots that no grower owns: the Stile bed and the Hawthorn bed
(quickcress) and the Penny Trellis and the Tinker Trellis (copperbean), `wick.plot-green-1` to
`wick.plot-green-4` with crops `wick.crop-green-<n>`. Each has its own watering can
(`wick.can-green-<n>`, 10 water) and empty basket (`wick.basket-green-<n>`) standing beside it,
carried by nobody. Visitors claim one plot each, water it from its can, harvest into its basket and
let other visitors help. No grower can tend them. The visitor policy sets `sharedGuests`, so
guests share the village, and offers two narrator voices. The green's beds are at least 10 metres
from any grower, and a grower with no needs never seeks their cans or baskets. Unwatered, they
grow on the rain alone, as the growers' dry crops do.

Visitors trade their plot's water and food with each other, or offer it to a grower. Growers
speak in an `interpreted` voice, and the actor-command policy `wick.actor-commands` lets a grower's
own Talk propose `trade.accept` (one call a turn) and nothing else, so a grower answers an offer
only through its own capability. The guest MCP tools include no Talk; a world member Talks.

## Scenarios

- `wickerfold-day`: Bettany grants Corwin watering and harvest on her quickcress plot, Corwin
  waters it from his can, and the crop ripens by noon. Dellis, who has no grant, is refused at
  harvest. Corwin and Bettany harvest, trade a quickcress for 4 water, and Bettany sells 3 at the
  Lowwater Exchange for 9 water. Then the weathervane reads a cloudburst (rain 10000), which the
  rule records an intent to ease.
- `wickerfold-month`: every grower waters their own plot once, then the village is left for ten
  days. The copperbean growers harvest 6 each and sell 4 each at the Exchange. Then the month runs
  out. Quickcress spoils unharvested and the moonmarrows ripen. Its replay must match.
- `long-runs/long-run-30-days`: thirty days of rain-only growth, in daily live steps and as one
  aggregate, which must match.

## Authored numbers

All numbers are authored choices for this sample, not measurements of real crops or weather.

| Number | Value | Reason |
| --- | --- | --- |
| Day, light | 24 h; dark 00:00, bright 06:00, dim 18:00 | Crops grow only in the bright band, so a day has 12 growing hours at most |
| Weather | 3 dry days, then 2 days of rain at 10000 | A short repeating cycle in which rain alone gives a few growing hours |
| `decisionIntervalMs` | 5 days | Growers make no needs decisions, so a long interval keeps the month fast. Wetness rates are per interval |
| `wetnessPerInterval` | 10000 (2000 a day in full rain) | Two days of rain take a dry crop to 4000, above the growth threshold of 3000 |
| `dryingPerInterval` | 7000 (1400 a day when dry) | Three dry days undo the rain, so wetness does not build up over the month |
| `wetThreshold` | 3000 | A crop grows only while its wetness is at least this |
| `wetnessPerWaterUnit` | 500 | A full can (10 water) brings a dry crop to 5000, growable for about a day and a half |
| Can | 10 water | One full watering per can |
| Quickcress | sprout 2 h, ripe 6 h (yield 3), spoiled 30 h | A one-day crop for the day scenario |
| Copperbean | sprout 6 h, leafing 24 h, ripe 48 h (yield 6), spoiled 96 h | Ready in about ten days on one watering and the rain |
| Moonmarrow | sprout 12 h, leafing 48 h, ripe 96 h (yield 10), spoiled 168 h | A slow crop that ripens late in the month |
| Well | 1200 water, not a rain collector | A finite store for refilling cans |
| Rain barrels | capacity 30, catchment 1 an hour, evaporation 0 | Lidded barrels that fill over a rainy spell and then stop collecting |
| Lowwater Exchange | food, absorbs 240, supplies 0, pays 3 water per unit from a 600 purse | Selling is finite and the market never sends food back |

Growth times are growing hours, counted only while the crop is both lit and wet enough. Carried
cans and baskets sit half a metre from their grower. If they sat at the same point, a seek
with no need would tie with staying put, and the tie would go to the seek.

All names, places, crops and text in this pack are original to Clockgrove.
