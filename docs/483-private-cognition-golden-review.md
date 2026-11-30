# Issue 483 part 2: private cognition golden review

Reviewed the conformance-generated bundles with the [golden review workflow](../packages/simulator/docs/conformance.md#golden-review-workflow) (`pnpm run goldens:regenerate`, 17 goldens rewritten).

The change: every state hash now covers the physical state only, `physicalWorldState(state)` (the state without `scriptedCognition`, the actors' private scripted beliefs and memories). That is the hash the runtime's partition state records once private cognition is stored apart (`clockgrove.partition_cognition`), and the only one a replay without `private_cognition` can reach. In the simulator it applies to the genesis `initialStateHash` and `finalStateHash`, each run's `startStateHash`, `finalStateHash`, `replay.finalStateHash` and `replay.replayedStateHash`, and a restart step's `stateHashBefore` and `stateHashAfter` (`packages/simulator/src/genesis.ts`, `packages/simulator/src/scenario/engine.ts`). The seed projection hash is unchanged.

Each regenerated golden was compared structurally with its predecessor after decoding the canonical form. The only differing paths are exactly:

- `genesis.initialStateHash`, `genesis.finalStateHash` and the derived `genesis.bundleHash`;
- per run: `startStateHash`, `finalStateHash`, `replay.finalStateHash`, `replay.replayedStateHash`;
- in `birth-and-parentage` only, the restart step's `outcome.stateHashBefore` and `outcome.stateHashAfter` (still equal to each other, so `stateIdentical` stays true);
- the derived `bundleHash`.

Every command, event, decision trace, selected action, final state (which still records `scriptedCognition`, so the assertions on it hold), assertion, material hash, pack artifact and equivalence result is unchanged, and every run's replay still matches. Every fixture and playground scenario seeds scripted cognition, so all of them change; no other golden (asset visual goldens included) changes.

| Scenario | Golden file | Reviewed change |
| --- | --- | --- |
| neutral-conformance | [worlds/fixture/goldens/neutral-conformance.json](../worlds/fixture/goldens/neutral-conformance.json) | State hashes only (see above); bundle hashes recomputed. |
| birth-and-parentage | [worlds/fixture/reference/goldens/birth-and-parentage.json](../worlds/fixture/reference/goldens/birth-and-parentage.json) | State hashes only (see above); bundle hashes recomputed. |
| boundary-walk | [worlds/fixture/reference/goldens/boundary-walk.json](../worlds/fixture/reference/goldens/boundary-walk.json) | State hashes only (see above); bundle hashes recomputed. |
| cedar-growth | [worlds/fixture/reference/goldens/cedar-growth.json](../worlds/fixture/reference/goldens/cedar-growth.json) | State hashes only (see above); bundle hashes recomputed. |
| death-and-successor | [worlds/fixture/reference/goldens/death-and-successor.json](../worlds/fixture/reference/goldens/death-and-successor.json) | State hashes only (see above); bundle hashes recomputed. |
| differential-perception | [worlds/fixture/reference/goldens/differential-perception.json](../worlds/fixture/reference/goldens/differential-perception.json) | State hashes only (see above); bundle hashes recomputed. |
| favorite-snack-house | [worlds/fixture/reference/goldens/favorite-snack-house.json](../worlds/fixture/reference/goldens/favorite-snack-house.json) | State hashes only (see above); bundle hashes recomputed. |
| fence-gap-portal | [worlds/fixture/reference/goldens/fence-gap-portal.json](../worlds/fixture/reference/goldens/fence-gap-portal.json) | State hashes only (see above); bundle hashes recomputed. |
| food-decay-and-conservation | [worlds/fixture/reference/goldens/food-decay-and-conservation.json](../worlds/fixture/reference/goldens/food-decay-and-conservation.json) | State hashes only (see above); bundle hashes recomputed. |
| months-fast-forward | [worlds/fixture/reference/goldens/months-fast-forward.json](../worlds/fixture/reference/goldens/months-fast-forward.json) | State hashes only (see above); bundle hashes recomputed. |
| rain-shelter-comfort | [worlds/fixture/reference/goldens/rain-shelter-comfort.json](../worlds/fixture/reference/goldens/rain-shelter-comfort.json) | State hashes only (see above); bundle hashes recomputed. |
| social-learning | [worlds/fixture/reference/goldens/social-learning.json](../worlds/fixture/reference/goldens/social-learning.json) | State hashes only (see above); bundle hashes recomputed. |
| street-dwell | [worlds/fixture/reference/goldens/street-dwell.json](../worlds/fixture/reference/goldens/street-dwell.json) | State hashes only (see above); bundle hashes recomputed. |
| surface-marks | [worlds/fixture/reference/goldens/surface-marks.json](../worlds/fixture/reference/goldens/surface-marks.json) | State hashes only (see above); bundle hashes recomputed. |
| walk-crossings | [worlds/fixture/reference/goldens/walk-crossings.json](../worlds/fixture/reference/goldens/walk-crossings.json) | State hashes only (see above); bundle hashes recomputed. |
| walk-out-of-den | [worlds/fixture/reference/goldens/walk-out-of-den.json](../worlds/fixture/reference/goldens/walk-out-of-den.json) | State hashes only (see above); bundle hashes recomputed. |
| weathered-rock (playground) | [worlds/playground/goldens/weathered-rock.json](../worlds/playground/goldens/weathered-rock.json) | State hashes only (see above); bundle hashes recomputed. |

Outside the goldens, the decision-shadow journey's final state hash of a reference-fixture day (`packages/simulator/test/decision-shadow.journey.test.ts`) becomes `bc02a713a91198a92b54e705d43d0d27b96d31168b122d5155c595f1621c073a` (formerly `8134921563bfcc1e5251231833e6077bf97b9c5bfa558e7c5cad0d5dc1697321`, issue 267): it is now the hash of the physical state. Its replay still matches and every other assertion is unchanged, none widened. Likewise the clock schedule boundaries test's pinned head hash (`apps/runtime/test/clock-schedule-boundaries.postgres.test.ts`) becomes `df7a394ec7db0790e063cb7b550e33e2705edf85423d39bb77825cf0374fbc8b` (formerly `40e0969cadea3eee697d82e43bb5913ac0fee0661d267a8fc6c3d39a76a014ca`), the physical state's hash; its revision, simulation time, targets and commands are unchanged, as in every one of its four runs.

A partition state written before this change keeps the whole-state hash it recorded until its next command (migration 0089 rewrites no row); readers accept it in that form (`worldStateHashMatches`). The wave-2 prior-release fixture replays to its recorded hash as before.
