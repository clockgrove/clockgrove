# Captured external observations

Submit a captured report through the [context ingestion endpoint](context-ingestion.md#request).

A pack can declare one `clockgrove.external-observation-policy` in its `policies` resources.
The captured weather adapter is version 1 and applies to live timelines. The adapter principal
holds `runtime:world-ingest` and `runtime:world-operate` in the source scope. A report is a
`text/plain` UTF-8 JSON fixture of at most 4,096 bytes. The fixture below records 7,200 basis
points of rain intensity.

```json
{"schemaVersion":1,"adapterId":"fixture.weather-capture","sourceId":"fixture.weather-mast","observedAt":"2026-01-01T00:00:04.000Z","rainIntensity":7200}
```

The installed policy binds the adapter version, source and authenticated principal. The policy
below admits reports from one captured weather mast.

```json
{"type":"clockgrove.external-observation-policy","schemaVersion":1,"adapterId":"fixture.weather-capture","adapterVersion":1,"sourceId":"fixture.weather-mast","principalId":"principal-captured-weather","maxAgeMs":3000,"timeMapping":"pack-clock"}
```

After coverage, the world system writes `observation_recorded`. Its observation cites the
raw artifact ID and SHA-256 and records rain intensity (0–10,000 basis points), the report's UTC
millisecond timestamp, the persisted request arrival, source ID and adapter version. Its observation
ID hashes the adapter ID, source ID, observed timestamp and raw SHA-256. The `pack-clock` mapping
records the installed pack digest, the observation and clock resource references, the wall and
simulation epochs, and the rate. It maps the observation to
`simulationEpoch + (observedAt - wallEpoch) × rate` in [simulation milliseconds](../world-and-play.md#time), clamped to the
simulation time range. Reports from a mismatched adapter or source, or later than arrival, fail at
`observe`.

Age is measured at request arrival. An observation older than `maxAgeMs` is recorded as
`stale` and generates no proposal. For fresh evidence, the Workflow proposes
`world.weather.set` version 2 with the observed intensity. The command applies at the current
effective simulation time through the ordinary world command owner. The owner's receipt and event
use the adapter's principal and membership, which currently needs `runtime:world-command`.
The chosen interpretation and accepted or refused outcome cite the normalized observation
separately from the evidence. A refused proposal leaves the world unchanged.

The command ID is derived from the observation ID and command scope. A lost response resumes from
the recorded observation and reuses the existing command receipt. If publication exhausts its
retries with an uncertain result, the request stays in `observation_recorded` for the sweep.
Replay reads only the recorded mapping and world events.

## Preview inspection

A pack author may add `previewCapture` to the observation policy. Its `spaceId` and `actorId` name the audience, and its `report` holds the complete captured report shown above. The report must match the policy’s adapter and source.

In a preview conversation, the designated actor can call `inspect` with the report’s exact identity.

```json
{"capturedWeather":{"adapterId":"fixture.weather-capture","sourceId":"fixture.weather-mast","observedAt":"2026-01-01T00:00:04.000Z"}}
```

The participant needs the fork’s public scene and inspect access as well as ordinary conversation access. The tool returns the frozen report, its resource hash, and the fork’s pack identity as citable evidence. A different timestamp or source yields `capture_unavailable`.
