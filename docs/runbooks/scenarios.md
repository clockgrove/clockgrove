# Local scenario obligations

Wave 8 [§16.1](../waves/clockgrove-wave-8-living-neighborhood-demo-implementation-plan.md#161-all-ten-named-scenarios)
requires all ten frozen scenario identities to satisfy eleven obligations. The identities and inputs
remain in [the entry declaration](../../tests/ci/wave8-entry.json); neither that freeze nor its goldens
is changed by qualification tooling.

[The matrix declaration](../../scripts/ci/scenario-matrix.json) names exact test files and full test
names for each cell. [The evaluator](../../scripts/ci/scenario-matrix.mjs) accepts Vitest JSON reports
and native child `cases` receipts. Native child proofs bind the receipt’s exact `launcher` identity
so a same-named child for another pack cannot satisfy the cell; the declaration also requires its
launcher test to pass. A proof passes only with exactly one matching `passed` status.
Missing, renamed, skipped, pending, failing or ambiguous results fail. Every proof in a nonempty cell
must pass. Every frozen scenario and every obligation is required, even if removed from the declaration.
Unknown or duplicate scenarios and unknown obligations fail the matrix. Source comments and marker
strings carry no status.

This first part links existing Journal parity, native parity and scenario conformance/replay proofs.
The native client/projection, independent branch, private-ceiling attack and owner recovery proofs
are subsequent parts of issue #964. Their empty cells deliberately fail evaluation. This declaration
is not a completed scenario qualification and does not register or activate the future nightly
`pnpm test:scenarios` command. Later parts fill those cells with real-path proofs before activation.

Run the evaluator's control test with `pnpm --filter @clockgrove/testkit test ../../tests/ci/scenario-matrix.test.mjs`. Its synthetic
reports prove the tooling's refusal behavior; they do not qualify any runtime scenario. The final
scenario runner must collect reports on its clean candidate and pass them to `evaluateScenarioMatrix`.
