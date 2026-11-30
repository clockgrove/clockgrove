# Issue 484 part 1: attention golden review

Reviewed the conformance-generated bundles with the [golden review workflow](../packages/simulator/docs/conformance.md#golden-review-workflow) (`pnpm run goldens:regenerate`, 17 goldens rewritten).

The change: the kernel audience resolver gains the attention factor ([perception](../packages/kernel/docs/perception.md)), so its version goes from `clockgrove-audience-resolver@2` to `clockgrove-audience-resolver@3`. Every scenario run records that version (`versions.audienceResolver`), and each resolved perception's `hash` and each client-interest hash cover it. The reference `differential-perception` scenario's policy moves to version 3 and declares `fixture.trash-can` inattentive to sight (Wave 6 §15 amendment, parent §7.13 scenario 9).

Each regenerated golden was compared structurally with its predecessor after decoding the canonical form. The only differing paths are exactly:

- `versions.audienceResolver`, in every golden;
- per perception record, `resolverVersion`, each perception's `hash` and `clientInterestHash`, in the two scenarios that declare a perception policy (`differential-perception`, `rain-shelter-comfort`);
- in `differential-perception` only: the scenario document (policy `version` 3 and its `attention` entry, and the assertions `inattentive-reason` and `inattentive-detail`) and `scenario.hash`; the `fixture.trash-can` reason of the two sight perception records it was a non-participant candidate of (`object.created`, the visitor's arrival, and `movement.started`, both by `space-contents`), each now `outcome: excluded`, `code: inattentive`, `detailLevel: none`, and so one fewer perception in each of those records. Attention never applies to a participant, so in `resource.transferred` and `resource.consumed`, where it is the `direct-target`, the trash can stays `direct-target` at detail `full`, as before;
- the derived `bundleHash`.

Every command, event, decision trace, selected action, state hash, final state, material hash, pack artifact and equivalence result is unchanged, and every run's replay still matches; no golden gains an event. In `differential-perception` every other reason is unchanged: nearby `fixture.keeper` (`space-contents`, `full`), sheltered `fixture.companion` (`declared-occlusion`, `none`), privacy-reduced `fixture.dependent` (`space-contents`, `reduced`, `privacy-reduced`) and absent `fixture.pantry-bin` (`modality-range`, `none`). No other golden (asset visual goldens included) changes.

| Scenario | Golden file | Reviewed change |
| --- | --- | --- |
| neutral-conformance | [worlds/fixture/goldens/neutral-conformance.json](../worlds/fixture/goldens/neutral-conformance.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| birth-and-parentage | [worlds/fixture/reference/goldens/birth-and-parentage.json](../worlds/fixture/reference/goldens/birth-and-parentage.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| boundary-walk | [worlds/fixture/reference/goldens/boundary-walk.json](../worlds/fixture/reference/goldens/boundary-walk.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| cedar-growth | [worlds/fixture/reference/goldens/cedar-growth.json](../worlds/fixture/reference/goldens/cedar-growth.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| death-and-successor | [worlds/fixture/reference/goldens/death-and-successor.json](../worlds/fixture/reference/goldens/death-and-successor.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| differential-perception | [worlds/fixture/reference/goldens/differential-perception.json](../worlds/fixture/reference/goldens/differential-perception.json) | Resolver version, perception hashes and client-interest hashes; the scenario document (policy version 3 with `attention`, two new assertions) and its hash; `fixture.trash-can` excluded `inattentive` at detail `none` in the two sight perceptions it was a non-participant candidate of (one fewer perception each), and still `direct-target` in the two it is the target of; bundle hashes recomputed. |
| favorite-snack-house | [worlds/fixture/reference/goldens/favorite-snack-house.json](../worlds/fixture/reference/goldens/favorite-snack-house.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| fence-gap-portal | [worlds/fixture/reference/goldens/fence-gap-portal.json](../worlds/fixture/reference/goldens/fence-gap-portal.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| food-decay-and-conservation | [worlds/fixture/reference/goldens/food-decay-and-conservation.json](../worlds/fixture/reference/goldens/food-decay-and-conservation.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| months-fast-forward | [worlds/fixture/reference/goldens/months-fast-forward.json](../worlds/fixture/reference/goldens/months-fast-forward.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| rain-shelter-comfort | [worlds/fixture/reference/goldens/rain-shelter-comfort.json](../worlds/fixture/reference/goldens/rain-shelter-comfort.json) | Resolver version, perception hashes and client-interest hashes (the resolver version is a hash input); every reason unchanged; bundle hashes recomputed. |
| social-learning | [worlds/fixture/reference/goldens/social-learning.json](../worlds/fixture/reference/goldens/social-learning.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| street-dwell | [worlds/fixture/reference/goldens/street-dwell.json](../worlds/fixture/reference/goldens/street-dwell.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| surface-marks | [worlds/fixture/reference/goldens/surface-marks.json](../worlds/fixture/reference/goldens/surface-marks.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| walk-crossings | [worlds/fixture/reference/goldens/walk-crossings.json](../worlds/fixture/reference/goldens/walk-crossings.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| walk-out-of-den | [worlds/fixture/reference/goldens/walk-out-of-den.json](../worlds/fixture/reference/goldens/walk-out-of-den.json) | `versions.audienceResolver` only; bundle hash recomputed. |
| weathered-rock | [worlds/playground/goldens/weathered-rock.json](../worlds/playground/goldens/weathered-rock.json) | `versions.audienceResolver` only; bundle hash recomputed. |
