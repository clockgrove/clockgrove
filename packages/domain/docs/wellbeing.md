# Wellbeing policy and state

Declare `clockgrove.actor` on a trait or archetype to participate in resident actions and decisions.
Its state is `{integratedAt, meters}`. An empty array describes a resident without needs.
Each of up to 16 meters has a unique `name`, initial `value`, `remainder` and `perInterval`.
For example, a crew member can start with this actor state in a pack resource.

```json
{"integratedAt":{"$bigint":"0"},"meters":[{"name":"sleep","value":0,"remainder":{"$bigint":"0"},"perInterval":100,"urgent":5000,"harm":8000,"relief":"rest","reliefPerUnit":3000}]}
```

Rates, values and optional decision `weight` (default 10000) use basis points per decision interval
or basis points. Optional positive thresholds `urgent` and `harm` are independent. With wellbeing,
either makes the actor uncomfortable and only harm reduces health. Causes are sorted meter names.
Food, water and rest relief subtract `reliefPerUnit` per unit or rest decision. A meter with
`rain: true` grows in proportion to unprotected rain and loses `dryingPerInterval` in proportion
to the dry fraction. Use `relief: "shelter"` to seek cover.

Optional `policy.wellbeing` declares `schemaVersion: 1`, `healthLossPerInterval`,
`healthRecoveryPerInterval` and `criticalHealth`. It works independently of environment.
Its state holds one entry per actor in object-id order with `objectId`, `health`, `healthRemainder`,
`comfort`, `integratedAt` matching the actor and optional `danger`. Player rates and thresholds
are separate. Player serving amounts are optional `hungerReliefPerUnit` and `thirstReliefPerUnit`
in wellbeing. Plants and players use the top-level wetting and drying rates.

`reduceWorldEvent` applies four version-1 events, which the kernel emits:

- `wellbeing.integrated` replaces health, its remainder and `integratedAt` (which must
  never go backwards). Optional `danger` records the current space, entry time and next warning
  index (`null` once spent). A null danger clears exposure. Omission preserves it. The event
  alone carries the warning text in `dangerWarning`.
- `needs.threshold-crossed` `{objectId, need: string, value}` and
  `health.threshold-crossed` `{objectId, threshold: "critical", direction: "entered" | "left",
  health}` change no physical field.
- `comfort.changed` `{objectId, comfort, causes}` sets the entry's comfort.
