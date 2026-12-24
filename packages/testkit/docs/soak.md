# Fixture soak qualification

`pnpm test:soak [empty-output-directory] [horizon-days]` qualifies the fixture reference world
on the scenario engine and native PostgreSQL owner, with model routes off and scripted.
The default horizon is 365 [simulated days](../../../docs/world-and-play.md#time); accepted local proofs use a test-sized horizon
(owner decision on issue #959, comment 7662855611). The command retains schema-validated
daily, 30-day month and year reports plus a four-cell manifest, including failed evidence.
Native catch-up and fast-forward durations come from independent grouped advances of the same
learning-enabled reference artifact as the measured daily run, including resident arrival boundaries.
Both run the `fixture/reference+soak` overlay: the reference world plus one empty arrival nook per
scheduled arrival (days 100, 200 and 300, `world-fixture.ts`), because an actor's location must be
an unoccupied shelter. A nook gives no rain protection, so no resident seeks it before its arrival.
Each nook is within perception range of food, so its resident eats and keeps choosing routines.
Each arrival first waits for the host's post-commit rule pass to cover the partition head, since a
branch forked from a trailing rule baseline is refused.
Each mode retains its full physical state, actual pack/policy provenance and differing physical paths.
The reference equivalence invariant compares exact final clock, weather/environment, lifecycle,
spatial frames/regions/graphs, entity identities/static components, fixed non-actor poses,
process cursors and ecology fields except integration remainders. Per-kind resource totals,
minus journaled additions/consumption/spoilage, agree with the initial reference totals; the kernel
conservation invariant also checks every holder. These are exact shared outcomes, not envelope membership.

Native decisions reread learned beliefs at public command boundaries (`native-parity.ts:657`),
so needs, chosen routines/movement, accounted food/water quantities, ecology integration remainders,
wellbeing and surface wear can differ across grouping plans. Evidence lists every physical difference
and retains the full states; it does not claim their complete hashes match. The measured daily
reference run must satisfy the same exact invariant as the independent continuous reference mode.
Separate qualification-only `fixture/reference+soak-learning-off` runs (the same overlay)
additionally require complete physical hash equality (excluding command revision, private cognition
and promotion-derived ids), recording their own artifact and explicit supported belief/relationship
policy opt-outs. A promoted command's id hashes its rebased changeset, which carries the live head
revision, so each movement an arrival's decisions start has a plan-dependent id. The comparison
traces each such movement to the decision schedule a promotion command created and names it by actor
and start time instead; ordinary commands' ids still compare. Those control durations do not
populate the reference report. The reference world's own files do not change.

Production scheduler perception recording runs after the native fixture's fault-injection hook
for all harness consumers; no fixture option enables it. Native consolidation calls count committed
executions only after rejecting every scoped failed job, so late commit failures cannot silently
underreport work. Skipped reservations are excluded.

The command registration test is tier 2. The full-year matrix has a dedicated nightly
Qualification job; its workflow change is applied after the source command merges. The
operator records the first nightly report on issue #959. It does not change Wave 1 long runs.
