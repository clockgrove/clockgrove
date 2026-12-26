# Opening run declaration

A pack author can reserve world time between seeding and the visitor's arrival. For one hour
under the pack's own rules, include this field in `manifest.json`.

```json
{"openingRun": { "durationMs": { "$bigint": "3600000" } }}
```

The SDK reads a positive bigint in simulation milliseconds. The clock epoch plus the duration
must fit in signed 64-bit simulation time. An invalid duration gives `INVALID_CLOCK_POLICY`
at `manifest.openingRun.durationMs`. No other member is allowed, including authored outcomes
or memories.

The declaration changes the pack's content hash. It leaves the seed projection at genesis.
Omit `openingRun` for an ordinary birth. The visitor policy's `opening` text is independent.

[word-budget]: # (110)
