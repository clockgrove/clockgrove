# Wickerfold

Wickerfold is a sample farming neighbourhood: one village space (`wick.village`) with two lanes
of garden plots, Lantern Lane and Millbrook Row, and a green with a well, two rain barrels and a
weathervane. Twenty-four growers (`wick.<name>`) each own one plot (`wick.plot-<name>`), whose
crop is an ecology plant (`wick.crop-<name>`) that starts as a seed. Each grower carries a water
can (`wick.can-<name>`, 10 water) and an empty basket (`wick.basket-<name>`); the seed commands
put both in the grower's inventory. The village larder (`wick.larder`) stands on the green. Crops grow [while their owners are away](../../docs/world-and-play.md#time), ripen into a finite
yield, and spoil if nobody harvests them. Neighbours help under a plot grant, trade over the fence,
and sell produce to the Lowwater Exchange, a finite market beyond the map that pays in water.

A harvest also yields seed into the plot's store, and each grower's plot starts with one seed. Once
a crop is spent (spoiled, or picked clean with no yield to come) its owner, or a neighbour they
allow, clears the plot and plants it again from that store. A grower beside the well or a rain
barrel refills the can they carry, up to its 10 water.

Growers act only through the `wick.tend@1` capability (plot claim, release, grant, water, harvest,
clear and plant, water draw, trade offer,
accept, decline and withdraw, and boundary exchange, each bound to the acting grower). It binds no bare
`resource.transfer`, which names no actor: goods leave a grower's basket or can only by that grower's
own command or a trade they offered or accepted. They
have needs but no hunger, thirst or routine repertoire, and wear oilskins (rain protection 10000), so
their days are all [work](../../packages/domain/docs/work.md), with no model. From six to six each
waters a dry crop unless it rains hard, refills its can, harvests, clears and plants again, and answers
offers. From noon to four, one short of food or water makes a visitor an offer; after four they carry
spare food to the larder. Selling to the Exchange and granting a neighbour stay the player's
commands. The weathervane holds `wick.sky-reading@1` (weather). The rule
`wick.cloudburst-eases` and Bettany's memory of the well satisfy the engine-contract coverage; the
scenarios run with rules off and the utility policy gives memories no weight.

In a [private world](../../docs/protocols/private-worlds.md) started from this pack, time runs on its
own or [moves with play](../../docs/protocols/time-with-play.md), as the starter says. There, rain
wakes a sleeper.

## Open plots on the green

The green also has four open plots that no grower owns: the Stile bed and the Hawthorn bed
(quickcress) and the Penny Trellis and the Tinker Trellis (copperbean), `wick.plot-green-1` to
`wick.plot-green-4` with crops `wick.crop-green-<n>`. Each has its own watering can
(`wick.can-green-<n>`, 10 water) and empty basket (`wick.basket-green-<n>`) standing beside it,
carried by nobody. Visitors claim one plot each, water it from its can, harvest into its basket and
let other visitors help. Each yields 1 seed per food and starts with 1 seed, so a visitor clears a
spent bed and plants it again, and refills its can (up to 10 water) at the well or a barrel. A
grower who holds no plot may claim a free one. Twelve
growers will help on one when its holder asks, each with the uses in its `helps`, such as Tamsin,
who does all four, and Corwin, who only waters. The visitor policy sets `sharedGuests`, so
guests share the village, and offers two narrator voices. The green's beds are at least 10 metres
from any grower, and a grower with no needs never seeks their cans or baskets. Unwatered, they
grow on the rain alone, as the growers' dry crops do.

By the well lie a flask, a satchel of cakes and a willow whistle, which any visitor may pick up, so one
without a plot has something to [trade](../../packages/domain/docs/trades.md).

Visitors trade what they hold and their plot's water and food with each other, or offer it to a grower. Growers
speak in an `interpreted` voice, and the actor-command policy `wick.actor-commands` lets a grower's
own Talk propose `trade.accept`, its plot commands (`plot.claim`, `plot.grant`, `plot.water`, `plot.harvest`,
`plot.clear` and `plot.plant`) and `water.draw`, one call a turn and nothing else. Watering and
harvesting through Talk move one unit. Its day of work runs the same commands. So a grower answers an offer and tends its plot only through
its own capability. A guest asks aloud with `play_act`'s `talk`; a world member Talks in private.

The perception policy `wick.perception` lets every grower see and hear 40 metres, the whole village.
Growers remember what they are told, and a grower who hears another say it knows it too. The visitor
policy's `unavailable` line is what a grower says when it cannot answer a guest.

## Claims that end

A holder may give a plot up from anywhere, and an untended claim lapses after 35 days
([claims](../../packages/domain/docs/claims.md)); any act on the plot, by its holder or a helper,
starts the 35 days again. The holder is told from 7 days before. Either way the crop restarts from
seed, any food on it is lost, and the plot is free. The growers' own plots follow the same rule from
the first day. A grower's working day tends its plot, so its claim goes on; one left untended for 35
days is lost all the same. They, or another grower without one, can claim it back through Talk
(`plot.claim`); a visitor cannot, since it has no can or basket. `plot.release` is bound to the
capability but not offered in Talk, so no one can talk a grower out of a plot.

## Draw Wickerfold

The [look](picture/look.json) describes the scratchy ink and watercolour used to make the
AI-generated paintings. The signs, well and weathervane are painted into six backdrops.
The media factory chooses one by light and sky, then places transparent pieces for the people,
plots and stores. Cracked earth is dry, dark earth is wet. A bare ripe plant has been picked.
The caption gives details without their own painting, including how full a can or the larder is.

From the checkout root after `pnpm install --frozen-lockfile`, draw the farm locally with no
model calls. Choose an output directory outside the pack.

```sh
WICKERFOLD_OUTPUT="$PWD/.scenario-outputs/wickerfold" pnpm run test:one apps/media-factory/test/wickerfold.journey.test.ts
```

Open `strip.png` there for four consecutive days or compare `day.png`, `evening.png` and
`night.png` with their `-rain.png` counterparts. The journey advances the village, places
three other visitors and gives the player the flask at each observation. It draws what the
player sees at 780 pixels wide. Omit `WICKERFOLD_OUTPUT` to check without saving images.

## Scenarios

- `wickerfold-day`: Bettany grants Corwin watering and harvest, and the growers water at six and refill
  at the well. Dellis, who has no grant, is refused at her plot. By one the quickcress is picked and
  replanted. Emmeline offers Corwin 1 food for 3 water and is accepted; Hollis asks Dellis 9 water for
  1 food and is declined. Bettany sells 1 at the Lowwater Exchange. Then the weathervane reads a
  cloudburst (rain 10000), which the rule records an intent to ease.
- `wickerfold-month`: the growers live thirty days unasked. On the eleventh the quickcress growers each
  sell 2 at the Exchange. Its first step ends after two days, where the check of every way to deliver
  time stops. Each kernel call takes at most 256 decisions, under half a day, so a native owner
  answers each within its 30 s limit. Its replay must match. Its recording is summarised, since every grower
  perceives every act.
- `long-runs/long-run-30-days`: the growers live thirty days unasked, in daily live steps and as one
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
| Can | 10 water, capacity 10 | One full watering per can; a draw fills it to 10 |
| Seed | 1 per food harvested; 1 per grower's plot at the start | Enough to replant after any harvest, and once without one |
| Claim lapse | 35 days untended, told 7 days before | Longer than the slowest crop, which ripens late in the month on one watering, and a week to come back in |
| Draw reach | 5 m | Beside: the barrels are 4.2 m from Merrow and Ansel; no grower starts within 5 m of the well |
| Working day, market | 06:00 to 18:00, 12:00 to 16:00 | Crops grow and ripen in the bright band |
| One act, a rest | 5 min, 30 min | An idle grower looks up on the hour and half hour, so it answers an offer within half an hour |
| Watering | below 3500 up to 5000, not in rain of 5000 or more | Above the growth threshold of 3000, and one can's worth |
| Worth, keeps | food 3, water 1; 2 of each | The Exchange pays 3 water for a food |
| Quickcress | sprout 2 h, ripe 6 h (yield 3), spoiled 30 h | A one-day crop for the day scenario |
| Copperbean | sprout 6 h, leafing 24 h, ripe 48 h (yield 6), spoiled 96 h | Ready in about ten days on one watering and the rain |
| Moonmarrow | sprout 12 h, leafing 48 h, ripe 96 h (yield 10), spoiled 168 h | A slow crop that ripens late in the month |
| Well | 1200 water, not a rain collector | A finite store for refilling cans |
| Rain barrels | capacity 30, catchment 1 an hour, evaporation 0 | Lidded barrels that fill over a rainy spell and then stop collecting |
| Satchel, flask | 6 food; empty | Enough for a few trades by visitors without a plot, and something to take water in |
| Lowwater Exchange | food, absorbs 240, supplies 0, pays 3 water per unit from a 600 purse | Selling is finite and the market never sends food back |

Growth times are growing hours, counted only while the crop is both lit and wet enough. Carried
cans and baskets sit half a metre from their grower. If they sat at the same point, a seek
with no need would tie with staying put, and the tie would go to the seek.

All names, places, crops and text in this pack are original to Clockgrove.
