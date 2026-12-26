# Opening run declaration

A pack author can reserve world time between seeding and the visitor's arrival. For one hour
under the pack's own rules, include this field in `manifest.json`.

```json
{"openingRun": { "durationMs": { "$bigint": "3600000" } }}
```

The SDK reads a positive bigint in simulation milliseconds. The clock epoch plus the duration
must fit in signed 64-bit simulation time. An invalid duration gives `INVALID_CLOCK_POLICY`
at `manifest.openingRun.durationMs`. The only optional member is `alternatives`. For example,

```json
{"openingRun":{"durationMs":{"$bigint":"6000"},"alternatives":[{"id":"hall.silent","skipRule":"hall.ring","occurrence":1}]}}
```

Give up to eight choices unique namespaced ids. Each omits one executable command
of a pack rule, counting from one in execution order. Target the move to stay put,
the opening to leave a door shut, or the strike to silence a bell. Every run starts
at the same seed. A missing occurrence or identical ordered event trace is unchanged.
Build records each run, its SHA-256 over run, resume and cognitiveEvents, and the
first differing event index (zero based), types and earliest simulation time.
Pack check repeats the runs. Authors cannot supply outcomes or memories.

The declaration changes the pack's content hash. It leaves the seed projection at genesis.
Omit `openingRun` for an ordinary birth. The visitor policy's `opening` text is independent.

[word-budget]: # (225)
