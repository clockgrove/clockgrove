# Issue 525: rule golden review

I reviewed the conformance-generated bundles with the [golden review workflow](../packages/simulator/docs/conformance.md#golden-review-workflow) (`pnpm run goldens:regenerate`, which rewrote 19 goldens and wrote the new `fixture/goldens/rule-chain.json`).

**The change.** Pack rules now run by default in the scenario engine ([scenarios › Rules](../packages/simulator/docs/scenarios.md#rules)). Each intent a rule emits runs as an ordinary world command at its firing's own simulation time, after that time's transitions, at its depth, depth-first, in the evaluator's order. Each firing is recorded in `runs[].rules.firings` with its ID (`rule-firing:` and the SHA-256 of the canonical `[worldId, timelineId, ruleId, ruleVersion, triggerKey, intentKey]`), rule, trigger, intent and disposition (`committed`, `refused` with its code, `suppressed` with its reason), and each event of a committed firing carries `ruleFiringId`. `rules.disposition: "recorded-not-executed"` is gone from every golden; `rules.evaluations` gain `depth` (and `endpoint` for a threshold and geofence pass). Every golden changed, because every committed scenario fires at least one rule, and the reference pack gained one object (below).

## Method

I decoded each regenerated golden's canonical form and compared each run with its predecessor at the base commit (`origin/main`). Per golden, the tables below give each run's event count and final state hash before and after, its firings by disposition, and, for its first run, its firings grouped by rule and disposition with the first firing of each group (IDs truncated; the golden pins them whole). Every change of events, decisions, state and hashes follows from the committed firings listed: each is one `resource.transfer` (reference pack) or `world.weather.set` (neutral and playground packs) command at its firing's time, with its own event, and everything after it is computed from the state it leaves. Every run's replay still matches its final state, and every assertion passes.

## Live and fast-forward stay equivalent

The owner's decision (2026-12-01) is that a firing happens at the same simulated point, in the same order, whether the world runs live or fast-forwards. The engine meets it in three ways:

- **A firing runs at its own time.** Before each advance call the engine runs the advance through the kernel as a pure look-ahead, finds the first time (from now on) at which an event or schedule rule emits, and stops the advance there; the firing then runs from the state just after that time's transitions, and the advance continues. A live chunk and a fast-forward therefore stop at the same firing times. The chunk is recorded once in `commands`, with `parts` when it was stopped, its parts' calls and events summed.
- **Threshold and geofence rules read mode-independent endpoints.** They compare two states, so they are evaluated only where every mode stops (a command's or firing's call, an advance's target, a firing time), against the state at the previous such point. A live run's extra chunk boundaries never change what they see.
- **Learning is not moved by the stops.** The calls of a stopped chunk read the learned cognition the chunk started with, as the uncut call would.

With rules executing, every equivalence the scenarios declared before this change holds again with `expect: true`: `live-equals-fast-forward` (boundary-walk, cedar-growth, rain-shelter-comfort, street-dwell, walk-crossings, walk-out-of-den), `physical-causes-equal` (boundary-walk, walk-crossings), `single-equals-halves` (months-fast-forward), `interrupted-equals-uninterrupted` (birth-and-parentage) and `surfaces-one-call` (surface-marks). `rule-firing.journey.test.ts` › "runs each firing at its own time, so live and fast-forward runs commit the same firings" checks it directly on walk-out-of-den.

## The reference rules, re-authored

The reference pack's five rules were trigger-kind samples whose intents never ran (rain 0 on every weather transition, rain 1000 on every routine choice, food moves refused by the single-batch precondition). Per the owner's decision they are re-authored: each keeps its trigger and budget, and its one intent now moves one unit of water from `fixture.household-water` into `fixture.rule-tally`, a new rule-owned water holder in the disconnected household store (archetype `fixture.water-source-kind`, quantity 0). Nothing perceives or reads the store, so the tally counts committed firings without changing what the residents see or do. Across all goldens no reference firing is refused.

| Rule | Trigger it demonstrates | Effect |
| --- | --- | --- |
| `fixture.storm-watch@1` | event `weather.transitioned`, cooldown one hour | one water into the tally per weather transition |
| `fixture.on-choice@1` | event `routine.selected`, cooldown one day | one water into the tally for the first routine choice of a day; later choices that day `suppressed: cooldown` |
| `fixture.daily-offer@1` | schedule, daily | one water into the tally each day |
| `fixture.hunger-alarm@1` | threshold `needs.hunger` rising past 7000, cooldown one day | one water into the tally when a resident's hunger crosses 7000 |
| `fixture.snack-entered@1` | geofence: `fixture.dependent` enters `snack-house`, cooldown 12 hours | one water into the tally when the dependent enters the snack house |

`fixture.snack-entered` names the dependent rather than any resident: with every resident, it fired in `rain-shelter-comfort` and `cedar-growth` only in the fast-forward run, because the keeper's hungry choice already differs between their live and fast-forward runs on `main` (the snack dish versus the trash can, learned cognition settling at each live chunk). Those equivalences filter out movement, so the difference was invisible until a rule read it.

Adding the tally changes the reference pack's seed projection (`expectedSeedProjectionHash` `aeb375b6…` → `fc11ef5c…`). `beliefs.journey.test.ts` replays its journal recorded before #485 on the pack it was recorded with (the same pack without the tally) and with rule execution off, and reaches the hashes it recorded.

## Scenario assertions

The reference scenarios are back to their claims on `main`. Every assertion the previous revision of this change had changed or removed is restored. The following values changed, each for a reason that leaves the claim intact:

- `cedar-growth`: the scenario is `main`'s, with the four assertions issue 523 added; each holds with rules executing.
- `familiar-neighbour` (issue 541, added on `main` after this change began): the decay assertions read the same revisions at new indices: `first-week-decay-familiarity` and `first-week-decay-time` 115 → 98, `second-week-decay-familiarity` and `second-week-decay-time` 116 → 117, `first-week-decay-trust` 117 → 99 (`second-week-decay-trust` stays at 118). Their values are unchanged. Every relationship revision keeps its magnitude, time and revision number. The fold emits an edge's decay revisions in the kernel call whose end passes their time, and the `later` advance is now stopped at each firing time, so the decay revisions are recorded in earlier calls, in time order among the harm revisions, not at the end of the uncut advance.
- `learned-snack-dish`: `belief-formed-cites-meal`, `hungry-learned-memory-ref` and `revised-cites-emptying` cite the same meal and emptying episodes under new IDs (`episode:b0fd71c8…`, `episode:f63ddf2b…`): an episode's provenance cites the partition revision, which the earlier tally commands advance. The belief, its revisions and the choices are unchanged (`beliefs.journey.test.ts` pins them).
- `months-fast-forward`: `food-transferred` counts every `resource.transferred`, now 205 household transfers and 206 tally transfers (411), and the new `rule-tally-transfers` pins the 206. `rules-intents-recorded` and `rules-trace-length` read the first rule evaluation, which now ends at the first firing (1 intent, 3 trace entries; it covered the whole span when nothing ran). `hunger-alarm-cooldown` is 11642400000, the endpoint at which the threshold is now read. `rules-not-executed` becomes `on-choice-firing-committed`.
- `favorite-snack-house`: `rule-intents-not-executed` becomes `on-choice-firing-committed`.
- `neutral-conformance` (`rule-intents-not-executed` → `choice-rule-firing-committed`), `weathered-rock` (→ `drizzle-firing-committed`), and `rule-chain` (new; `chain-weather-changes` is 5: the step's command and the chain's four committed firings at 100000; the choice rule's firing there continues the chain past its `maxDepth`, see the last review pass below).

## Changed goldens

### `worlds/fixture/goldens/neutral-conformance.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 23 → 26 | `291717f5092c` → `a97c10a8d733` | 3 / 0 / 0 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `beacon.on-choice@1` | committed | 2 | `rule-firing:a764d27e2acb…` | event, 100000 |
| `beacon.on-tide@1` | committed | 1 | `rule-firing:d34bb9c52f27…` | schedule, 120000 |

### `worlds/fixture/goldens/rule-chain.json`

New golden.

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | — → 29 | `—` → `8b6f1b38b252` | 6 / 0 / 3 |
| `uninterrupted` | — → 29 | `—` → `8b6f1b38b252` | 6 / 0 / 3 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `beacon.rain-rise@1` | committed | 2 | `rule-firing:7d59dc57a9ae…` | event, 100000 |
| `beacon.rain-fall@1` | committed | 2 | `rule-firing:0a6dfe0a3d50…` | event, 100000 |
| `beacon.rain-fall@1` | suppressed (depth) | 1 | `rule-firing:4e30cf6bf5be…` | event, 100000 |
| `beacon.rain-rise@1` | suppressed (depth) | 1 | `rule-firing:c181f39ddd1f…` | event, 100000 |
| `beacon.on-choice@1` | suppressed (depth) | 1 | `rule-firing:0ee5cc66497e…` | event, 100000 |
| `beacon.on-choice@1` | committed | 1 | `rule-firing:9a47855599d8…` | event, 120000 |
| `beacon.on-tide@1` | committed | 1 | `rule-firing:d34bb9c52f27…` | schedule, 120000 |

### `worlds/playground/goldens/weathered-rock.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 18 → 19 | `8cdb7595efe7` → `3c25cebce3b3` | 1 / 0 / 0 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `playground.drizzle@1` | committed | 1 | `rule-firing:7560e45bedd4…` | schedule, 120000 |

### `worlds/fixture/reference/goldens/birth-and-parentage.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 816 → 881 | `99411fac6f49` → `516cebad8a63` | 51 / 0 / 32 |
| `uninterrupted` | 816 → 881 | `99411fac6f49` → `516cebad8a63` | 51 / 0 / 32 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 15 | `rule-firing:843673d74c1e…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 32 | `rule-firing:71bfc471c936…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 14 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 20 | `rule-firing:eae965ecf377…` | event, 8726400000 |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:7e368125536d…` | geofence, 8985600000 |
| `fixture.hunger-alarm@1` | committed | 1 | `rule-firing:639afda456d7…` | threshold, 9763200000 |

### `worlds/fixture/reference/goldens/boundary-walk.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 795 → 806 | `3622639c34ef` → `8d65717b6a12` | 9 / 0 / 5 |
| `offline` | 363 → 374 | `a756a2ec4a0b` → `f43dde5ba9f0` | 9 / 0 / 5 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 3 | `rule-firing:6af39903ac6b…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 5 | `rule-firing:44a35133c92f…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 2 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 4 | `rule-firing:eb25bb07f681…` | event, 8726400000 |

### `worlds/fixture/reference/goldens/cedar-growth.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 1560 → 1643 | `2dcf4a8f7d34` → `fb312f2f190f` | 83 / 0 / 62 |
| `offline` | 1390 → 1499 | `04bdf65587e5` → `d197aa5ed088` | 83 / 0 / 62 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 25 | `rule-firing:193d9cfdb7d3…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 62 | `rule-firing:5318412bf074…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 24 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 32 | `rule-firing:42492a1478ba…` | event, 8726400000 |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:7e368125536d…` | geofence, 8985600000 |
| `fixture.hunger-alarm@1` | committed | 1 | `rule-firing:639afda456d7…` | threshold, 9763200000 |

### `worlds/fixture/reference/goldens/death-and-successor.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 1541 → 1664 | `c795d42c2ad4` → `fbd1b4ba6f09` | 93 / 0 / 69 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 28 | `rule-firing:5ee0e5a347c3…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 69 | `rule-firing:c4e0ab5c54e7…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 27 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 36 | `rule-firing:eddc27c50ef9…` | event, 8726400000 |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:7e368125536d…` | geofence, 8985600000 |
| `fixture.hunger-alarm@1` | committed | 1 | `rule-firing:639afda456d7…` | threshold, 9763200000 |

### `worlds/fixture/reference/goldens/differential-perception.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 35 → 39 | `48360ddc857f` → `cce666430845` | 4 / 0 / 3 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:12d0ec5e1fbb…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 3 | `rule-firing:d212c1e1d9a5…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:9acc38002c9c…` | event, 8726400000 |

### `worlds/fixture/reference/goldens/familiar-neighbour.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 1110 → 1183 | `fa8efdf9e54c` → `0a59c6a9e669` | 53 / 0 / 35 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 16 | `rule-firing:5b7da9e5c7b7…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 35 | `rule-firing:2b002cb6f416…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 15 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 20 | `rule-firing:92197e6e6687…` | event, 8726400000 |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:7e368125536d…` | geofence, 8985600000 |
| `fixture.hunger-alarm@1` | committed | 1 | `rule-firing:639afda456d7…` | threshold, 9763200000 |

### `worlds/fixture/reference/goldens/favorite-snack-house.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 173 → 184 | `d6644d149b8a` → `e7b0afcb09f2` | 11 / 0 / 7 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 4 | `rule-firing:b3cd9a66a312…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 7 | `rule-firing:c8b1889ff546…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 3 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 4 | `rule-firing:395f3243edd0…` | event, 8726400000 |

### `worlds/fixture/reference/goldens/fence-gap-portal.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 168 → 177 | `dd2a5874e490` → `cfea61daf98a` | 9 / 0 / 6 |
| `gate-closed` | 157 → 168 | `8f8c2983e80a` → `f6cfe223f9e1` | 11 / 0 / 7 |
| `gate-hop` | 90 → 94 | `a42f862292df` → `a48a2e0f5c21` | 4 / 0 / 4 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 3 | `rule-firing:89a6e8d5af62…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 6 | `rule-firing:28f971347f8b…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 2 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 4 | `rule-firing:6074bf2c8489…` | event, 8726400000 |

### `worlds/fixture/reference/goldens/food-decay-and-conservation.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 331 → 353 | `884d2f47a4dd` → `39ee2809af6e` | 20 / 0 / 11 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 6 | `rule-firing:67a7c9a40e27…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 11 | `rule-firing:cdcfa32acc51…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 5 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 8 | `rule-firing:878c21319bb5…` | event, 8726400000 |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:a68534456c55…` | geofence, 8942400000 |

### `worlds/fixture/reference/goldens/learned-snack-dish.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 83 → 87 | `8838586e22b1` → `670ff0e7ce28` | 4 / 0 / 4 |
| `control` | 73 → 77 | `c240b10e10c8` → `2c20f0ad40f8` | 4 / 0 / 3 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:bda550e2b2c9…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 4 | `rule-firing:9c9f88ec5551…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:2164e2280b60…` | event, 8726400000 |

### `worlds/fixture/reference/goldens/months-fast-forward.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 3029 → 3377 | `df5125ce8683` → `77e5ed0180f6` | 206 / 0 / 105 |
| `halves` | 3033 → 3377 | `fec7fc2b5d23` → `77e5ed0180f6` | 206 / 0 / 105 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 61 | `rule-firing:b3902c7b2d2c…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 105 | `rule-firing:e4e8541c5ca4…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 61 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 81 | `rule-firing:d80df584d964…` | event, 8726400000 |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:7e368125536d…` | geofence, 8985600000 |
| `fixture.hunger-alarm@1` | committed | 2 | `rule-firing:639afda456d7…` | threshold, 9763200000 |

### `worlds/fixture/reference/goldens/rain-shelter-comfort.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 106 → 111 | `12f6a3c7a5da` → `2afecbe81ab8` | 5 / 0 / 4 |
| `offline` | 107 → 112 | `288d5cb7fddc` → `86d85e80df53` | 5 / 0 / 4 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:45bdd4e660bc…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 4 | `rule-firing:4bd44b1effd8…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 2 | `rule-firing:00a32a317204…` | event, 8726400000 |

### `worlds/fixture/reference/goldens/social-learning.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 230 → 247 | `032b1a9aecca` → `73c59db861bd` | 15 / 0 / 9 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 5 | `rule-firing:c66b9e680bca…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 9 | `rule-firing:2d5bde105a22…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 4 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 5 | `rule-firing:900da559311c…` | event, 8726400000 |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:7e368125536d…` | geofence, 8985600000 |

### `worlds/fixture/reference/goldens/street-dwell.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 162 → 163 | `541b10483fd8` → `ccc9f2caa9e9` | 1 / 0 / 2 |
| `offline` | 99 → 100 | `854db95dbbc5` → `3143d8b69378` | 1 / 0 / 2 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 1 | `rule-firing:15c4d9752676…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 2 | `rule-firing:f54907227df4…` | event, 8640000000 |

### `worlds/fixture/reference/goldens/surface-marks.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 487 → 491 | `5f968a15e615` → `5ff28557a6e7` | 4 / 0 / 4 |
| `one-call` | 190 → 194 | `a6898d28de5a` → `f649f0cf1143` | 4 / 0 / 4 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:07aea26975e3…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 4 | `rule-firing:4ac6b21e544c…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:b952e0d56e3f…` | event, 8726400000 |

### `worlds/fixture/reference/goldens/walk-crossings.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 2111 → 2227 | `2ec8d92159c1` → `e1dcca907395` | 86 / 0 / 65 |
| `offline` | 1528 → 1644 | `82fa74bc0d29` → `c2171dfcbc41` | 86 / 0 / 65 |
| `no-walks` | 714 → 736 | `cdd0a9aec288` → `e28b7f8e0431` | 20 / 0 / 11 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 26 | `rule-firing:2567fe1dd53a…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 65 | `rule-firing:e8b9a920ec8a…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 25 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 33 | `rule-firing:e067b182e197…` | event, 8726400000 |
| `fixture.snack-entered@1` | committed | 1 | `rule-firing:7e368125536d…` | geofence, 8985600000 |
| `fixture.hunger-alarm@1` | committed | 1 | `rule-firing:639afda456d7…` | threshold, 9763200000 |

### `worlds/fixture/reference/goldens/walk-out-of-den.json`

| Run | Events before → after | Final state hash before → after | Firings: committed / refused / suppressed |
| --- | --- | --- | --- |
| `main` | 290 → 294 | `f8ba7e80da91` → `c4fcde0b2165` | 4 / 0 / 3 |
| `offline` | 85 → 89 | `0f9d46aeedd1` → `c212f5932f5f` | 4 / 0 / 3 |

Run `main` firings:

| Rule | Disposition | Count | First firing | Trigger (kind, time) |
| --- | --- | --- | --- | --- |
| `fixture.on-choice@1` | committed | 2 | `rule-firing:41e7374407a6…` | event, 8640000000 |
| `fixture.on-choice@1` | suppressed (cooldown) | 3 | `rule-firing:a89d72b42831…` | event, 8640000000 |
| `fixture.daily-offer@1` | committed | 1 | `rule-firing:ed82912903cb…` | schedule, 8726400000 |
| `fixture.storm-watch@1` | committed | 1 | `rule-firing:990fb6114703…` | event, 8726400000 |

## Other pins that changed

- `packages/simulator/test/decision-shadow.journey.test.ts`: the decision shadow's final state hash over a copy of the reference pack changed from `bc02a713…` to `f60b48ef…`, from the tally object and its firings over its one-day span.
- `packages/simulator/test/cli/diff.test.ts`: the CLI fixture pair's decision counts and differing event counts, from the choice rule's weather command now running at the choice's time.
- `packages/simulator/test/scenario/relationships.journey.test.ts` (issue 541): the theft's perception and source event IDs, which the earlier tally commands shift; the harm revision, its magnitude and time are unchanged.
- `packages/simulator/test/scenario/beliefs.journey.test.ts`: the meal and emptying episode IDs, as in `learned-snack-dish` above.
- `apps/runtime/test/journal-parity.ts`: the golden's event records carry the engine's `ruleFiringId` annotation, which the Journal's kernel events do not, so the reference digest leaves it out as it leaves out `call` and `reducer`; `fixture/rule-chain` joins the long-run scenario list.
- `apps/runtime/test/goldens/world-graph.json` (issue 543's graph projection of the `birth-and-parentage` and `favorite-snack-house` journals, added on `main` after this change began): the graph has one more node, `fixture.rule-tally`, with its provisioning `located-in` edge to `fixture.zz-household-store`. That edge takes ordinal `#13`, so the later provisioning edges (sky, snack dish, trash can, water bowl) move up by one. The moves and births keep their kinds, endpoints and valid times. Their causing events carry different command and event IDs, because the journal now also holds the rule firings' commands, which shifts the IDs derived from it. The graph pins no rule edge: a tally transfer is a resource change, not a graph fact.
- The per-PR parity files are cut to stay under the 60 s per-file limit with rules executing, by the owner's decision on issue 525 (2026-12-02), with no limit raised and no exception added. `journal-parity.postgres.test.ts` replays `fixture/neutral-conformance` (its negative controls), `fixture/rule-chain` and `fixture/reference/rain-shelter-comfort`; `food-decay-and-conservation` and `birth-and-parentage` left it. `native-parity.postgres.test.ts` runs `fixture/rule-chain` (the restart step) beside `food-decay-and-conservation` (the retry) and `learned-snack-dish`, one native process per pack in parallel; `birth-and-parentage` left it. Every scenario still runs nightly in `journal-parity.long-run.test.ts`, `native-parity.long-run.test.ts` and the Journal long runs of `pnpm test:long-run`.
- The Wave 1 long-run documents (`worlds/*/long-runs/`) keep `rules: "off"`, as they keep `learning: "off"`, by the owner's decision on issue 525 (2026-12-02): they prove horizon identity across runtimes and advance sizes, rule execution is proven by the rule-firing journeys and the reference scenarios, and no long-run budget is raised ([scenarios](../packages/simulator/docs/scenarios.md)).

## Native parity: the expected divergence

The native owner executes no pack rules until the native-owner Objective. `apps/runtime/test/world-owner/native-parity.ts` (used by `native-parity.postgres.test.ts` and `native-parity.long-run.test.ts`) and `autonomous-parity.ts` therefore run each scenario with `rules: "off"` and compare the native owner with a pure run of that same document, not with the golden. Against the goldens, the native owner's final state differs in every run above with a committed firing, by exactly those firings; the next Objective removes the opt-out.

## Review pass: part commands and carried depth

`pnpm run goldens:regenerate` rewrote the same 19 goldens again. I compared each with its predecessor after removing `partCommands` and `bundleHash`:

- **Every golden:** each advance chunk run in more than one part now records `partCommands`, each part's `{ commandId, targetTime }`, beside `parts`. No event, decision, state or hash changed.
- **`fixture/goldens/rule-chain.json` and `fixture/goldens/neutral-conformance.json`:** besides `partCommands`, only depths changed (nine values across both). `beacon.on-tide`'s weather command at 120000 re-dues the decision at 120000. The advance's next part runs that zero-time decision at the tide firing's depth 1, so `beacon.on-choice`, which the decision's `routine.selected` fires, now runs at depth 2, not 1. Its evaluation records depth 1, and its intent depth 2. The firing still commits, so its events and every hash are unchanged.

## Review pass: depth carried across cuts and steps

The carried depth of a zero-time continuation no longer resets at the end of an advance chunk or step: it lasts while the simulation time stays at the firings' time, a command step's firings seed it, a `restart` snapshot keeps it, and a step's own command starts again at depth 0 ([scenarios › Rules](../packages/simulator/docs/scenarios.md#rules)). `rule-firing.journey.test.ts` › "a firing's depth across advance cuts" runs `neutral-conformance` with `stepMs` 70000, `stepMs` 20000 (a chunk ends at 120000, where `beacon.on-tide` fires) and fast-forward, and records the same firings at the same depths. `pnpm run goldens:regenerate` rewrote three goldens:

- **`fixture/goldens/rule-chain.json`:** the `rise` step's command sets off the rain chain at 100000, whose fourth committed command (depth 4) re-dues the master's decision. The advance's first zero-time call at 100000 now runs that decision at depth 4, so `beacon.on-choice` fires at depth 5, past its `maxDepth`, and is `suppressed: depth` (it committed at depth 1 when the command step's chain did not carry). Its weather command no longer runs: one `weather.changed` fewer (29 events; `chain-weather-changes` 6 → 5), one decision fewer, and a new final state hash in both runs, which still agree. The restart snapshot now holds the carried depth, so its `byteLength` and `bytesHash` change. `beacon.on-choice` at 120000 still commits at depth 2.
- **`fixture/reference/goldens/walk-crossings.json`:** the `death-walk` command step runs to 10800000000, where `fixture.daily-offer` and `fixture.storm-watch` commit at depth 1. The `after-death` advance's zero-time call there runs the decision their transfers re-due at depth 1, so the two `fixture.on-choice` firings at 10800000000 (one committed, one `suppressed: cooldown`) record depth 2, not 1, in `main` and `offline` alike, with their evaluation and intent depths. Their dispositions, every event, decision and hash are unchanged.
- **`fixture/reference/goldens/birth-and-parentage.json`:** the restart snapshot holds the carried depth at the restart's time, so the `restart` record's `byteLength` and `bytesHash` change. Nothing else.

## Review pass: rebase onto issue 541's relationships

The branch was rebased onto `main` after issue 541 (relationships in the scenario engine) merged. The conflicting reference goldens were taken from `main` and regenerated with `pnpm run goldens:regenerate`, which rewrote all 17 reference goldens. The tables above compare each with `main`'s golden. The reference manifest keeps `main`'s `fixture.relationship` policy and `behavior.json` hash beside this change's tally object and rules. `engine.ts` settles each kernel call's relationship revisions as `main` does, including the calls of an advance stopped at firing times. The only assertion change is in `familiar-neighbour`, where three decay assertions moved to new indices (see Scenario assertions above).
