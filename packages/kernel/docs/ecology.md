# Resources and growth: food, water, spoilage, plants and processes

## Policy and state

`policy.ecology` is optional and requires `environment`. It is `schemaVersion: 1` with no missing
or extra fields.

| Field | Content |
| --- | --- |
| `perishables` | Required; at most 64 food holders, each with a positive bigint `shelfLifeMs` |
| `plants` | Required; at most 64; 1 to 64 growing light bands (declared by the environment) and 2 to 16 uniquely named stages; first threshold 0, then strictly increasing |
| `waterHolders` | Optional rain collectors (see [Water holders](#water-holders)) |

Durations are at most 2^53 ms. A plant cannot also be a perishable. `state.ecology` follows policy
order: perishable arrival times (null exactly when empty), plant stage, growing time and wetness,
and collector integration. `ecology.state-matches-policy@1` is a precondition and post-state
invariant of every command.

[word-budget]: # (140)

## Closed world

Genesis quantities are the declared initial inventory. A later increase needs one of:

- `resource.weather-integrated@1` collection;
- a declared `growth.stage-changed@1` yield;
- `resource.transferred@1` debiting another holder, as in a
  [trade](../../domain/docs/trades.md);
- a declared finite `resource.boundary-exchanged@1` import
  ([finite boundary trips](containment.md#finite-boundary-trips)) or its purse's
  `resource.boundary-paid@1`;
- `resource.purchase-granted@1` ([purchase grants](containment.md#purchase-grants)).

`resource.purchase-refunded@1`, boundary exports, `plot.watered@1` water and spoiling-stage food
are checked removals.

- `resource.quantity-conservation@1` balances every holder and kind, and the global food and water
  totals, against the command's events. An unjournaled change is refused at
  `state.entities[i].resource.quantity`.
- The ecology invariant also checks weather quantities and plant yields against the policy.
- The check is exported as two pure pieces: `addResourceQuantityChanges` (per-kind and per-holder
  changes) and `checkResourceQuantityConservation` (the verdict from an initial to a final state).
- `resource.offer` and positive `object.create` inventory are refused (`resource.closed-world@1`,
  see [containment](containment.md)). Policy rules cannot declare unbacked creation.

[word-budget]: # (142)

## Systems and ordering

`world.advance` registers spoilage, weather-water and plant-growth systems through the catch-up
registry beside the environment systems. Same-time order: phase, weather, exposure, spoilage,
weather water, plant stage change (each in object-id order), then declared processes, then actor
decisions. [Time](../../../docs/world-and-play.md#time) groups are indivisible. Re-advancing to the same time creates nothing.
`growth.integrated` and zero-delta weather integration are incidental events. Movement and portal
commands run the same systems for time they pass
([spatial movement](spatial-movement.md#world-time-a-move-passes)).

[word-budget]: # (73)

## Food

- Food spoils entirely `shelfLifeMs` after arrival. Consuming to zero clears the arrival time.
- A transfer from a perishable keeps the arrival time; from any other holder, it uses the transfer
  instant.
- A transfer into a perishable holder that already holds food is refused by
  `resource.perishable-single-batch@1` at `payload.toObjectId`.
- `foodFreshnessBasisPoints` returns `floor(10000 × remaining / shelfLife)`, clamped to 0 to 10000,
  or null when empty. `resourceAvailability` is `available` or `unavailable`.
- Water does not spoil.

[word-budget]: # (79)

## Plant growth

- Plant wetness is integrated wherever needs actors are, and before `world.weather.set`, with
  `integrateNeedsWith`. `plot.water` settles it, then raises it
  ([plots](../../domain/docs/plots.md)).
- Millisecond `[t, t+1)` is growing when the light band at `t` is one of the plant's bands and
  wetness at `t` is at least `wetThreshold`.
- `growth.stage-changed` fires at the first millisecond growing time reaches a stage threshold,
  after the plant's `growth.integrated`. The last stage stays.

**Yield.** A non-initial stage may declare `yield: { quantity }`: that many food units go into the
plant's own food holder once, on entering the stage.

- Quantities are positive safe integers; their sum must fit the material range.
- A yielding plant needs a food holder, and its inventory plus remaining yields must fit that range.
  Otherwise `ecology.state-matches-policy@1` refuses at `policy.ecology.plants[i].objectId` or
  `state.ecology.plants[i].stage`.
- Malformed yields and initial-stage yields are `invalid-input` at
  `policy.ecology.plants[i].stages[j].yield` (prefixed `pack.pack.` at kernel validation).
- The yield is optional data on `growth.stage-changed@1`, beside the plant id, stage index and
  name. The event advances the plant and credits its holder atomically, with no extra event.
- Reached stages never yield again; consumed food is not regenerated.
- A `spoils: true` stage removes the plant's food on entry (`spoiled: {quantity}`, omitted at 0).

[word-budget]: # (207)

## Water holders

Optional `ecology.waterHolders` entries are `{objectId, capacity, catchment, evaporationPerHour}`.

- `capacity` is a positive safe integer. `catchment` and `evaporationPerHour` are non-negative safe
  integers (units per hour).
- `catchment` is the rate at rain 10000 and shelter protection 0. Actual collection scales by rain
  and the unprotected fraction. Zero catchment collects nothing.
- The holder must hold water and cannot be a plant.
- An explicitly empty policy list needs an explicitly empty state list. State entries are
  `{objectId, collectionRemainder, evaporationRemainder, integratedAt}`.
- Collection clamps at capacity, discarding overflow. Evaporation clamps at empty with no debt. At a
  shared instant, collection comes first.
- Integer remainders keep live steps and one aggregate advance identical. Every advance settles all
  holders to the returned time.
- A `world.weather.set` override settles every holder under the previous rain first; the held
  intensity then applies until the next weather boundary.
- A resource command settles holders to its instant, so the next advance starts from the changed
  inventory.

`resource.weather-integrated@1` carries `{objectId, collected, evaporated, collectionRemainder,
evaporationRemainder, integratedAt}`. Its reducer credits, debits and records integration
atomically. Material water changes occur at their first due millisecond; other command boundaries
may emit zero-delta incidental events.

[word-budget]: # (197)

## Declared world processes

Optional `policy.processes` declares up to 64 processes:
`{id, principalId, firstAtMs, periodMs, command: {type: "resource.transfer", payload}}`.

- The payload is the ordinary version-1 transfer payload, with `schemaVersion`.
- Ids are 1 to 512 characters without outer whitespace, and unique.
- `firstAtMs` and `periodMs` are positive bigints at most 2^53.
- Bad fields are refused at `pack.pack.policy.processes...`. An explicitly empty list needs an
  explicitly empty `state.processes`.

State entries are `{processId, nextAt}` in policy order. Genesis seeds the first cadence instant at
or after the epoch; earlier occurrences never run. Null `nextAt` means the next occurrence would
overflow simulation time.

- Each occurrence journals `process.command-attempted@1`: process id, deterministic command id,
  next instant, and the exact refusal or null.
- A success also journals the ordinary `resource.transferred@1`. Both name the declared principal,
  use `process:<id>` as effective actor and cite the command as cause. This grants no application
  capability.
- Every attempt runs through the production resource command checks. A refusal consumes the
  occurrence and changes no inventory.
- Processes run in id order, after physical events and before decisions. Each attempt and its
  transfer is one indivisible group under `maxEvents`.
- The process invariant replays the prefix and checks cadence, identity, outcome and cursor.

The runtime wakes for process deadlines through `next_process_due_at` (see the
[runtime runbook](../../../docs/runbooks/runtime.md)).

[word-budget]: # (216)

## Refusals

Frozen, returned, never thrown.

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `pack.pack.policy.ecology` or below (wrong type, missing or extra field, unknown `schemaVersion`, no `environment`, non-positive `shelfLifeMs`, negative `thresholdMs`, bad duration, more than 64 entries or bands, no bands, stage count outside 2 to 16, thresholds not starting at 0 or not increasing, duplicate stage names or ids, a plant that is also a perishable, an undeclared light band) | - |
| `invalid-input` | `partition.state.ecology` or below (wrong shape) | - |
| `invalid-input` | `payload.maxEvents` (a group cannot fit an empty budget) | - |
| `precondition-failed` | `state.ecology`, `state.ecology.perishables[i]`, `state.ecology.plants[i]` and matching policy paths | `ecology.state-matches-policy@1` |
| `precondition-failed` | `payload.toObjectId` (transfer into a perishable holder that holds food) | `resource.perishable-single-batch@1` |
| `invariant-violated` | the same `state.ecology...` paths | `ecology.state-matches-policy@1` |

Changed physical fixtures and scenario references are reviewed through the simulator's
[reference review](../../simulator/docs/conformance.md#reviewing-a-changed-reference); a changed hash
alone is not approval.

[word-budget]: # (166)

## Plant damage and recovery

A pack can declare damage on a plant object as a [surface channel](surfaces.md),
with an interaction that adds damage and a `growth` recovery driver that heals it
during declared growing light bands. This damage does not reduce the plant stage
or its finite food yield. The vegetation journey pins damage, recovery, finite
yield and journal replay across live and bounded catch-up execution.

[word-budget]: # (70)
