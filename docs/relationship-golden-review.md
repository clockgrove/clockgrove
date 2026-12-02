# Issue 541: relationship golden review

I reviewed the conformance-generated bundles with the [golden review workflow](../packages/simulator/docs/conformance.md#golden-review-workflow). `pnpm run goldens:regenerate` rewrote 16 goldens and wrote 1 new one (`familiar-neighbour`).

**The change.** The scenario runner now settles relationships in the same post-call fold as beliefs ([scenarios](../packages/simulator/docs/scenarios.md#cognition)). Each declared actor's own full-detail perception of another actor's arrival (`presence`), or of another actor eating at the holder it is seeking food at (`harm`), revises its edges toward that actor under the pack's `clockgrove.relationship-policy` ([relationships](../packages/kernel/docs/relationships.md)). At the end of each call, every known edge decays up to the state's simulation time. Each run records the policy version and the revisions under `cognition`.

`fixture/reference` (`clockgrove.fixture-hall`) is the only committed pack that declares cognitive actors (`fixture.companion`, `fixture.dependent` and `fixture.keeper`). It now installs `fixture.relationship@1` (`policies/relationship.json`), whose numbers equal the engine default. The neutral `fixture` pack and `playground` declare no cognitive actors, so their goldens are byte-identical and are not listed. The two Wave 1 long-run documents have no golden, and their per-PR qualifier still passes (their `learning: "off"` does not turn relationships off, and their equivalences compare events and final state, which relationships do not touch).

## Method

I decoded each regenerated golden's canonical form and compared it structurally with its predecessor at `HEAD`. In every one of the 16 goldens, exactly these paths differ, and nothing else:

- `artifact.contentHash`, `artifact.resourceManifestHash` and `genesis.bundleHash`: the new policy resource is part of the pack;
- `runs[].cognition.relationshipPolicy` (new): `fixture.relationship@1`;
- `runs[].cognition.relationships` (new): each revision as `{ call, eventId, payloadHash, ...payload }`;
- the derived `bundleHash`.

**No decision changes.** `decisions`, `commands`, `events`, `eventCounts`, rule records, `perception`, `cognition.episodes` and `cognition.beliefs`, `finalState` and its hash, and `replay` are identical in every run of every golden. Nothing reads relationships: they are not part of the learned decision input, the scorer or `DecisionTrace`. Every assertion still passes, every declared equivalence still holds, and no scenario document changed.

## What forms the revisions

Every revision in these goldens is owned by `fixture.keeper` or `fixture.companion`. `fixture.dependent`'s perceptions are `reduced` (the perception policy's access rule), so it never holds a relationship. Two kinds of evidence occur:

- **`presence`**: the keeper or companion sees another actor's `movement.completed`. This includes the dependent's routine walks, the keeper's or companion's walks (each sees the other), and the visitors of `street-dwell`. Each gives `familiarity` +500 and `trust` +100, so presence revisions come in pairs.
- **`harm`**: the keeper or companion sees another actor eat at the holder it is seeking food at. In the long scenarios the dependent, and the child born in `birth-and-parentage`'s lineage (`child_f49de9971bf27e7d`), eat at the snack dish the keeper or companion is walking to. Each gives `trust` −2500 (only once trust exists; a harm never forms trust) and `fear` +1500.
- **`decay`** occurs only in scenarios that span more than a week without new evidence on an edge: every 604800000 ms, `familiarity` −250, `trust` −100 and `fear` −500.

A `main` run and its fast-forward variant can differ where the keeper's choice of food holder differs between them, as decided in #485 (cognition settles only between calls). In `cedar-growth`, `main`'s keeper learns to eat at the trash can, but `offline`'s keeps walking to the snack dish. There the dependent eats in its sight, which gives 44 harms in `offline` and none in `main`.

## Per golden

Counts are revisions per run: owner → other actor, kind × count.

| Scenario | Golden file | Reviewed change |
| --- | --- | --- |
| birth-and-parentage | [birth-and-parentage.json](../worlds/fixture/reference/goldens/birth-and-parentage.json) | Pack hashes and `cognition.relationships` only. Both runs have 36 revisions: keeper → dependent presence ×4, harm ×24, decay ×1; companion → dependent presence ×2, harm ×2, decay ×2; companion → child harm ×1. |
| boundary-walk | [boundary-walk.json](../worlds/fixture/reference/goldens/boundary-walk.json) | Pack hashes and `cognition.relationships` only. Both runs have 18 revisions: companion → keeper presence ×12; companion → dependent presence ×2, harm ×2; keeper → dependent presence ×2. |
| cedar-growth | [cedar-growth.json](../worlds/fixture/reference/goldens/cedar-growth.json) | Pack hashes and `cognition.relationships` only. `main` has 22 revisions (no keeper harm, see above); `offline` has 64 (keeper → dependent harm ×44). Both have companion → dependent and keeper → dependent decay. |
| death-and-successor | [death-and-successor.json](../worlds/fixture/reference/goldens/death-and-successor.json) | Pack hashes and `cognition.relationships` (68 revisions: keeper → dependent harm ×46, presence ×4, decay ×3; companion → dependent ×9; companion → child harm ×6) only. |
| differential-perception | [differential-perception.json](../worlds/fixture/reference/goldens/differential-perception.json) | Pack hashes and an empty `cognition.relationships` only. The visitor is created, not moved, and the keeper's meal is its own. |
| favorite-snack-house | [favorite-snack-house.json](../worlds/fixture/reference/goldens/favorite-snack-house.json) | Pack hashes and `cognition.relationships` (6 revisions) only. |
| fence-gap-portal | [fence-gap-portal.json](../worlds/fixture/reference/goldens/fence-gap-portal.json) | Pack hashes and `cognition.relationships` only: 6, 8 and 4 revisions in `main`, `gate-closed` and `gate-hop`. |
| food-decay-and-conservation | [food-decay-and-conservation.json](../worlds/fixture/reference/goldens/food-decay-and-conservation.json) | Pack hashes and `cognition.relationships` (14 revisions) only. |
| learned-snack-dish | [learned-snack-dish.json](../worlds/fixture/reference/goldens/learned-snack-dish.json) | Pack hashes and `cognition.relationships` (6 in `main`, 4 in `control`) only. `main`'s keeper walks to the dish, so the companion sees its arrival (companion → keeper presence ×2). |
| months-fast-forward | [months-fast-forward.json](../worlds/fixture/reference/goldens/months-fast-forward.json) | Pack hashes and `cognition.relationships` (78 revisions in each run, including 18 decay revisions) only. |
| rain-shelter-comfort | [rain-shelter-comfort.json](../worlds/fixture/reference/goldens/rain-shelter-comfort.json) | Pack hashes and `cognition.relationships` (4 presence revisions in each run) only. |
| social-learning | [social-learning.json](../worlds/fixture/reference/goldens/social-learning.json) | Pack hashes and `cognition.relationships` (12 revisions) only. The scripted decisions it pins are unchanged. |
| street-dwell | [street-dwell.json](../worlds/fixture/reference/goldens/street-dwell.json) | Pack hashes and `cognition.relationships` only. Each run has 24 presence revisions: the keeper and companion toward the four visitors. |
| surface-marks | [surface-marks.json](../worlds/fixture/reference/goldens/surface-marks.json) | Pack hashes and `cognition.relationships` (10 presence revisions in each run) only. |
| walk-crossings | [walk-crossings.json](../worlds/fixture/reference/goldens/walk-crossings.json) | Pack hashes and `cognition.relationships` only: 35, 35 and 8 revisions in `main`, `offline` and `no-walks`. |
| walk-out-of-den | [walk-out-of-den.json](../worlds/fixture/reference/goldens/walk-out-of-den.json) | Pack hashes and `cognition.relationships` (10 presence revisions in each run: keeper → companion ×6 from the companion's three walks) only. |
| familiar-neighbour | [familiar-neighbour.json](../worlds/fixture/reference/goldens/familiar-neighbour.json) | New; see below. |

## The `familiar-neighbour` golden

One run, `main`, whose steps are:

1. Fast-forward to 8700000000 (`before-visits`).
2. Feed the keeper one unit at `fixture.snack-dish` (`meal`). As in `learned-snack-dish`, the meal forms its belief and so sends it to the dish at its hungry decision.
3. Walk `fixture.dependent` 21 times between `porch-step` and `trash-front` (`visit-01` to `visit-21`). The keeper stands at `trash-front`, so it sees each arrival.
4. Fast-forward to 8726400001 (`hungry`). At 8726400000 the keeper starts walking to the dish.
5. `fixture.dependent` eats one unit at the dish (`theft`, `resource.consume` with `consumerId: fixture.dependent`).
6. Fast-forward to 9940000000 (`later`), past two decay intervals.

- **Familiarity from the keeper's own experience.** Each arrival is a `presence` perception of the keeper's own. It revises `relationship:2ba142ed…` (keeper → dependent, `familiarity`) by +500: revisions 1 to 20 run from 500 to 10000, and revision 21 is held at the cap, 10000. The companion sees the same arrivals and forms its own edges. The dependent forms none, although it shares the keeper's space and perceives the keeper's moves, including its arrival at the snack dish (`movement.completed` at 8726419207) and its later daily arrivals. The fixture perception policy reduces everything the dependent perceives, and a `reduced` perception names no actor (`perceived.actorId` is present only at `full` detail), so none of those perceptions is a perception of the keeper, and the policy's evidence needs a `full` perception of another actor. The journey test captures every perception the run settles and asserts both halves: each of the dependent's perceptions is `reduced` and names no actor, and each evidence revision in the run cites a `full` perception its owner recorded of the actor the edge points to.
- **Harm keeps history.** The keeper sees the dependent eat at the dish it is walking to. That `harm` perception (`perception:13b4cdbe…`, event `eventid_f308f4564f97077a`) gives keeper → dependent `trust` revision 22 (`relationship-revision:d392689d…`) at 2100 − 2500 → 0. It cites the perception, and its `previousRevisionId` is revision 21 (`relationship-revision:cbafbf8e…`, 2100, `presence`), which stays in the record. The same perception forms `fear` revision 1 at 1500.
- **Decay in simulation time.** The companion's `familiarity` toward the dependent was last reinforced at 8700155435. It decays to 9750 at 9304955435 and to 9500 at 9909755435 (revisions 22 and 23, `reinforcedAt` 8700155435, no evidence), and its `trust` decays from 2100 to 2000 and then 1900 at the same times. The keeper's familiarity, reinforced by the dependent's routine arrival at 8939405254, decays once, to 9750 at 9544205254. In the later days the dependent eats daily at the dish the keeper walks to, and each meal is a new harm, so the keeper's `fear` reaches the cap and its trust, raised by 100 at that arrival, is back at 0.

The scenario's own assertions pin the first arrival, the cap, the theft's trust and fear revisions, and both of the companion's decay steps (`first-week-decay-*`, `second-week-decay-*`), so the conformance suite checks them each time it runs the scenario and matches its golden.

`packages/simulator/test/scenario/relationships.journey.test.ts` does not replay the whole scenario. It runs the shortest span of its steps that shows each claim, in-process:

- **Arrivals, cap and harm.** The steps up to `theft`, run twice with every model route disabled. The two bundles are byte-identical, and the test makes the familiarity, asymmetry and harm assertions above on them.
- **Decay.** No steps are run. The test starts from the golden's state of the companion's `familiarity` (10000) and `trust` (2100) toward the dependent at their last reinforcement, and folds them through the kernel's relationship fold, as the runner calls it, up to one interval less 1 ms and up to one interval. The first gives no revision; the second gives one per edge, losing its type's declared amount (250 and 100) with no evidence, and it is the decay revision the golden holds (same event ID and payload hash).

Journals recorded before this Objective are not replayed: pre-release, earlier data is not kept compatible (AGENTS.md, owner decision of 2026-12-01), so relationships have no replay port. "No decision changes" rests on the goldens above, which differ from `main` only in the paths listed at the top of this review.

## Parity harnesses

The Journal parity harness runs each scenario's kernel calls through the journal use cases, but cognition is still settled by the runner, so journaled runs give the same `cognition`. The native-owner and autonomous parity harnesses compare state and semantic hashes, which relationships do not change. Relationships have no writer yet (`RelationshipRouteError`), so nothing is stored.
