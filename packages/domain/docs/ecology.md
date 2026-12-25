# Ecology policy and state

`WorldBehaviorPolicy.ecology` is an optional `EcologyPolicy` (`schemaVersion: 1`) that requires
`environment`. Each list holds at most 64 entries.

| Field | Entry |
| --- | --- |
| `perishables` | `{objectId, shelfLifeMs}`, a food holder |
| `plants` | `{objectId, growingLightBands, stages}`; 2 to 16 stages `{name, thresholdMs}`, the first at 0, the rest strictly increasing |
| `waterHolders` (optional) | `{objectId, capacity, catchment, evaporationPerHour}` ([Weather water holders](#weather-water-holders)) |

`WorldState.ecology` holds each perishable's `arrivedAt` (`null` when empty) and each plant's
`stage`, `growingMs`, `wetness`, `wetnessRemainder` and `integratedAt`. It is present exactly when
the policy has ecology.

- `validateEcologyPolicy` and `validateEcologyState` throw `EcologyValidationError` at
  `policy.ecology...` or `state.ecology...`.
- `ecologyDisagreement(policy, state)` names the first differing path.
- `foodFreshnessBasisPoints(holder, now)` is `floor(10000 × remaining shelf life / shelf life)`: 0 at
  `arrivedAt + shelfLifeMs`, `null` for an empty holder.
- `resourceAvailability(resource)` is `"available"` for a positive quantity, else `"unavailable"`.

`reduceWorldEvent` applies `resource.spoiled` (removes a holder's food), `growth.stage-changed`,
`growth.integrated` and `resource.weather-integrated`, all version 1. Transfer, consume and retire
keep perishable arrival times.

[word-budget]: # (172)

## Finite plant yield

A noninitial stage may declare `yield: { quantity }`: a positive safe integer of food, added once to
the plant's own `food` holder when growth enters that stage. A yielding plant needs a food holder.
Its inventory plus all remaining yields must fit the safe-integer range. `ecologyDisagreement`
reports a missing or incompatible holder at the plant's policy path, and too little headroom at its
state stage path.

`growth.stage-changed@1` carries the optional `yield` with `objectId`, `stageIndex` and `stageName`.
The reducer adds the food atomically with the stage change and refuses unsafe amounts. The last
stage never repeats, so waiting or emptying the plant never yields again. Transfers may move the
food to a perishable holder.

A noninitial stage may instead declare `spoils: true` (never with `yield`). Entering it removes all
the plant's food atomically: the event carries `spoiled: {quantity}`, absent when the plant held
none.

[word-budget]: # (148)

## Weather water holders

A water holder must have a water resource and cannot be a plant. `capacity` is a positive safe
integer. `catchment` and `evaporationPerHour` are nonnegative safe-integer water units per hour.
Catchment is measured at rain intensity 10000 and shelter protection 0. Collection scales by rain
intensity and by `10000 - protection`, both basis points.

`EcologyState.waterHolders` follows policy order (an empty list when the policy declares one) with
`{objectId, collectionRemainder, evaporationRemainder, integratedAt}`, all bigints but the id.

- Remainders keep fractional collection and evaporation between commands.
- Collection stops at capacity; the overflow and its remainder are discarded.
- Evaporation removes only existing water and clears its remainder at empty, so an empty holder
  accrues no debt.
- Collection runs before evaporation when both fall due at the same millisecond.
- `integratedAt` must equal world [simulation time](../../../docs/world-and-play.md#time), so commands change inventory only after all
  prior weather is applied.

`resource.weather-integrated@1` carries `{objectId, collected, evaporated, collectionRemainder,
evaporationRemainder, integratedAt}` and applies them atomically.

[word-budget]: # (162)

## Declared process inventory causes

Optional `policy.processes` declares scheduled off-screen principals, at most 64. Each has a unique
`id`, a `principalId`, positive bigint `firstAtMs` and `periodMs` (at most 2^53), and a
`resource.transfer` or [`amount.settle`](amounts.md#rules-over-world-time) command with its version-1 payload. `state.processes` holds `{processId,
nextAt}` in policy order. Genesis picks the first cadence instant at or after its epoch.

`process.command-attempted@1` advances the cursor and records the command identity with its success
or refusal. Success journals the ordinary transfer from existing inventory; failure changes no
quantity. The kernel validates the command on the ordinary path and attributes it to the declared
principal ([kernel ecology](../../kernel/docs/ecology.md)).

[word-budget]: # (101)

## Closed-world resource causes

Genesis quantities are the initial inventory. Every later increase in a food or water holder needs
a journaled cause:

- rain collection;
- a finite plant-stage yield, also after [replanting](plots.md#open-plots-and-visitors);
- an ordinary transfer from an existing holder, or a settled [trade](trades.md);
- a declared finite boundary exchange, or its purse payment;
- a [recipe or rule](amounts.md) that makes it.

Spoilage, spoiling stages, evaporation, consumption, discard and [plot](plots.md) watering are
journaled removals. Actors and processes use the
same transfer validation. The ecology policy has no `sources` field; pack validation refuses one,
even empty. An unbacked `resource.offer`, an `object.create` with positive resource quantity, and a
rule that would do either cannot create material. Create an empty holder and transfer into it. The
journal names the physical cause; command attribution names the actor or process.

[word-budget]: # (137)

## Declared boundary exchanges

Optional `policy.boundaryExchanges` declares off-map sources and sinks, at most 64. Each entry is
`{id, name, kind, supply, absorb, actorIds}`:

| Field | Contract |
| --- | --- |
| `id`, `name` | at most 512 characters |
| `kind` | `food` or `water` |
| `supply`, `absorb` | nonnegative safe-integer lifetime quotas; exporting never replenishes supply |
| `actorIds` | 1 to 64 unique actors |
| `payment` | optional `{kind, perUnit, purse}`; positive `perUnit`, lifetime `purse` |

`state.boundaryExchanges` holds `{boundaryId, supplyRemaining, absorbRemaining}` in declaration
order, plus `purseRemaining` exactly with `payment`. Genesis sets them from the quotas; each
exchange or payment debits one. An empty declaration has an empty state.

`boundary.exchange` is an actor command for one atomic trip. It journals `boundary.departed`,
`resource.boundary-exchanged` and `boundary.returned` at one simulation instant; there is no travel
time or off-map actor. The exchange records source id and name, actor, holder, kind, direction and
quantity. Imports credit the holder and debit supply; exports debit the holder and absorption. The
actor must be eligible, active and the command's effective actor. The holder must be its own
resource or carried through containment. Headroom and perishable-batch rules still apply.

A paying boundary's export names `paymentObjectId`, another holder of the actor's, and journals
`resource.boundary-paid@1` crediting quantity times `perUnit` from the purse
([finite boundary trips](../../kernel/docs/containment.md#finite-boundary-trips)).

[word-budget]: # (220)
