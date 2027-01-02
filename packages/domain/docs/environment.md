# Environment policy and state

`WorldBehaviorPolicy.environment` is an optional `EnvironmentPolicy` (`schemaVersion: 1`):

| Field | Contract |
| --- | --- |
| `dayLengthMs` | optional day length, paired with `phases` |
| `phases` | 1 to 64 `{name, startMs, lightBand, drying?, morning?}`; first start 0, strictly increasing starts below the day length, unique names |
| `weatherSegments` | optional cycle of 1 to 64 `{durationMs, rainIntensity?, temperatureBand, chills?}`, repeating |
| `wetThreshold`, `discomfortThreshold` | optional pair in basis points, 1 to 10000, defaults 3000 and 6000 |
| `shelterReflexThreshold` | optional basis points, 1 to 10000; absent means 9000 |

`shelterReflexThreshold` is the wetness at which an actor drops everything to seek shelter; 10000
fires only at full saturation. The day and weather are independent. Omit either or both. Rain defaults to zero.
A phase may set `drying: true` to warm and dry exposed materials. One phase may set
`morning: true` for visitor waits. A segment may set `chills` to `cold` or `freezing`.
Light and temperature band names alone imply none of these effects. Declared cycles start at [simulation time](../../../docs/world-and-play.md#time) 0.

`WorldState.environment` (`phase`, `lightBand`, `nextPhaseBoundary`, `segmentIndex`,
`temperatureBand`, `nextWeatherBoundary`) is present exactly when the policy has an environment.
An omitted cycle has boundary 2^64, beyond simulation time, with `none` for inactive names
and zero for the inactive segment index. Without an environment, encodings and hashes are unchanged.

| Function | Does |
| --- | --- |
| `validateEnvironmentPolicy`, `validateEnvironmentState` | throw `EnvironmentValidationError` at `policy.environment...` or `state.environment...` |
| `deriveEnvironmentState(policy, time)` | the state the policy implies at `time` |
| `environmentDisagreement(policy, state)` | the first differing path |
| `shelterReflexThreshold(environment)` | wetness in basis points that forces shelter, defaulting to 9000 when omitted |

`reduceWorldEvent` applies three version-1 events. `environment.phase-changed` and
`weather.transitioned` update the record at its boundary; `weather.transitioned` also sets
`weather.rainIntensity`. `exposure.threshold-crossed` changes no physical field. The kernel emits
them.
