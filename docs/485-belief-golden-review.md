# Issue 485 part 2: belief golden review

I reviewed the conformance-generated bundles with the [golden review workflow](../packages/simulator/docs/conformance.md#golden-review-workflow) (`pnpm run goldens:regenerate`, which rewrote 15 goldens).

**The change.** The scenario runner now settles cognition after each kernel call ([scenarios](../packages/simulator/docs/scenarios.md#cognition)). For a pack whose perception policy declares cognitive actors, it folds each call's events into perceptions, `direct` episodes and belief revisions, using the pack's `clockgrove.belief-policy` ([beliefs](../packages/kernel/docs/beliefs.md)). The actors' `active` and `weakened` beliefs and their episodes become the learned decision input of the next call. Each run records them under `cognition`.

`fixture/reference` (`clockgrove.fixture-hall`) is the only committed pack that declares cognitive actors: `fixture.companion`, `fixture.dependent` and `fixture.keeper`. It now installs `fixture.belief@1` (`policies/belief.json`), whose numbers equal the engine default. The neutral `fixture` pack (`neutral-conformance`) and `playground` (`weathered-rock`) declare none, so their goldens are byte-identical and are not listed.

## Method

I decoded each regenerated golden's canonical form and compared it structurally with its predecessor at `HEAD`. In every golden of `fixture/reference`, the following differ:

- `artifact.contentHash`, `artifact.resourceManifestHash` and `genesis.bundleHash`: the new policy resource is part of the pack;
- `runs[].cognition`: new. It holds the perception and belief policy versions (`fixture.perception@1` and `fixture.belief@1`), `learning: "on"`, and each episode and each belief revision, as `{ call, eventId, payloadHash, ...payload }`;
- the derived `bundleHash`.

Every revision in every golden has status `active`. The only evidence any of these scenarios gives is the keeper or the companion eating from a holder that still holds food afterwards, so no existing scenario weakens or contradicts a belief. Revision 2 and contradiction are pinned by `learned-snack-dish` (part 3).

Two further kinds of change appear only where a learned entry reaches a decision:

- **Learned refs and features, same choice.** The decision's `beliefRefs` and `memoryRefs` gain `learned:` refs, and the candidates' `expectation`, `remembered` and `score` follow from them. A learned memory entry counts as an effective entry for `not-perceived`, as decided, so some `excludedReason: not-perceived` exclusions lift. The selected action and everything downstream are unchanged.
- **A changed choice**, listed below, with everything that follows it: commands' event counts, events, `eventCounts`, rule records, final state and its hash, and replay hashes.

Every assertion still passes, every declared equivalence still holds, and every run's replay still matches. The only scenario documents edited are `walk-crossings`'s four pinned walk event counts.

## Changed decisions

The keeper eats at `fixture.trash-can` at simulation time 8726400000. That is a `resource.consumed` with the keeper as `consumerId`, and the trash can still holds food afterwards. The keeper perceives it as the event's actor, at salience 5 against threshold 4, which forms a `direct` episode. `episodeEvidence` reads the episode as supporting evidence that the trash can relieves hunger. So `reviseBelief` gives revision 1 of `belief:f594a2a4903822776ec763a39403d99bb483bc10c83cf2fc4b5d25136cc01366` (event `belief-revision:5bd3250db63222ac9fc505a09fdc74bb26499db8ad6a49c606d4d77d731b545c`) at the policy's `initialConfidence`, 7500, `active`. The belief and revision IDs are the same in every scenario because they derive from the world, timeline, actor and proposition, which the fixture's genesis fixes. The episode ID differs, because it derives from the meal's event ID.

At the next hungry decision this belief is a learned belief entry on the trash can, valued 7500. The scorer reads it as the trash can's `expectation`, its meaning in `UTILITY_FEATURE_SCALES`. The scorer formula is unchanged.

| Scenario, run | Decision | Episode behind it | Before → after | Why it follows from the policy |
| --- | --- | --- | --- | --- |
| `cedar-growth`, `main` | `decisions[7]`, keeper, t=8766586047 | `episode:e47a6c9524b2bb002d528b4d00274d18da10ef26b0f74b42a841f4327f106713` (call 1) | `seek-food` `fixture.snack-dish` (17727282) → `fixture.trash-can` (35731728) | Before, the trash can had no expectation and scored 13231728. With the belief its `expectation` is 7500, against the snack dish's scripted 1500, at zero travel, so it outscores the snack dish. |
| `rain-shelter-comfort`, `main` | `decisions[7]`, keeper, t=8766586047 | `episode:b3a39c655468c1b6ffb345b2b85812decbba9e9a351e28e4522dbb1a733d3813` (call 3) | snack dish (17727282) → trash can (35731728) | Same decision and same reason as `cedar-growth` `main`: the same seed and hunger, and the same meal before it. |
| `walk-crossings`, `no-walks` | `decisions[7]`, keeper, t=8766586047 | `episode:7b3cc9f15c73fd8c8a3a5e4c25b5a9a021b513da8a6b3547809ea7225ad54b77` (call 23) | snack dish (17727282) → trash can (35731728) | Same as above. |
| `walk-crossings`, `main` | `decisions[10]`, keeper, t=8853001000 | `episode:7b3cc9f15c73fd8c8a3a5e4c25b5a9a021b513da8a6b3547809ea7225ad54b77` (call 23) | snack dish (38863098) → trash can (38863981) | Here the scripted `keeper-snack-belief` already gives the snack dish `expectation` 7500. The learned belief gives the trash can the same 7500, and the trash can is the shorter walk (`travelMs` 21000 against 24818), so it wins by 883. |
| `walk-crossings`, `offline` | `decisions[10]`, keeper, t=8853001000 | `episode:d4e5a9507d01a91356b1ffc73a589e7c6ea7c6839a9ee43fe13ea756f99443aa` (call 0) | snack dish (38863098) → trash can (38863981) | Same as `main`. The meal fell in the first fast-forward call, and the belief settled before the call that decides. |

In `cedar-growth` and `rain-shelter-comfort` the `offline` (fast-forward) runs keep their choice. There, the meal and the hungry decision fall in the same kernel call, and cognition settles only after a call ("Timing", owner decision). Their `live-vs-fast-forward` equivalences compare only the fields they declare, and they still hold.

## Per golden

| Scenario | Golden file | Reviewed change |
| --- | --- | --- |
| birth-and-parentage | [birth-and-parentage.json](../worlds/fixture/reference/goldens/birth-and-parentage.json) | Pack hashes, `cognition` (36 episodes, 23 revisions in each run). In `main`, 14 decisions gain learned refs and the features and lifted `not-perceived` exclusions they give, with the same selections. `uninterrupted` is one call, so no learned entry reaches a decision. State hashes unchanged. |
| boundary-walk | [boundary-walk.json](../worlds/fixture/reference/goldens/boundary-walk.json) | Pack hashes and `cognition` (3 episodes, 2 revisions) only. |
| cedar-growth | [cedar-growth.json](../worlds/fixture/reference/goldens/cedar-growth.json) | Pack hashes and `cognition`. In `main`, the keeper's choice at `decisions[7]` changes (above), with the walk, events, final state and hashes after it. `offline` is unchanged apart from `cognition`. |
| death-and-successor | [death-and-successor.json](../worlds/fixture/reference/goldens/death-and-successor.json) | Pack hashes and `cognition` (69 episodes, 43 revisions) only. |
| differential-perception | [differential-perception.json](../worlds/fixture/reference/goldens/differential-perception.json) | Pack hashes and `cognition` (1 episode, 1 revision) only. |
| favorite-snack-house | [favorite-snack-house.json](../worlds/fixture/reference/goldens/favorite-snack-house.json) | Pack hashes and `cognition` (6 episodes, 5 revisions) only. The scripted decisions it pins are unchanged. |
| fence-gap-portal | [fence-gap-portal.json](../worlds/fixture/reference/goldens/fence-gap-portal.json) | Pack hashes and `cognition` only, in all three runs. |
| food-decay-and-conservation | [food-decay-and-conservation.json](../worlds/fixture/reference/goldens/food-decay-and-conservation.json) | Pack hashes and `cognition`. 5 decisions gain learned refs and features, with the same selections. State hashes unchanged. |
| months-fast-forward | [months-fast-forward.json](../worlds/fixture/reference/goldens/months-fast-forward.json) | Pack hashes and `cognition` (104 episodes, 44 revisions). In `halves`, 24 decisions gain learned refs and features, with the same selections. State hashes unchanged. |
| rain-shelter-comfort | [rain-shelter-comfort.json](../worlds/fixture/reference/goldens/rain-shelter-comfort.json) | Pack hashes and `cognition`. In `main`, the keeper's choice at `decisions[7]` changes (above), with the walk, events, perception records, final state and hashes after it. `offline` is unchanged apart from `cognition`. |
| social-learning | [social-learning.json](../worlds/fixture/reference/goldens/social-learning.json) | Pack hashes and `cognition` (9 episodes, 6 revisions) only. The scripted decisions it pins are unchanged. |
| street-dwell | [street-dwell.json](../worlds/fixture/reference/goldens/street-dwell.json) | Pack hashes and an empty `cognition` only. |
| surface-marks | [surface-marks.json](../worlds/fixture/reference/goldens/surface-marks.json) | Pack hashes and an empty `cognition` only. |
| walk-crossings | [walk-crossings.json](../worlds/fixture/reference/goldens/walk-crossings.json) | Pack hashes and `cognition`. All three runs change the keeper's choice (above), with the walks, events, final states and hashes after it. The keeper now walks from the trash can, not the snack dish, so the `conception-walk` and `death-walk` steps record fewer events. The scenario's four pinned counts, `main-` and `offline-conception-walk-events` (36 → 26) and `main-` and `offline-death-walk-events` (20 → 17), are updated to match. Every mid-walk conception, death and interruption assertion still passes unchanged. |
| walk-out-of-den | [walk-out-of-den.json](../worlds/fixture/reference/goldens/walk-out-of-den.json) | Pack hashes and `cognition` (1 episode, 1 revision) only. |

## Opt-outs

A scenario document opts out with `learning: "off"` ([scenarios](../packages/simulator/docs/scenarios.md#cognition)). Two documents do, and no scenario with a golden does:

- `worlds/fixture/reference/long-runs/long-run-30-days.json` and `long-run-one-year.json`, the Wave 1 long-run qualification documents. Their purpose is to pin routine (scripted-only) behaviour: their declared `small-step-vs-aggregate` equivalence requires the daily live run and the one-call fast-forward to reach the same final state. Under the decided timing, cognition settles only between calls, so the live run learns from the keeper's meals and the aggregate run never does. With learning on, the keeper's later choices differ and the equivalence fails by design: the per-PR short-horizon qualifier (`tests/ci/qualify-wave1-long-runs.test.mjs`) reports `small-step-vs-aggregate differs in finalState`. Opted out, their actors still perceive and form episodes, and every run is as before.

No scenario under `scenarios/` opts out. `favorite-snack-house` and `social-learning` pin scripted cognition. Their decisions, refs and selections are unchanged: the beliefs their runs form settle only after the calls that decide. So neither needs to opt out.

## Parity harnesses

The Journal parity harness (`apps/runtime/test/journal-parity.ts`) runs each scenario call through the journal use cases. The journal does not hold learned cognition yet; that is the storage and native-owner Objectives. So its kernel port carries the call's `learnedCognition`, as the pure runner gives it, and journaled runs still match these goldens.

The native-owner long runs (`native-parity.long-run.test.ts`, qualification only, not per-PR) drive the native owner. The owner settles no cognition until the native-owner Objective, so the three changed runs above (`cedar-growth` `main`, `rain-shelter-comfort` `main` and the three `walk-crossings` runs) are expected to diverge there until it lands. The per-PR native subset (`birth-and-parentage` and `food-decay-and-conservation`) keeps its state hashes.
