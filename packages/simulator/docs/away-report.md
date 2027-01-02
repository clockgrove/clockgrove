# Plot away report

`plotAwayReport({ events, objectIds, since, until, names?, claim? })` tells a returning player what
happened to their plot while they were away. It is pure: no clock, locale or I/O.

- `events` are committed journal events in journal order; each needs `type`, `payload` and
  `simulationTime` (bigint milliseconds). A `WorldEvent` qualifies.
- The window is half-open, `(since, until]`: an event at `since` belongs to the previous report.
- An event is reported when it is material (`materialWorldEvent` from `@clockgrove/domain`, so
  integration bookkeeping such as `growth.integrated` is skipped, as is `routine.selected`) and any string anywhere in its
  payload equals one of `objectIds`. A `resource.weather-integrated` event is reported only when
  it collected water.
- `names` maps ids to public names; an id without one is written as itself.
- `reader`, when given, is the id of the player reading: it is written `you`, and `You` when it
  starts a sentence.
- `claim`, when given, is the plot's [claim](../../domain/docs/claims.md). Once `until` reaches its
  `warnAt`, a last line outside `eventCount` says `The claim on X lapses at Day 36 00:00 unless it is
  tended.` (`lapseNotice`).

The result is frozen: `{ lines, eventCount }`, one line per reported event. Each line starts with
`Day D HH:MM`, where day 1 begins at [simulation time](../../../docs/world-and-play.md#time) 0 and a day is 86,400,000 ms. Sentences:

| Type | Sentence |
| --- | --- |
| `growth.stage-changed` | `X reached sprout.`, `X ripened, yielding 6 food.` or `X spoiled; 6 food was lost.` |
| `plot.watered` | `A watered X with 2 water.` |
| `plot.claimed` | `A claimed X.` |
| `plot.released` | `A gave up X.`, then `Its crop began again.` when it did |
| `claim.lapsed` | `The claim on X lapsed; it was last tended on Day 1 00:00.`, then `Its crop began again, and 3 food was lost.` |
| `claim.tended` | none: the act has its own line |
| `plot.cleared` | `A cleared X.` |
| `plot.planted` | `A planted X again.` |
| `plot.seeds-gathered` | `A gathered 3 seed from X.` |
| `plot.granted` | `A allowed B to water and harvest X.`; empty `uses`: `A revoked B's use of X.` |
| `resource.transferred` | `N food moved from X to Y.`, prefixed by the actor when the payload names `actorId` |
| `resource.weather-integrated` | `X collected N water from rain.` |
| `trade.offered` | `A offered B 3 water for 1 food.`; a whole thing by its name |
| `trade.lapsed` | `The offer A made B, 3 water for 1 food, lapsed.` |
| `trade.settled`, `trade.declined` | `A traded with B.`; `A declined a trade offered by B.` |
| any other | `<type> touched X.` |

A grower's plot events are journal events. A visitor's acts are not: a caller may report a visitor's
claim, release, clearing or planting under `plot.claimed`, `plot.released`, `plot.cleared` and
`plot.planted`, with `actorId` and `plotId`, as it may report other visitor plot
facts under the types above.

Missing payload fields degrade to neutral words rather than failing.
