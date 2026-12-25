# Ecology envelopes

An optional `clockgrove.ecology-envelope-policy` resource declares `type`,
`schemaVersion: 1`, `windowMs` and `measures`, with optional `controls`. At most one is allowed; another is
`DUPLICATE_POLICY`. `windowMs` is a positive safe integer of [simulation milliseconds](../../../docs/world-and-play.md#time).
`measures` contains exactly the eight entries below, each exactly `{ min, max }`.
Both bounds are nonnegative safe integers, inclusive, with `min <= max`.
The pack chooses its window and bounds; the engine supplies no default envelope.

| Measure | Unit |
| --- | --- |
| `population` | Living actors at sampling time |
| `foodAvailability` | Total edible quantity in native resource units at sampling time |
| `averageUnmetNeeds` | Mean unmet needs in integer basis points, 0–10000, at sampling time |
| `shelterUse` | Share of living actors using shelter in integer basis points, 0–10000, at sampling time |
| `eventVolume` | Journaled events during the declared window |
| `modelCalls` | Model calls during the declared window |
| `dormantActivations` | Dormant actor activations during the declared window |
| `storageGrowth` | Storage growth in bytes during the declared window |

`parseEcologyEnvelopePolicy` returns a frozen typed declaration. Both `validateWorldPack`
and `buildWorldPack` validate the resource. Missing and unknown fields are `MISSING_FIELD`
and `UNKNOWN_FIELD`; malformed values and reversed bounds are `INVALID_POLICY`, with the
precise field path. Resource hashes commit the declaration into the built artifact.
This SDK contract validates envelopes only; measurement, intervention and operator controls
are separate runtime behavior. Declaring an envelope never creates or corrects resources.


## Control declarations and window evaluation

`controls` maps any subset of the eight measure names to namespaced rule IDs. Missing
controls are report-only. The pack chooses which producing or consuming rule to stop;
the SDK never adds resources, changes needs or selects an implicit correction.

`evaluateEcologyEnvelopes(policy, measurements, disabledRuleIds)` evaluates one complete
window supplied by the host, in the fixed measure order above. Measurements include all
eight nonnegative safe integers, with ratios bounded to 10000. Inclusive bounds return
`inside`; any violation returns `outside` with its value, bounds and control state
(`undeclared`, `disabled` or `proposed`). Enabled declarations propose the existing
`DisableRule` command payload, once per distinct rule ID. A disabled control still reports
the violation and proposes no command. Inputs remain unchanged; output is frozen.

This function does not gather measurements, authorize, attribute, execute or journal
commands. Real host integration must supply the declared simulation window and route
proposals through the existing attributed world-command path. These declarations and
reports alone are not proof that a running world trips an intervention.
