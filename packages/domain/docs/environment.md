# Environment policy and state

`WorldBehaviorPolicy.environment` is an optional `EnvironmentPolicy` (`schemaVersion: 1`):

| Field | Contract |
| --- | --- |
| `dayLengthMs` | day length |
| `phases` | 1 to 64 `{name, startMs, lightBand}`; first start 0, strictly increasing starts below the day length, unique names |
| `weatherSegments` | 1 to 64 `{durationMs, rainIntensity, temperatureBand}`, repeating |
| `wetThreshold`, `discomfortThreshold` | basis points, 1 to 10000 |
| `shelterReflexThreshold` | optional basis points, 1 to 10000; absent means 9000 |

`shelterReflexThreshold` is the wetness at which an actor drops everything to seek shelter; 10000
fires only at full saturation. Both cycles start at [simulation time](../../../docs/world-and-play.md#time) 0.

`WorldState.environment` (`phase`, `lightBand`, `nextPhaseBoundary`, `segmentIndex`,
`temperatureBand`, `nextWeatherBoundary`) is present exactly when the policy has an environment.
Without one, encodings and hashes are unchanged.

| Function | Does |
| --- | --- |
| `validateEnvironmentPolicy`, `validateEnvironmentState` | throw `EnvironmentValidationError` at `policy.environment...` or `state.environment...` |
| `deriveEnvironmentState(policy, time)` | the state the policy implies at `time` |
| `environmentDisagreement(policy, state)` | the first differing path |
| `shelterReflexThreshold(environment)` | the declared threshold, or 9000 |

`reduceWorldEvent` applies three version-1 events. `environment.phase-changed` and
`weather.transitioned` update the record at its boundary; `weather.transitioned` also sets
`weather.rainIntensity`. `exposure.threshold-crossed` changes no physical field. The kernel emits
them.

[word-budget]: # (240)
