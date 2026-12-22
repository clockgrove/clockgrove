# Plot away report

`plotAwayReport({ events, objectIds, since, until, names? })` tells a returning player what
happened to their plot while they were away. It is pure: no clock, locale or I/O.

- `events` are committed journal events in journal order; each needs `type`, `payload` and
  `simulationTime` (bigint milliseconds). A `WorldEvent` qualifies.
- The window is half-open, `(since, until]`: an event at `since` belongs to the previous report.
- An event is reported when it is material (`materialWorldEvent` from `@clockgrove/domain`, so
  integration bookkeeping such as `growth.integrated` is skipped) and any string anywhere in its
  payload equals one of `objectIds`. A `resource.weather-integrated` event is reported only when
  it collected water.
- `names` maps ids to public names; an id without one is written as itself.

The result is frozen: `{ lines, eventCount }`, one line per reported event. Each line starts with
`Day D HH:MM`, where day 1 begins at simulation time 0 and a day is 86,400,000 ms. Sentences:

| Type | Sentence |
| --- | --- |
| `growth.stage-changed` | `X reached sprout.`, `X ripened, yielding 6 food.` or `X spoiled; 6 food was lost.` |
| `plot.watered` | `A watered X with 2 water.` |
| `plot.granted` | `A allowed B to water and harvest X.`; empty `uses`: `A revoked B's use of X.` |
| `resource.transferred` | `N food moved from X to Y.`, prefixed by the actor when the payload names `actorId` |
| `resource.weather-integrated` | `X collected N water from rain.` |
| any other | `<type> touched X.` |

Missing payload fields degrade to neutral words rather than failing.
