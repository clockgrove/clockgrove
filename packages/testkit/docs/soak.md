# Fixture soak qualification

`pnpm test:soak [empty-output-directory] [horizon-days]` qualifies the fixture reference world
on the scenario engine and native PostgreSQL owner, with model routes off and scripted.
The default horizon is 365 simulated days; accepted local proofs use a test-sized horizon
(owner decision on issue #959, comment 7662855611). The command retains schema-validated
daily, 30-day month and year reports plus a four-cell manifest, including failed evidence.
Native catch-up and fast-forward use independent grouped advance commands, including resident
arrival boundaries. They compare physical hashes against an independent daily native control with
the qualification-only `fixture/reference+soak-learning-off` variant. Its authored belief and
relationship policies opt out through the supported pack contract, matching the scenario
collector's learning-off equivalence workload. No physical resources or reference files change.
The artifact records the actual policy values, pack artifact hash and all three command-boundary plans. The measured native
continuity run separately enables production perception and consolidation: learned beliefs read
at command boundaries can change its physical decisions, so it is not the control baseline.
Native consolidation calls count executed, committed jobs, excluding skipped jobs.

The command registration test is tier 2. The full-year matrix has a dedicated nightly
Qualification job; its workflow change is applied after the source command merges. The
operator records the first nightly report on issue #959. It does not change Wave 1 long runs.
