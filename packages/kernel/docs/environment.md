# Environment: day/night, weather and exposure

A behaviour policy may carry an optional `environment` record. `world.advance` then emits day/night
phase changes, authored weather transitions and moisture exposure crossings through the catch-up
engine ([scheduler](scheduler.md)). A movement or portal command that moves [world time](../../../docs/world-and-play.md#time) emits the
ones it passes ([spatial movement](spatial-movement.md#world-time-a-move-passes)).

## Policy

`policy.environment`, validated by the domain's `validateEnvironmentPolicy`. No other field is
accepted.

| Field | Value |
| --- | --- |
| `schemaVersion` | `1` |
| `dayLengthMs` | optional positive bigint, at most 2^53, paired with `phases` |
| `phases` | 1 to 64 `{name, startMs, lightBand, drying?, morning?}`; first starts at 0; starts strictly increase and stay below the day length; names unique |
| `weatherSegments` | optional, 1 to 64 `{durationMs, rainIntensity?, temperatureBand, chills?}`; duration a positive bigint at most 2^53; rain an integer 0 to 10000, default 0 |
| `wetThreshold`, `discomfortThreshold` | optional pair in integer basis points, 1 to 10000, defaults 3000 and 6000 |
| `shelterReflexThreshold` | optional, 1 to 10000; wetness at which a routine actor seeks shelter first ([utility decisions](utility-decisions.md)); 9000 when absent |

Phase, light band and temperature band names are pack data (non-empty, at most 512 characters, no
outer whitespace). Each declared cycle starts at simulation time 0. Omit either or both.
Only explicit `drying: true` and `chills: "cold"` or `"freezing"` affect the heat and drying of
[elements](elements.md). At most one phase may mark `morning: true` for visitor waits.
Missing cycles have no transitions or deadlines in simulation time. Without a weather cycle
an override holds until another weather command.

## State and boundaries

`state.environment` is present exactly when the policy has `environment`. It holds `phase`,
`lightBand`, `nextPhaseBoundary`, `segmentIndex`, `temperatureBand` and `nextWeatherBoundary`
(bigint times). `validateEnvironmentState` checks its shape; `environment.state-matches-policy@1`
checks it against the policy.

`deriveEnvironmentState(policy, time)` gives the record the policy implies at `time`:

- Phase: the last one starting at or before `time mod dayLengthMs`. Its boundary is the next phase
  start, or the end of the day.
- Weather: the segment at `time mod cycleLength` in the repeating cycle. Its boundary is the
  segment's end.

A boundary event fires at every phase start of every day (including the day wrap, even with one
phase) and every segment start, at exactly the derived time.

## Events

Version 1, one reducer each, owner `clockgrove.world`:

| Event | Payload | Reducer effect |
| --- | --- | --- |
| `environment.phase-changed` | `phase`, `lightBand`, `nextPhaseBoundary` | Updates those fields; event time must equal the record's boundary |
| `weather.transitioned` | `segmentIndex`, `rainIntensity`, `temperatureBand`, `nextWeatherBoundary`, `rainChange` (`began`, `ended`, `changed`, `unchanged`) | Updates the record and `weather.rainIntensity`; optional `surfaces` settles rain-driven surfaces when it ends an override ([surfaces](surfaces.md)) |
| `exposure.threshold-crossed` | `objectId`, `threshold` (`wet` or `uncomfortable`), `direction` (`entered` or `left`), `wetness` | None; wetness stays in the needs projection |

`resource.event-authority.<world command>@1` allows these events for the world commands.

## Exposure crossings

- `entered` fires at the first millisecond wetness is at or above the threshold; `left` at the
  first millisecond it is below.
- Wetness comes from `integrateNeedsWith`, the same function `integrateNeeds` uses, under the rain
  and shelter protection in force. There is no second formula.
- Wetness is monotonic under constant rain and protection, so the system bisects for the smallest
  millisecond that holds.
- The `wetness` payload is the integrator's value at the crossing.
- Weather boundaries integrate needs (`needs.changed`) except on lazy advances with unchanged rain.

## Engine call

`world.advance` builds `environment.phase@1`, `environment.weather@1` and one
`environment.exposure:<objectId>@1` per needs actor, registers them with `createCatchUpRegistry`, and
calls `catchUpSchedules` for each leg between decision due times.

- Same-time order: phase, weather, exposure crossings, then the decision due then.
- A time group (integrations, phase, weather and crossings at one time) is emitted whole or not at
  all, so every stop leaves the record agreeing with the policy.
- Threshold lookahead is bounded by the remaining event budget.
- When the next group does not fit in `maxEvents`, the call returns `complete: false` with a
  continuation. A group that cannot fit an empty budget is `invalid-input` at `payload.maxEvents`.
  `maxInputs` counts decisions only.

## `world.weather.set` override

The command emits `weather.changed`. Its intensity holds until the next weather boundary, where the
authored segment takes over. Exposure systems and rain collectors model the held intensity until
`nextWeatherBoundary`. Rain-driven surfaces heal under it and are settled on the event's optional
`surfaces` field ([surfaces](surfaces.md)).

The post-state invariant has no pack access. `executeWorldKernel` and `checkWorldInvariants` (via
its optional policy argument) hold the running call's policy in a module slot for that synchronous
call only.

## Refusals

Frozen, returned, never thrown.

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `pack.pack.policy.environment` or below (wrong type, missing or extra field, unknown `schemaVersion`, bad `dayLengthMs` or `durationMs`, 0 or more than 64 phases or segments, first phase not at 0, starts not increasing or past the day, duplicate phase names, rain or thresholds out of range) | - |
| `invalid-input` | `partition.state.environment` or below (wrong type, missing or extra field) | - |
| `invalid-input` | `payload.maxEvents` (a time group cannot fit an empty budget) | - |
| `precondition-failed` | `state.environment` (record without a policy, or the reverse), `state.environment.<field>` (differs from the policy at the state's time) | `environment.state-matches-policy@1` |
| `invariant-violated` | `state.environment`, `state.environment.<field>` | `environment.state-matches-policy@1` |
| `check-error` | `request.systems[i]` (a system throws or returns a non-integer) | `catch-up.system@1`, `catch-up.system-integrate@1` |
| `handler-failed` | `handler` | - |
| `reducer-failed` | `events[i]` | - |

Related: water holders ([resources and growth](ecology.md)); needs, comfort and health
([wellbeing](wellbeing.md)). The `environment` section of the
[evidence reports](evidence.md#evidence-report-files) uses stream `behavior`, seed
`environment-thresholds-v1`.
