# Ecology envelopes

An optional `clockgrove.ecology-envelope-policy` resource declares exactly `type`,
`schemaVersion: 1`, `windowMs` and `measures`. At most one is allowed; another is
`DUPLICATE_POLICY`. `windowMs` is a positive safe integer of simulation milliseconds.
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
