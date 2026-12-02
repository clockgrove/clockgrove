# Issue 525: rule golden review

I reviewed the conformance-generated bundles with the [golden review workflow](../packages/simulator/docs/conformance.md#golden-review-workflow) (`pnpm run goldens:regenerate`, which rewrote 19 goldens and wrote the new `fixture/goldens/rule-chain.json`).

**The change.** Pack rules now run by default in the scenario engine ([scenarios › Rules](../packages/simulator/docs/scenarios.md#rules)). After a step's command (each advance chunk, command or retry) finishes its kernel calls, each intent its transitions fired runs as an ordinary world command, at its depth, depth-first, in the evaluator's order. Each firing is recorded in `runs[].rules.firings` with its ID (`rule-firing:` and the SHA-256 of the canonical `[worldId, timelineId, ruleId, ruleVersion, triggerKey, intentKey]`), rule, trigger, intent and disposition (`committed`, `refused` with its code, `suppressed` with its reason), and each event of a committed firing carries `ruleFiringId`. `rules.disposition: "recorded-not-executed"` is gone from every golden; `rules.evaluations` gain `depth`. Every golden of every pack changed, because every committed scenario fires at least one rule.

## Method

I decoded each regenerated golden's canonical form and compared each run with its predecessor at the base commit (`origin/main`). Per golden, the tables below give each run's event count and final state hash before and after, and its firings grouped by rule and disposition, with the first firing of each group (IDs truncated; the golden pins them whole). Every change of events, decisions, state and hashes in a run follows from the committed firings listed for it: a committed firing is a kernel command at the end of the step that fired it, with its own events, and everything after it in the run is computed from the state it leaves.

Every run's replay still matches its final state, and every assertion passes. Where a scenario's assertion no longer held, I changed it as listed under its golden: an exact value to the value the world now reaches, an equivalence to `expect: false`, or, for three path assertions whose decision record no longer exists, a removal. See [The question](#the-question) for why these were not instead kept by changing the reference pack's rules.

## Why each rule changes what it changes

- **`beacon.on-choice@1`** (neutral fixture; event `routine.selected`, cooldown 5 ms): every routine choice sets rain to 1000. In `neutral-conformance` the master's two choices each add a committed `world.weather.set`, so its run gains their `weather.changed` events and ends at rain 1000; the choice's own effects (the meal, the drink, seeking water) are unchanged and every assertion still holds. The assertion `rule-intents-not-executed` is now `choice-rule-firing-committed`.
- **`beacon.on-tide@1`** (neutral; schedule every 120000 ms): at 120000 rain is set to 2000, committed.
- **`beacon.rain-rise@1` and `beacon.rain-fall@1`** (new, neutral; event `weather.changed` at rain 3000 and 4000, `maxDepth` 4, no cooldown): `rule-chain` sets rain 3000; the rules answer each other at depths 1, 2, 3 and 4, each a committed weather command. The fourth command's `weather.changed` is evaluated at depth 4, which is not below either rule's `maxDepth`, so both rules' firings are recorded `suppressed: depth` at depth 5 and emit nothing: the chain stops. The `uninterrupted` variant, without the `restart` step, records byte-identical firings.
- **`playground.drizzle@1`** (schedule every 120000 ms): at 120000 rain is set to 2000, committed; `weathered-rock` gains that `weather.changed`.
- **`fixture.on-choice@1`** (reference; event `routine.selected`, cooldown one day): the first routine choice of each day sets rain to 1000; later choices that day are `suppressed: cooldown`. Light rain where the scenario had none wets exposed actors, integrates into plants and water holders and washes surfaces, so needs, comfort, growth, surfaces and the decisions that read them change.
- **`fixture.storm-watch@1`** (reference; event `weather.transitioned`, cooldown one hour): every weather segment transition sets rain to 0 at the end of the step that crossed it. The rain the scenarios' weather schedule begins (9000 at 8769600000 in most of them) therefore stops as soon as it begins: the rain-driven claims of `rain-shelter-comfort`, `surface-marks`, `boundary-walk`, `walk-crossings` and `cedar-growth` no longer occur, and their assertions record that.
- **`fixture.daily-offer@1`** (reference; schedule daily): moves one food from `fixture.household-food` to `fixture.pantry-bin`. It commits when the pantry holds no other batch; otherwise the kernel refuses it `precondition-failed` at `payload.toObjectId` (`resource.perishable-single-batch@1`, a holder keeps one perishable batch), recorded and never retried. A committed offer refills the pantry, which is why `food-decay-and-conservation`'s `pantry-depleted` now finds 1.
- **`fixture.hunger-alarm@1`** (threshold `needs.hunger` rising past 7000) and **`fixture.snack-entered@1`** (geofence `snack-house` entered) move food to the den stash and the snack dish; nearly every firing is refused by the same single-batch precondition (one `snack-entered` firing commits in `boundary-walk` `offline`), and a later one inside the cooldown is `suppressed: cooldown`.
- **Live versus fast-forward.** A firing runs after the transition that fired it (decided on the issue): in a fast-forward at the end of the whole advance, in a live run at the end of its chunk. The same firings therefore run at different simulation times, and every equivalence between a live and a fast-forward run of a scenario with a committed reference firing (`live-equals-fast-forward`, `live-vs-fast-forward-holds`, `physical-causes-equal`, `one-call-equals-hourly`, `single-equals-halves`) now differs and is `expect: false`. The intents and trace stay identical across step sizes, as `evaluateRules` guarantees.

## Changed goldens

### `worlds/fixture/goldens/neutral-conformance.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 23 → 26 | `291717f5092c` → `7806d7de1aaa` | 3 / 0 / 0 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `beacon.on-choice@1` | committed | 2 | `rule-firing:a764d27e2acb…` | event, `eventid_9f19753b06187211…`, 100000 | `world.weather.set` {"rainIntensity":1000} |
| `beacon.on-tide@1` | committed | 1 | `rule-firing:d34bb9c52f27…` | schedule, `1…`, 120000 | `world.weather.set` {"rainIntensity":2000} |

### `worlds/fixture/goldens/rule-chain.json`

New golden.

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | — → 30 | `—` → `09caedf4aa05` | 7 / 0 / 2 |
| `uninterrupted` | — → 30 | `—` → `09caedf4aa05` | 7 / 0 / 2 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `beacon.rain-rise@1` | committed | 2 | `rule-firing:7d59dc57a9ae…` | event, `eventid_12bb8c000463b5b0…`, 100000 | `world.weather.set` {"rainIntensity":4000} |
| `beacon.rain-fall@1` | committed | 2 | `rule-firing:0a6dfe0a3d50…` | event, `eventid_694c4bd9e31ca65d…`, 100000 | `world.weather.set` {"rainIntensity":3000} |
| `beacon.rain-fall@1` | suppressed (depth) | 1 | `rule-firing:4e30cf6bf5be…` | event, `eventid_ba7e2f24cd4c2818…`, 100000 | `world.weather.set`  |
| `beacon.rain-rise@1` | suppressed (depth) | 1 | `rule-firing:c181f39ddd1f…` | event, `eventid_ba7e2f24cd4c2818…`, 100000 | `world.weather.set`  |
| `beacon.on-choice@1` | committed | 2 | `rule-firing:0ee5cc66497e…` | event, `eventid_7f8ad4370cc8c777…`, 100000 | `world.weather.set` {"rainIntensity":1000} |
| `beacon.on-tide@1` | committed | 1 | `rule-firing:d34bb9c52f27…` | schedule, `1…`, 120000 | `world.weather.set` {"rainIntensity":2000} |

Run `uninterrupted`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `beacon.rain-rise@1` | committed | 2 | `rule-firing:7d59dc57a9ae…` | event, `eventid_12bb8c000463b5b0…`, 100000 | `world.weather.set` {"rainIntensity":4000} |
| `beacon.rain-fall@1` | committed | 2 | `rule-firing:0a6dfe0a3d50…` | event, `eventid_694c4bd9e31ca65d…`, 100000 | `world.weather.set` {"rainIntensity":3000} |
| `beacon.rain-fall@1` | suppressed (depth) | 1 | `rule-firing:4e30cf6bf5be…` | event, `eventid_ba7e2f24cd4c2818…`, 100000 | `world.weather.set`  |
| `beacon.rain-rise@1` | suppressed (depth) | 1 | `rule-firing:c181f39ddd1f…` | event, `eventid_ba7e2f24cd4c2818…`, 100000 | `world.weather.set`  |
| `beacon.on-choice@1` | committed | 2 | `rule-firing:0ee5cc66497e…` | event, `eventid_7f8ad4370cc8c777…`, 100000 | `world.weather.set` {"rainIntensity":1000} |
| `beacon.on-tide@1` | committed | 1 | `rule-firing:d34bb9c52f27…` | schedule, `1…`, 120000 | `world.weather.set` {"rainIntensity":2000} |

### `worlds/playground/goldens/weathered-rock.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 18 → 19 | `8cdb7595efe7` → `2443e69456d1` | 1 / 0 / 0 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `playground.drizzle@1` | committed | 1 | `rule-firing:7560e45bedd4…` | schedule, `1…`, 120000 | `world.weather.set` {"rainIntensity":2000} |

Scenario assertions changed:

- `rule-intents-not-executed`: replaced by a committed-firing assertion

### `worlds/fixture/reference/goldens/birth-and-parentage.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 816 → 851 | `99411fac6f49` → `b3cfa1afb8e4` | 36 / 14 / 36 |
| `uninterrupted` | 816 → 852 | `99411fac6f49` → `3fa0002110a9` | 36 / 15 / 33 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 15 | `rule-firing:843673d74c1e…` | event, `eventid_bdff61e187685a3e…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 35 | `rule-firing:71bfc471c936…` | event, `eventid_a6d8a6b82cd01b40…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 13 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 20 | `rule-firing:9b32a15e14ba…` | event, `eventid_44ad44347304d81d…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:cc56d8c7d32f…` | geofence, `9244800000/fixture.depen…`, 9244800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.snack-entered@1` | suppressed (cooldown) | 1 | `rule-firing:0dd7f51a067d…` | geofence, `9244800000/fixture.keepe…`, 9244800000 | `resource.transfer`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:54ed97ab5b65…` | schedule, `108…`, 9331200000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |

Run `uninterrupted`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 15 | `rule-firing:bf3bd3661c2a…` | event, `eventid_2842c62e10b100e9…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 32 | `rule-firing:0e3728cfca2c…` | event, `eventid_5ea67d0fdbbbb687…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 20 | `rule-firing:0ec8f18b05d9…` | event, `eventid_1b43d325185e76b8…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 13 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.hunger-alarm@1` | refused (precondition-failed) | 1 | `rule-firing:93ea8b104fd7…` | threshold, `9849600000/fixture.compa…`, 9849600000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.den-stash"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:3b2804f2462d…` | geofence, `9849600000/fixture.depen…`, 9849600000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.snack-entered@1` | suppressed (cooldown) | 1 | `rule-firing:9f1551b38053…` | geofence, `9849600000/fixture.keepe…`, 9849600000 | `resource.transfer`  |

### `worlds/fixture/reference/goldens/boundary-walk.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 795 → 724 | `3622639c34ef` → `a5154964f323` | 8 / 0 / 3 |
| `offline` | 363 → 386 | `a756a2ec4a0b` → `03f95f06c012` | 10 / 1 / 8 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:6af39903ac6b…` | event, `eventid_c537142c9e165461…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 3 | `rule-firing:44a35133c92f…` | event, `eventid_5d509ad9df8fc0ff…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 2 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 4 | `rule-firing:a2f9f057730b…` | event, `eventid_2720d01cdb2c6e5f…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |

Run `offline`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 3 | `rule-firing:6af39903ac6b…` | event, `eventid_c537142c9e165461…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 8 | `rule-firing:44a35133c92f…` | event, `eventid_5d509ad9df8fc0ff…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 2 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 4 | `rule-firing:ec80c297e460…` | event, `eventid_8f35f68b37182b6e…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:66841361bc02…` | geofence, `8791208025/fixture.keepe…`, 8791208025 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:aba05ea5d9b9…` | geofence, `8834800000/fixture.keepe…`, 8834800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |

Scenario assertions changed:

- `main-rain-stop-events`: 19 -> 0
- `main-herb-replan-events`: 12 -> 0
- `main-dusk-gate-events`: 20 -> 0
- `main-two-day-replan-path`: "payload.at" -> "payload.objectId"
- `main-two-day-replan-check`: "movement.passed-time@2" -> "movement.active-object@1"
- `main-past-decisions-walk-events`: 34 -> 16
- `main-past-decisions-walk-decisions`: 2 -> 0
- `main-past-decisions-walk-mover-waits`: 1 -> 0
- `offline-herb-replan-events`: 12 -> 9
- `offline-past-decisions-walk-events`: 34 -> 21
- `offline-past-decisions-walk-decisions`: 2 -> 0
- `herb-leafs-in-herb-replan`: 1 -> 0
- `live-equals-fast-forward`: expect true -> false
- `physical-causes-equal`: expect true -> false

### `worlds/fixture/reference/goldens/cedar-growth.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 1560 → 1781 | `2dcf4a8f7d34` → `d8a2942eb2d0` | 76 / 10 / 140 |
| `offline` | 1390 → 1448 | `04bdf65587e5` → `38e60f7df8f8` | 58 / 25 / 63 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 21 | `rule-firing:193d9cfdb7d3…` | event, `eventid_05439d71aac61858…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 140 | `rule-firing:5318412bf074…` | event, `eventid_e21dc271f2484816…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 32 | `rule-firing:f87df35b3793…` | event, `eventid_bf4d2c6e8243196f…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | committed | 23 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 9 | `rule-firing:87e70dec81cc…` | geofence, `8899200000/fixture.depen…`, 8899200000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |

Run `offline`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 25 | `rule-firing:193d9cfdb7d3…` | event, `eventid_05439d71aac61858…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 62 | `rule-firing:5318412bf074…` | event, `eventid_e21dc271f2484816…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 32 | `rule-firing:af4e80bf8aed…` | event, `eventid_ca84ad3c3a0c065b…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 23 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.hunger-alarm@1` | refused (precondition-failed) | 1 | `rule-firing:43901a598f00…` | threshold, `10713600000/fixture.comp…`, 10713600000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.den-stash"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:5b613a45b911…` | geofence, `10713600000/fixture.depe…`, 10713600000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.snack-entered@1` | suppressed (cooldown) | 1 | `rule-firing:434fae097c2b…` | geofence, `10713600000/fixture.keep…`, 10713600000 | `resource.transfer`  |

Scenario assertions changed:

- `live-cedar-sapling`: 1 -> 0
- `live-herb-leaf`: 1 -> 0
- `live-herb-flower`: 1 -> 0
- `live-stage-total`: 3 -> 0
- `live-keeper-remembered-snack-dish`: {"$bigint":"10000"} -> {"$bigint":"0"}
- `live-kit-planning-request`: {"ambiguityVersion":1,"candidates":[{"action":{"kind":"stay"},"features":{"U":{"$bigint":"10000"},"health":{"$bigint":"10000"},"hunger":{"$bigint":"4600"},"rain":{"$bigint":"0"},"thirst":{"$bigint":"300"},"uncomfortable":{"$bigint":"0"},"wetness":{"$bigint":"0"}},"score":{"$bigint":"0"}},{"action":{"kind":"seek-shelter","targetObjectId":"fixture.den"},"features":{"U":{"$bigint":"10000"},"expectation":{"$bigint":"0"},"health":{"$bigint":"10000"},"hunger":{"$bigint":"4600"},"perceived":{"$bigint":"10000"},"protection":{"$bigint":"9000"},"rain":{"$bigint":"0"},"remembered":{"$bigint":"0"},"thirst":{"$bigint":"300"},"travelMs":{"$bigint":"0"},"uncomfortable":{"$bigint":"0"},"wetness":{"$bigint":"0"}},"score":{"$bigint":"0"}},{"action":{"kind":"seek-food","targetObjectId":"fixture.den-stash"},"features":{"U":{"$bigint":"10000"},"expectation":{"$bigint":"0"},"freshness":{"$bigint":"2500"},"health":{"$bigint":"10000"},"hunger":{"$bigint":"4600"},"perceived":{"$bigint":"10000"},"rain":{"$bigint":"0"},"remembered":{"$bigint":"0"},"thirst":{"$bigint":"300"},"travelMs":{"$bigint":"0"},"uncomfortable":{"$bigint":"0"},"wetness":{"$bigint":"0"}},"score":{"$bigint":"5750000"}},{"action":{"kind":"seek-food","targetObjectId":"fixture.snack-dish"},"features":{"U":{"$bigint":"10000"},"expectation":{"$bigint":"6000"},"freshness":{"$bigint":"2500"},"health":{"$bigint":"10000"},"hunger":{"$bigint":"4600"},"perceived":{"$bigint":"0"},"rain":{"$bigint":"0"},"remembered":{"$bigint":"0"},"thirst":{"$bigint":"300"},"travelMs":{"$bigint":"24818"},"uncomfortable":{"$bigint":"0"},"wetness":{"$bigint":"0"}},"score":{"$bigint":"23744256"}}],"commandId":"commandid_6435083ebc055e74","condition":{"kind":"unperceived-target","targetObjectId":"fixture.snack-dish"},"fallbackAction":{"kind":"seek-food","targetObjectId":"fixture.snack-dish"},"objectId":"fixture.dependent","policyVersion":"fixture-hall-1/clockgrove.routine-utility@1","requestId":"planning_2262735ddd5232f3","schemaVersion":1,"simulationTime":{"$bigint":"8899200000"},"status":"recorded"} -> null
- `live-kit-planning-request-call`: 5 -> 7
- `live-equals-fast-forward`: expect true -> false

### `worlds/fixture/reference/goldens/death-and-successor.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 1541 → 1606 | `c795d42c2ad4` → `683fd437c0ca` | 65 / 28 / 70 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 28 | `rule-firing:5ee0e5a347c3…` | event, `eventid_4e2ece9cee89c78f…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 69 | `rule-firing:c4e0ab5c54e7…` | event, `eventid_9cad882360f3e071…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 36 | `rule-firing:0a53f6db6e82…` | event, `eventid_c4495ce16e0e64ba…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 26 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.hunger-alarm@1` | refused (precondition-failed) | 1 | `rule-firing:ca09d1381cfa…` | threshold, `10972800000/fixture.comp…`, 10972800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.den-stash"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:fbaee20ee1d4…` | geofence, `10972800000/fixture.depe…`, 10972800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.snack-entered@1` | suppressed (cooldown) | 1 | `rule-firing:cd773d958c81…` | geofence, `10972800000/fixture.keep…`, 10972800000 | `resource.transfer`  |

### `worlds/fixture/reference/goldens/differential-perception.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 35 → 38 | `48360ddc857f` → `8e78b4f1160a` | 3 / 1 / 3 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:12d0ec5e1fbb…` | event, `eventid_70365c2d4d83bfe0…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 3 | `rule-firing:d212c1e1d9a5…` | event, `eventid_9da2265059d3455e…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:1be0429d2291…` | event, `eventid_ab6df0405511a64b…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |

### `worlds/fixture/reference/goldens/favorite-snack-house.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 173 → 182 | `d6644d149b8a` → `f34e24497d11` | 9 / 3 / 7 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 4 | `rule-firing:b3cd9a66a312…` | event, `eventid_b94addb1d8f6aab1…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 7 | `rule-firing:c8b1889ff546…` | event, `eventid_c4faceca0f5bfacf…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 4 | `rule-firing:fa388134d39d…` | event, `eventid_87701f3bd9d81070…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 2 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:b96926935e78…` | geofence, `8899200000/fixture.keepe…`, 8899200000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |

Scenario assertions changed:

- `rule-intents-not-executed`: replaced by a committed-firing assertion

### `worlds/fixture/reference/goldens/fence-gap-portal.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 168 → 176 | `dd2a5874e490` → `799f707ee721` | 8 / 2 / 6 |
| `gate-closed` | 157 → 166 | `8f8c2983e80a` → `857bb9a70984` | 9 / 2 / 7 |
| `gate-hop` | 90 → 94 | `a42f862292df` → `3612fcaad53e` | 4 / 1 / 4 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 3 | `rule-firing:89a6e8d5af62…` | event, `eventid_b5f51842bd3a571b…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 6 | `rule-firing:28f971347f8b…` | event, `eventid_ba7c53ad09ed209d…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 4 | `rule-firing:30545aa92264…` | event, `eventid_eac27ca9fed6c316…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:4fb3d19c9f2e…` | geofence, `8899199999/fixture.keepe…`, 8899199999 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |

Run `gate-closed`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 4 | `rule-firing:903d3254f279…` | event, `eventid_e4af60889af5660a…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 7 | `rule-firing:75e1273a589b…` | event, `eventid_e46411f7d62b0c6c…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 4 | `rule-firing:a4d4411a414a…` | event, `eventid_061e0dc45db19945…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 2 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |

Run `gate-hop`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:425dfba71709…` | event, `eventid_ec08efcee2f9bb17…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 4 | `rule-firing:dfe9167c1f81…` | event, `eventid_5a3bd12c6fcb6bf9…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:e9e8ff428c53…` | event, `eventid_199865f2a79a44b2…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:2820fae089f7…` | geofence, `8766604500/fixture.keepe…`, 8766604500 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |

### `worlds/fixture/reference/goldens/food-decay-and-conservation.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 331 → 397 | `884d2f47a4dd` → `2af04ef6b860` | 15 / 5 / 19 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 5 | `rule-firing:67a7c9a40e27…` | event, `eventid_9b43f63fbee5ad3f…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 19 | `rule-firing:cdcfa32acc51…` | event, `eventid_de0a902b7c29a8a1…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 2 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 8 | `rule-firing:cee302a210e4…` | event, `eventid_d4738ef343b392f1…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 2 | `rule-firing:4a1d43bfef35…` | geofence, `8769600000/fixture.keepe…`, 8769600000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 3 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |

Scenario assertions changed:

- `pantry-depleted`: 0 -> 1

### `worlds/fixture/reference/goldens/learned-snack-dish.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 83 → 102 | `8838586e22b1` → `872ba2fac231` | 3 / 2 / 7 |
| `control` | 73 → 85 | `c240b10e10c8` → `a77175da2250` | 3 / 1 / 7 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:bda550e2b2c9…` | event, `eventid_74f047666e012191…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 7 | `rule-firing:9c9f88ec5551…` | event, `eventid_6efc509d1f0c102f…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:3a8991d3b506…` | event, `eventid_efd84e44c31411ef…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:3833fb554a5d…` | geofence, `8726400001/fixture.keepe…`, 8726400001 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |

Run `control`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:bda550e2b2c9…` | event, `eventid_74f047666e012191…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 7 | `rule-firing:9c9f88ec5551…` | event, `eventid_6efc509d1f0c102f…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:a563f6b1998a…` | event, `eventid_9a57a17452cdc3bb…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |

Scenario assertions changed:

- `belief-formed-cites-meal`: "episode:a5cd09790d187d824176f974c950419d2ed3b00fd27396c88f7129863a13aaa1" -> "episode:b0fd71c87e87ea3ba22ce3a931f7fc03594e6427512cfa71dd7bbbbcc11f30cf"
- `hungry-time`: 8726400000 -> {"$bigint":"8700000000"}
- `hungry-learned-memory-ref`: ["learned:episode:a5cd09790d187d824176f974c950419d2ed3b00fd27396c88f7129863a13aaa1"] -> null
- `control-hungry-time`: 8726400000 -> {"$bigint":"8700000000"}
- `revised-belief`: "belief:48c68890c9bc72810c331fce4e0547713f0c0e49fbbb19fd2012c7d02afc7dc0" -> "belief:759e4cacb8b65c228a89fe45f273abb567d1d9a35bd5b4445f7769a870cbf846"
- `revised-revision`: 2 -> 1
- `revised-cites-emptying`: "episode:8185b0a22084437e9db460a3050e8d36cea37041abf43e1492e18fd952b1a9f5" -> "episode:f1d11c9710d5314894c4885d4bf78d0e77a4afa4a5e74b3cd969b34304d5adc7"
- `revised-confidence`: 2500 -> 7500
- `revised-status`: "contradicted" -> "active"
- `revised-evidence`: "contradicts" -> "supports"
- `revised-links-revision-1`: "belief-revision:6ae30f76883b3bbaf8cb69846f7857df8ee32e87735cf02b6313c13ac7fc7462" -> null
- `next-hungry-target`: "fixture.trash-can" -> "fixture.den-stash"
- `next-hungry-no-belief`: [] -> null

### `worlds/fixture/reference/goldens/months-fast-forward.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 3029 → 3171 | `df5125ce8683` → `afb073c84d98` | 142 / 63 / 106 |
| `halves` | 3033 → 3212 | `fec7fc2b5d23` → `a818807fe60a` | 143 / 63 / 109 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 61 | `rule-firing:b3902c7b2d2c…` | event, `eventid_b1d45606a319784f…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 105 | `rule-firing:e4e8541c5ca4…` | event, `eventid_a62464ee6cb42831…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 61 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 81 | `rule-firing:c11543a1c2d0…` | event, `eventid_583e3bef3ee884fa…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.hunger-alarm@1` | refused (precondition-failed) | 1 | `rule-firing:13a65666049b…` | threshold, `13910400000/fixture.comp…`, 13910400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.den-stash"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:b7f44a768ad7…` | geofence, `13910400000/fixture.depe…`, 13910400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.snack-entered@1` | suppressed (cooldown) | 1 | `rule-firing:9eb4c4d43722…` | geofence, `13910400000/fixture.keep…`, 13910400000 | `resource.transfer`  |

Run `halves`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 61 | `rule-firing:948072f965e8…` | event, `eventid_2f93c0c1b6e12181…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 108 | `rule-firing:aab2dc5e1dce…` | event, `eventid_d3a01e47ffc3999f…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 81 | `rule-firing:4187be6da94e…` | event, `eventid_8a8470bce8e84880…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 60 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.hunger-alarm@1` | refused (precondition-failed) | 2 | `rule-firing:af8211df917e…` | threshold, `9936000000/fixture.compa…`, 9936000000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.den-stash"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:4ece68b60b0c…` | geofence, `9936000000/fixture.depen…`, 9936000000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.snack-entered@1` | suppressed (cooldown) | 1 | `rule-firing:12afd9a46a77…` | geofence, `9936000000/fixture.keepe…`, 9936000000 | `resource.transfer`  |

Scenario assertions changed:

- `schedule-next-due`: 13950586047 -> {"$bigint":"13910400000"}
- `schedule-remaining-due`: 13950586047 -> {"$bigint":"13910400000"}
- `rules-not-executed`: replaced by a committed-firing assertion
- `single-equals-halves`: expect true -> false

### `worlds/fixture/reference/goldens/rain-shelter-comfort.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 106 → 116 | `12f6a3c7a5da` → `8698976e24cc` | 4 / 1 / 10 |
| `offline` | 107 → 123 | `288d5cb7fddc` → `21171c860426` | 5 / 1 / 7 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:45bdd4e660bc…` | event, `eventid_910a020f44134c48…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 10 | `rule-firing:4bd44b1effd8…` | event, `eventid_831e958dd8565c46…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 2 | `rule-firing:d43369073c29…` | event, `eventid_9d1ab74da91c7ba4…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |

Run `offline`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:45bdd4e660bc…` | event, `eventid_910a020f44134c48…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 7 | `rule-firing:4bd44b1effd8…` | event, `eventid_831e958dd8565c46…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 2 | `rule-firing:a5dba6165a58…` | event, `eventid_77bda8042e07f7cc…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:4a1d43bfef35…` | geofence, `8769600000/fixture.keepe…`, 8769600000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |

Scenario assertions changed:

- `exposed-wetness-rises-midway`: 1 -> 0
- `exposed-wetness-rises-live`: 1 -> 0
- `exposed-comfort-falls`: 1 -> 0
- `exposed-final-comfort`: "uncomfortable" -> "comfortable"
- `live-equals-fast-forward`: expect true -> false

### `worlds/fixture/reference/goldens/social-learning.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 230 → 240 | `032b1a9aecca` → `2c9ef3a54e23` | 10 / 5 / 10 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 5 | `rule-firing:c66b9e680bca…` | event, `eventid_112b03ee24056a20…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 9 | `rule-firing:2d5bde105a22…` | event, `eventid_12850c3436fffd9e…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 4 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 5 | `rule-firing:183cdc6f8ef2…` | event, `eventid_661556f4d64138f3…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:7e368125536d…` | geofence, `8985600000/fixture.depen…`, 8985600000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.snack-entered@1` | suppressed (cooldown) | 1 | `rule-firing:7afedf292384…` | geofence, `8985600000/fixture.keepe…`, 8985600000 | `resource.transfer`  |

### `worlds/fixture/reference/goldens/street-dwell.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 162 → 177 | `541b10483fd8` → `06e1f8b8bc6c` | 1 / 0 / 3 |
| `offline` | 99 → 114 | `854db95dbbc5` → `ec949f17dff8` | 1 / 0 / 3 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 1 | `rule-firing:15c4d9752676…` | event, `eventid_8b71b75eca4f8b26…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 3 | `rule-firing:f54907227df4…` | event, `eventid_e9d125f0cb6c22a8…`, 8640000000 | `world.weather.set`  |

Run `offline`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 1 | `rule-firing:15c4d9752676…` | event, `eventid_8b71b75eca4f8b26…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 3 | `rule-firing:f54907227df4…` | event, `eventid_e9d125f0cb6c22a8…`, 8640000000 | `world.weather.set`  |

### `worlds/fixture/reference/goldens/surface-marks.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 487 → 510 | `5f968a15e615` → `b2f12bbd0fee` | 3 / 1 / 5 |
| `one-call` | 190 → 216 | `a6898d28de5a` → `16d86045f72a` | 4 / 0 / 5 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:07aea26975e3…` | event, `eventid_1b686f4ffed7fe35…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 5 | `rule-firing:4ac6b21e544c…` | event, `eventid_839d974cb896a9d3…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:b7a73db45b9a…` | event, `eventid_b40831e5088f03d0…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |

Run `one-call`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:07aea26975e3…` | event, `eventid_1b686f4ffed7fe35…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 5 | `rule-firing:4ac6b21e544c…` | event, `eventid_839d974cb896a9d3…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:8a6206d9280a…` | event, `eventid_28d534355e333508…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |

Scenario assertions changed:

- `main-dependent-smells-scratch-only`: 1 -> 0
- `main-rain-washes-porch-clean`: 1 -> 0
- `main-only-five-crossings`: 5 -> 4
- `one-call-equals-hourly`: expect true -> false

### `worlds/fixture/reference/goldens/walk-crossings.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 2111 → 2168 | `2ec8d92159c1` → `dff253da8795` | 79 / 8 / 134 |
| `offline` | 1528 → 1675 | `82fa74bc0d29` → `0f206fd84483` | 59 / 25 / 74 |
| `no-walks` | 714 → 751 | `cdd0a9aec288` → `9b58644879ed` | 16 / 3 / 29 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 24 | `rule-firing:2567fe1dd53a…` | event, `eventid_e6e2934668e78c44…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 134 | `rule-firing:e8b9a920ec8a…` | event, `eventid_ad5dd8e1d9bfd4c2…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 3 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 33 | `rule-firing:a0094184ebeb…` | event, `eventid_661446c773812ca3…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | committed | 22 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 4 | `rule-firing:8ce593bf6350…` | geofence, `8876400000/fixture.depen…`, 8876400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.hunger-alarm@1` | refused (precondition-failed) | 1 | `rule-firing:bf163bf0ed1d…` | threshold, `10627260000/child_f49de9…`, 10627260000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.den-stash"} |

Run `offline`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 24 | `rule-firing:2567fe1dd53a…` | event, `eventid_e6e2934668e78c44…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 74 | `rule-firing:e8b9a920ec8a…` | event, `eventid_ad5dd8e1d9bfd4c2…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | committed | 2 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 33 | `rule-firing:b85658efed2d…` | event, `eventid_f0ba840e3d60dbd7…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | refused (precondition-failed) | 23 | `rule-firing:be0b763ce836…` | schedule, `103…`, 8899200000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:101dacca6de8…` | geofence, `9071990000/fixture.depen…`, 9071990000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |
| `fixture.hunger-alarm@1` | refused (precondition-failed) | 1 | `rule-firing:5869d9b99073…` | threshold, `10799990000/fixture.comp…`, 10799990000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.den-stash"} |

Run `no-walks`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 5 | `rule-firing:2567fe1dd53a…` | event, `eventid_e6e2934668e78c44…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 29 | `rule-firing:e8b9a920ec8a…` | event, `eventid_ad5dd8e1d9bfd4c2…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 2 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 8 | `rule-firing:a0094184ebeb…` | event, `eventid_661446c773812ca3…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |
| `fixture.daily-offer@1` | committed | 3 | `rule-firing:dfa79f6a712d…` | schedule, `102…`, 8812800000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.snack-entered@1` | refused (precondition-failed) | 1 | `rule-firing:8ce593bf6350…` | geofence, `8876400000/fixture.depen…`, 8876400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.snack-dish"} |

Scenario assertions changed:

- `main-uncomfortable-walk-events`: 26 -> 21
- `main-uncomfortable-mid-walk`: 1 -> 0
- `main-conception-walk-events`: 26 -> 23
- `main-companion-decided-mid-walk`: 1 -> 0
- `main-death-walk-events`: 17 -> 18
- `offline-uncomfortable-walk-events`: 26 -> 21
- `offline-uncomfortable-mid-walk`: 1 -> 0
- `offline-conception-walk-events`: 26 -> 23
- `offline-companion-decided-mid-walk`: 1 -> 0
- `live-vs-fast-forward-holds`: expect true -> false
- `physical-causes-equal`: expect true -> false

### `worlds/fixture/reference/goldens/walk-out-of-den.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 290 → 305 | `f8ba7e80da91` → `3a03b037e346` | 3 / 1 / 5 |
| `offline` | 85 → 103 | `0f9d46aeedd1` → `e76d296338a0` | 3 / 1 / 6 |

Run `main`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:41e7374407a6…` | event, `eventid_6e4e290e944bc390…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 5 | `rule-firing:a89d72b42831…` | event, `eventid_6a4544e8fdf78ace…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:6f9bb9f97e88…` | event, `eventid_102590e73959e28d…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |

Run `offline`:

| Rule | Disposition | Count | First firing | Trigger (kind, key, time) | Intent |
| --- | --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:41e7374407a6…` | event, `eventid_6e4e290e944bc390…`, 8640000000 | `world.weather.set` {"rainIntensity":1000} |
| `fixture.on-choice@1` | suppressed (cooldown) | 6 | `rule-firing:a89d72b42831…` | event, `eventid_6a4544e8fdf78ace…`, 8640000000 | `world.weather.set`  |
| `fixture.daily-offer@1` | refused (precondition-failed) | 1 | `rule-firing:ed82912903cb…` | schedule, `101…`, 8726400000 | `resource.transfer` {"fromObjectId":"fixture.household-food","kind":"food","quantity":1,"toObjectId":"fixture.pantry-bin"} |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:f56fcf54fbc4…` | event, `eventid_7807397f7814f063…`, 8726400000 | `world.weather.set` {"rainIntensity":0} |

Scenario assertions changed:

- `live-vs-fast-forward-holds`: expect true -> false


## Other pins that changed

- `packages/simulator/test/decision-shadow.journey.test.ts`: the decision shadow's final state hash over a copy of the reference pack changed from `bc02a713…` to `51adff57…`, from the same reference firings over its one-day span.
- `packages/simulator/test/scenario/summarised.test.ts`: the section hall's rules now commit, so its live and fast-forward runs differ (`small-vs-aggregate` is `false`); summarised recording still reproduces the full recording, `rules.firings` included.
- The learning journeys (`beliefs.journey.test.ts`, `learned-choice.journey.test.ts`) run their scenarios with `rules: "off"`, so they keep proving #485's learning apart from the rules; the pre-#485 `rain-shelter-comfort` hashes are reached that way, a second journal recorded before this change that replays with rule execution off.
- The Wave 1 long-run documents (`worlds/*/long-runs/`) set `rules: "off"`, as they set `learning: "off"`, for their small-step-vs-aggregate equivalence.

## Native parity: the expected divergence

The native owner executes no pack rules until the native-owner Objective. `apps/runtime/test/world-owner/native-parity.ts` (used by `native-parity.postgres.test.ts` and `native-parity.long-run.test.ts`) and `autonomous-parity.ts` therefore run each scenario with `rules: "off"` and compare the native owner with a pure run of that same document, not with the golden. Against the goldens, the native owner's final state differs in every run above with a committed firing, by exactly those firings; the next Objective removes the opt-out.

## The question

The reference pack's rules were authored as one sample per trigger kind when no intent ran. Run as authored, `fixture.storm-watch` and `fixture.on-choice` rewrite the reference world's weather, and any committed firing breaks the live-versus-fast-forward equivalences. This change takes the literal reading of the issue (every scenario runs with its pack's rules as committed) and records the consequences above, so the reference scenarios no longer prove, with rules on, that an exposed keeper gets wet in the rain (`rain-shelter-comfort`), that rain washes the porch (`surface-marks`), that the cedar grows (`cedar-growth`), that the keeper's snack-dish belief is contradicted (`learned-snack-dish`; still proven with rules off by `beliefs.journey.test.ts`), or that live equals fast-forward. The alternative is to re-author those reference rules (narrow conditions, or intents that leave the world's weather alone) so the scenarios keep their original claims; the PR asks which the owner wants.
