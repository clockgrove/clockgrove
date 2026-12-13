# Ecology observation

`POST /v1/runtime/ecology` takes the version-1 `ObservationRequest` (tenant, world, timeline and
space). It authenticates the bearer and requires `runtime:world-observe` and the `public_scene`
privacy category, following [world observation](living-yard-observation.md). Foreign scopes refuse;
the read writes nothing.

`EcologyObservation` contains version 1, the four scope IDs, `privacyClass: "public_scene"`,
canonical decimal `revision` and `simulationTime`, and:

- `weather`: public `rainIntensity` in basis points.
- `resources`: current-scene `{objectId, kind, quantity}` records, with kind `food` or `water`.
- `vegetation`: current-scene canonical plant records (`objectId`, `stage`, decimal `growingMs`,
  `wetness`, decimal `wetnessRemainder` and `integratedAt`).
- `envelope`: `{status: "not_configured"}` without an installed envelope declaration; otherwise
  `{status: "unavailable", reason: "complete_window_measurements_unavailable"}`. Declaration
  presence never proves an inside/outside result: complete-window operational measurements are
  unavailable. No private counters or actor needs are returned.

`decodeEcologyObservation` rejects unknown/missing fields, invalid decimals, duplicate object IDs
and invalid quantities or basis points. The SDK exports it and `WorldClient.readEcology`, which
checks response scope. The argument-free text command `ecology` prints the complete decoded result
as labeled JSON; a refusal leaves input open. Refusal codes follow world observation.
