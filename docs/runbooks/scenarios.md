# Local scenario obligations

Wave 8 [§16.1](../waves/clockgrove-wave-8-living-neighborhood-demo-implementation-plan.md#161-all-ten-named-scenarios)
requires all ten frozen scenario identities to satisfy eleven obligations. The identities and inputs
remain in [the entry declaration](../../tests/ci/wave8-entry.json); neither that freeze nor its goldens
is changed by qualification tooling.

[The matrix declaration](../../tests/ci/scenario-matrix.json) names exact test files and full test
names for each cell. [The evaluator](../../scripts/ci/scenario-matrix.mjs) accepts Vitest JSON reports
and native child `cases` receipts. Native child proofs bind the receipt’s exact `launcher` identity
so a same-named child for another pack cannot satisfy the cell; the declaration also requires its
launcher test to pass. A proof passes only with exactly one matching `passed` status.
Missing, renamed, skipped, pending, failing or ambiguous results fail. Every proof in a nonempty cell
must pass. Every frozen scenario and every obligation is required, even if removed from the declaration.
Unknown or duplicate scenarios and unknown obligations fail the matrix. Source comments and marker
strings carry no status.

The declaration links existing Journal parity, native parity and scenario conformance/replay proofs.
Native client/projection, independent branch and owner recovery are proved by
`apps/runtime/test/scenario-client-branch.long-run.test.ts`, alongside the privacy attack below.
Each of those five cells requires both the launcher and the isolated child for every applicable
case. The non-raccoon row requires all four cases across fixture, mirror-room and playground.

Run `pnpm test:scenarios` from the repository root with the [local toolchain](development.md#tools).
Nightly Qualification runs this command in its qualification-commands job. The runner selects the
declared tests in the simulator and runtime suites, using fresh temporary JSON reports. The native
harness pairs each isolated report with the name of its launcher before starting the child.
The command prints the matrix by scenario and the proof details for failed cells. Any failed
command or incomplete matrix fails qualification. Temporary reports are removed on exit.

Run the evaluator's control test with `pnpm --filter @clockgrove/testkit test ../../tests/ci/scenario-matrix.test.mjs`. Its synthetic
reports prove the tooling's refusal behavior; they do not qualify any runtime scenario.

The native client/branch cases also run the [database privacy attack](../../tests/database/scenario-privacy.mjs)
on each authored final state before forking, including every reference variant and the three-pack
non-raccoon cases. The same attack runs against the database authorization fixtures in `test:db`.
It compares exact authorized inventories with stored cognition, then requires zero private rows for
public-only and empty ceilings while preserving the public journal positive control. The ordinary
scene observer has no actor conversation participation; its one principal and membership fixture
are rolled back with each attack transaction, leaving scenario history unchanged.
`differential-perception` additionally requires nonempty private cognitive events.
Episodes, beliefs, relationships, durable cognition snapshots, decision inputs, search and actor
documents are queried under the ordinary runtime database role. No scenario goldens are imported
to manufacture privacy evidence. Existing conformance covers all three non-raccoon packs and the
engine-neutrality guard.
