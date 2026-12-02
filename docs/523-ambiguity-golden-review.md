# Issue 523: ambiguity golden review

I reviewed the conformance-generated bundles with the [golden review workflow](../packages/simulator/docs/conformance.md#golden-review-workflow) (`pnpm run goldens:regenerate`, which rewrote 16 goldens), as the [belief golden review](485-belief-golden-review.md) did.

**The change.** The utility policy's ambiguity declaration has a version 2 ([domain contract](../packages/domain/docs/utility.md#ambiguity-declaration), [utility decisions](../packages/kernel/docs/utility-decisions.md)). Its `score-margin` is `maxMarginBp`, basis points of the best candidate's score: it holds when `best − second ≤ best × maxMarginBp / 10000`. Its `unperceived-target` holds only when the selected target's `perceived`, `remembered` and `expectation` features are all zero, so a remembered or believed target, scripted or learned, is not novel. The pack SDK refuses the raw `maxMargin` of version 1, naming `maxMarginBp`.

`fixture/reference` (`clockgrove.fixture-hall`) is the only committed pack that declares an ambiguity. Its behaviour policy moves from `{schemaVersion: 1, conditions: [{kind: "score-margin", maxMargin: 0}, {kind: "unperceived-target"}]}` to `{schemaVersion: 2, conditions: [{kind: "score-margin", maxMarginBp: 0}, {kind: "unperceived-target"}]}`. A margin of 0 holds on exact ties only in both forms, so no score-margin verdict changes. The neutral `fixture` pack and `playground` declare none, so their goldens are byte-identical and are not listed.

## Method

I decoded each regenerated golden's canonical form and compared it structurally with its predecessor at the base commit. In every golden of `fixture/reference`, the following differ, and nothing else:

- `artifact.contentHash`, `artifact.resourceManifestHash`, `genesis.bundleHash` and the derived `bundleHash`: the behaviour policy resource changed;
- `runs[].decisions`: each planning request below, and in the scenarios that lose one, the index of every later decision;
- `assertions[]`: the recorded result of the scenario assertions edited below.

No event, event count, command, schedule, rule record, random state, cognition record, final state or replay hash changed. A planning request is a decision draft only: the decision it belongs to had already taken its fallback, so removing one changes nothing downstream. Every assertion passes, every declared equivalence holds, and every run's replay matches.

Scenario documents edited:

- `street-dwell`: `planning-request-main` and `-offline` pin the companion's tie request as version 2, `condition: {kind: "score-margin", margin: 0, maxMarginBp: 0}`.
- `cedar-growth`: `live-kit-planning-request`, `offline-kit-planning-request` and their `-call` assertions pinned the dependent's `unperceived-target` request, which no longer exists. They are replaced by `live-kit-believed-snack-dish` and `offline-kit-believed-snack-dish` (the dependent's snack dish has `expectation` 6000 at `decisions[12]`) and `live-kit-believed-not-novel` and `offline-kit-believed-not-novel` (`decisions[13]` is the next `routine`, not a planning request).
- `death-and-successor`: the decisions its dependent and successor assertions name move one place earlier (`decisions[97]`, `[101]` and `[104]` to `[96]`, `[100]` and `[103]`), because the dependent's request at `decisions[13]` is gone. The values they assert are unchanged.

## Why each request changed

There are two kinds, and every changed request is one of them.

- **Still escalates (score-margin, exact tie).** At 8640000000 the companion's first decision ties staying (score 0) and seeking shelter at `fixture.den` (score 0: dry weather, so no shelter need). The margin is 0, at most `0 × 0 / 10000 = 0`, so it holds as before. The request is unchanged except that it records `ambiguityVersion: 2` and `condition: {kind: "score-margin", maxMarginBp: 0, margin: 0}` in place of `ambiguityVersion: 1` and `maxMargin: 0`. `boundary-walk` has a second such tie at 8661904000.
- **No longer escalates (unperceived-target).** At 8899200000 the dependent chooses `seek-food` `fixture.snack-dish`, out of view and never remembered, on the scripted belief `scripted:dependent-learned-snack`, which gives the dish `expectation` 6000. Version 1 called this novel, because it reads only `perceived` and `remembered`. Under version 2 the belief is evidence, so the target is not novel and no request is raised (issue 523: "Novelty means no evidence").

No request is new: version 2 raises none that version 1 did not.

## Every changed planning request

44 requests in 16 goldens: 31 still escalate, 13 no longer do. The decision index is the request's position at the base commit; the request ID is the same in every scenario that reaches the same decision, because it derives from the decision's command only.

| Golden | Run | Decision | Actor | Simulation time | Request | Condition | Now |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `birth-and-parentage` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `birth-and-parentage` | `main` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `birth-and-parentage` | `uninterrupted` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `birth-and-parentage` | `uninterrupted` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `boundary-walk` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `boundary-walk` | `main` | `decisions[5]` | fixture.companion | 8661904000 | `planning_5442f9b1b7166590` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `boundary-walk` | `offline` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `boundary-walk` | `offline` | `decisions[5]` | fixture.companion | 8661904000 | `planning_5442f9b1b7166590` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `cedar-growth` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `cedar-growth` | `main` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `cedar-growth` | `offline` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `cedar-growth` | `offline` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `death-and-successor` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `death-and-successor` | `main` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `differential-perception` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `favorite-snack-house` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `favorite-snack-house` | `main` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `fence-gap-portal` | `gate-closed` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `fence-gap-portal` | `gate-hop` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `fence-gap-portal` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `food-decay-and-conservation` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `food-decay-and-conservation` | `main` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `learned-snack-dish` | `control` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `learned-snack-dish` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `months-fast-forward` | `halves` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `months-fast-forward` | `halves` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `months-fast-forward` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `months-fast-forward` | `main` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `rain-shelter-comfort` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `rain-shelter-comfort` | `offline` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `social-learning` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `social-learning` | `main` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `street-dwell` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `street-dwell` | `offline` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `surface-marks` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `surface-marks` | `one-call` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `walk-crossings` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `walk-crossings` | `main` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `walk-crossings` | `no-walks` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `walk-crossings` | `no-walks` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `walk-crossings` | `offline` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `walk-crossings` | `offline` | `decisions[13]` | fixture.dependent | 8899200000 | `planning_2262735ddd5232f3` | `unperceived-target` (`fixture.snack-dish`) | **No longer escalates.** Unperceived and unremembered, but believed: `expectation` 6000, from the scripted belief `scripted:dependent-learned-snack` |
| `walk-out-of-den` | `main` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |
| `walk-out-of-den` | `offline` | `decisions[1]` | fixture.companion | 8640000000 | `planning_a97120c24b36cb5f` | `score-margin` | **Still escalates.** Exact tie (margin 0); recorded as version 2, `maxMarginBp: 0` |

## Journals recorded before this change

A world keeps the ambiguity declaration it was built with. A world built under version 1, and every journal recorded from it, replays with version 1's rules (the raw `maxMargin` and the `remembered !== 10000` novelty check), so it reaches the requests it recorded. `packages/kernel/test/redecide.journey.test.ts` shows it: the same learned belief that raises no request under version 2 still raises the recorded `unperceived-target` request under a version-1 declaration. The domain still validates version 1 for stored worlds; only the pack SDK refuses `maxMargin` in a new pack.
