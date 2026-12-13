# Testing

Which tests to keep, and why.

## Unit tests are scaffolding

- Write unit tests freely during development for fast feedback.
- Delete them before handoff except the lasting tests below. Shipped unit tests pin implementation details, slow CI and need upkeep; integration tests already protect behaviour.
- Exception: high-churn code and tricky pure algorithms poorly reached by integration tests (canonical hashing, codecs, random streams). These retain focused unit tests in directories listed under `unitTestAreas` in `scripts/test-budget.json`; adding one is a reviewed change.

## Lasting tests

- **One test per claim, at the cheapest level that proves it.** Prove a simulation rule in-process, and authorization and storage against PostgreSQL. Use the full stack (native owner, PostgreSQL, HTTP surface) only for claims about the stack, such as recovery or exactly-once delivery. Assert exact values, not presence. Add no second test for a covered claim, and loop over variants only when the variant is the claim.
- **Goldens and parity.** Scenario goldens and replay/parity runs prove determinism across every scenario at once.
- **The database attack suite** (`tests/database/`) proves authorization and isolation.
- Reuse existing fixtures and harnesses. Build no new helper frameworks.

Integration test files carry their kind in the name: `*.postgres.test.ts`, `*.long-run.test.ts` or `*.journey.*.test.ts`. Other `*.test.ts` or `*.test.mjs` files are unit tests.

The engine runs no browser: no test, check or job launches one. A client with a user interface tests its own journeys downstream. The engine proves what they reach through protocol and application tests, the plain-text client and the protocol conformance suite. `scripts/check-browser-tests.mjs`, run by `pnpm check`, refuses a Playwright or `@vitest/browser` import and a `chromium`/`firefox`/`webkit` launch or connect in any engine file, naming its file and line.

### Timeouts

Vitest timeouts require at least 30 s. Vitest's 5 s test and 1 s `expect.poll` defaults time out tests on CI's 2-core runners that pass locally.

- Every Vitest config (root `vitest.config.ts`, `vitest.workspace.ts` and its inline projects, each package's and app's configs, `tests/ci/`) sets `testTimeout`, `hookTimeout` and `expect.poll.timeout` to at least 30,000 ms.
- No `it`, `test`, `describe`, hook, `expect.poll` or `vi.setConfig` call passes a shorter timeout.
- Polling tests set their timeout above their poll windows; otherwise the test expires first, losing the poll's assertion message.

`scripts/check-test-timeouts.mjs`, run by `pnpm check`, enforces this and requires the root `vitest.config.ts` (`pnpm test:replay` runs a bare `vitest run`). It reads literals, literal arithmetic and same-file constants, following aliased Vitest imports. It cannot see a computed timeout, and does not cover `vi.waitFor` or `vi.waitUntil`, which share the 1 s default.

## Test tiers

Only tier 0 blocks a merge. Tier 0, on pull requests: checks, simulation, database and runtime contracts, 30 s per file (CI runners are up to 3× slower than a local machine). Tier 1, after merges to main: real-stack journeys, 60 s per file, 10 min total. Tier 2, nightly Qualification: long runs, load curves, advisories, 60 min total. Cut slow tests without splitting or sharding. Owner-approved allowances in `scripts/test-file-limit.json` retain tier totals.

- Each package's `test-tiers.json` (root: `tests/test-tiers.json`) gives each file's tier (default 0), claim, seconds and, above tier 0, a reason. A file over 30 s needs a verdict by the five questions below.
- Every config loads `scripts/test-file-limit.mjs`, which fails a file over its tier's budget (`scripts/test-file-limit.json`) or unlisted. Long runs are exempt. `pnpm test` runs one package per 4 CPUs.
- `pnpm check` refuses an unlisted file or a missing claim or reason; `tests/ci/test-tiers.test.mjs` checks listed seconds against budgets.
- `CLOCKGROVE_TEST_TIER` selects a tier; unset, or naming files, runs all. `scripts/ci/change-checks.mjs` runs tier 0; `scripts/ci/affected.mjs` gates uncached suites: docs-only changes run no database test.
- Red tiers open P0 issues ([tier 1 evidence](red-tier-evidence.md)).

### Timing artifacts

Main's Tier 1 and Qualification runs upload `timings.json`, including failures, under **Artifacts**: `test-timings-tier1-<run_id>-<run_attempt>` or `test-timings-tier2-<run_id>-<run_attempt>-<job>[-<lane>]`.

For a red run, download its artifact and the last green run's matching workflow/job/lane artifact. Extract separately into `after/` and `before/`, then compare:

```bash
pnpm test:timings before/timings.json after/timings.json
```

Output ranks per-file increases in seconds and lists changed toolchain versions. Partial runs can omit files. Existing gates and GitHub artifact retention apply.

## A slow test must earn its time

Every operation needs a current reason (owner decision, 2026-12-01). Before adding or retaining a test, check or job over 30 s, answer five questions; default to deletion.

1. **What decision or regression does it protect?** A decision already made needs no recurring test. Delete a spike, comparison or equality proof in the pull request that records its result.
2. **Does it test the product or our own tooling?** A developer command or CI script gets one small check that it runs, not a journey.
3. **Is the claim already proven by something cheaper?** The same claim on a second runtime, renderer or longer horizon runs nightly at most.
4. **Does the time come from the claim or from the method?** Waiting on a wall clock, simulating up to a boundary and starting a stack are method. Start at the boundary, control the clock, borrow a shared stack.
5. **What has it caught?** A slow operation with no recorded catch and weak answers above goes.

Moving a slow test nightly does not answer these questions.

## Running one test file

Name the package and package-relative path: `pnpm --filter @clockgrove/runtime test test/material-scene.journey.contract.test.ts`. Root `pnpm test <file>` fails with "Could not find task": Turborepo interprets paths as task names.

Run a runtime Postgres file through the root runtime config: `pnpm run test:runtime apps/runtime/test/<name>.postgres.test.ts`. That config starts one PostgreSQL server per run and gives each test a fresh copy of the baseline. Files run in parallel on half the machine's CPUs, after its `alone` project runs the files near 60 s one at a time. A file that stops the server or asserts on server-wide state calls `needsOwnDatabaseServer("<why>")` ([database runbook](database.md#one-shared-server-per-test-run)).

## The native runtime

The runtime config bundles the native Worker once per run (`@clockgrove/testkit/runtime`). Each test process keeps one Miniflare across files (the `native` project, `isolate: false`), and each test gets its own world on it: a database copy, its own Durable Object and Workflow storage, and a clock at zero. The parent test runs the file's child tests in its own process. `native-harness.ts` names the exceptions with reasons: `OWN_RUNTIME` (tests that restart the runtime get their own), `ONE_JOURNEY` (one journey written as steps that share one world by design, an owner-accepted exception) and `CHILD_RUN` (files still run in a second Vitest run). `node scripts/runtime-timings.mjs <report>` prints the median native file time and the five slowest files from a `test:runtime` JSON report.

The harness drives Miniflare from Node, not Cloudflare's Vitest integration (`@cloudflare/vitest-plugin`). On issue 723 that integration (1.10.3, Vitest 5.1.2) hosted the bundled `WorldDO` and a `WorldReadinessWorkflow`, but refused `child_process.spawnSync` with `ERR_METHOD_NOT_IMPLEMENTED`: it runs test files inside workerd, while the native files and the shared database fixture need Node (`psql`, template copies).

## Reused results

`pnpm check` and `pnpm test` run package tasks through Turborepo, which replays results when all input hashes match. Incorrect reuse hides failures, so `turbo.json` declares reads broadly: uncertain paths are global inputs (owner decision, 2026-12-01).

- A package's `check` and `test` hash its own files and, through the `transit` task, those of every workspace package it depends on. `test` depends on `check`.
- A package whose files read another package outside its dependencies adds that package's `transit` to its `check`'s `dependsOn`. This covers packages named by a root script its files run or import (followed through every such script), and packages read by the non-test code of its dependencies.
- The edge goes on the reader's `check`, not its `transit`, to avoid cycles. For example `domain`, `kernel` and `world-pack-sdk` declare `application` on their `check`.
- Every path outside `packages/*` and `apps/*` is in `globalDependencies`, so a change there re-runs every task. Only documentation (`docs/**`, root `*.md`) unnamed by code is excluded; docs-only changes reuse every result.
- Never cached: `@clockgrove/testkit#test` (its secret scan reads the whole checkout), `test:db`, `test:runtime`, `test:long-run`, `test:replay`, and any failed task.
- In CI, a pull request restores the cache main's last Quality run saved and only reads it (`TURBO_CACHE=local:r`). Only a main push saves it, after running its `check` and `test` tasks.

`scripts/check-task-inputs.mjs`, run by `pnpm check`, holds the rule. It refuses:

- a file outside the package tree that is not a global input (documentation excepted);
- a document named by a string literal in code that is not a global input;
- a package read outside a task's dependencies and inputs, including reads through a root script or a dependency's code.

Its controls drop a declaration and require a refusal, and edit a read document and a source file and require Turbo's dry-run hashes to change; each file is restored afterwards. `node scripts/check-task-inputs.mjs --list` prints the problems alone.

## Budget, checked by `pnpm check`

`scripts/check-test-budget.mjs` compares the change with its base. The base is `CONTRACT_BASE_COMMIT` in CI (a pull request's merge-commit first parent, a push's previous `main`), else `PENDULUM_BASE_SHA`, else the merge base with `origin/main`. It counts code lines in `.ts`, `.tsx`, `.mjs`, `.js` and `.sql` files, uncommitted and untracked ones included.

- Net test lines (added minus deleted) must not exceed added production lines, beyond `testLineAllowance` for test-only fixes. Aim for about half. A change that shrinks the tests always passes.
- A new unit-test file outside `unitTestAreas` is refused.

Exceeding the budget requires a recorded exception, never increased `testLineAllowance`. Each `scripts/test-budget.json` `testLineExceptions` entry names:

- `file`: one test file the change creates;
- `lines`: the most added lines it excuses, set to the change's overrun;
- `decision`: the owner's decision with date and issue;
- `reason`.

Adding one requires review. The check prints each excused file. Entries lapse after merging: later bases no longer see file creation.

Test code is anything under a `test/` or `tests/` directory or in a `*.test.*` file. `db/` is production code.

## Wave qualification

A wave's qualification command runs its suites once on a frozen candidate and writes a read-only manifest; the manifest is the record.

[Wave 6 qualification](wave6-qualification.md) collects the local evidence manifest.

Run `pnpm eval:memory --suite learning [--out file]` for the paired Wave 6 decisions, testimony, and later observations. The default report is `.qualification/memory-learning.json`.

For Wave 5:

1. Commit or stash every change, so the manifest records a clean candidate.
2. On a host with the PostgreSQL toolchain of [development.md](development.md#tools), run `pnpm run qualify:wave5 [--out <dir>]`. It runs the nine §17 suites and `test:db`.
3. Read `<dir>/wave5-manifest.json` (default `<dir>` is `.qualification/wave5-<ms>/`). Suite logs, scripted eval reports and §18 samples are in `<dir>/evidence/`.

A second run needs a new directory; the command refuses an existing non-empty one, an aborted run's included. Hosted, real-provider and human-owned items stay `pending` with their owner; never edit a manifest to change them.

A manifest proves a claim only from evidence that ran on its candidate:

- A cited test is named by file and full name and counts only with status `passed` in its suite's Vitest JSON report. A skipped, renamed or deleted test fails its row, naming the row and the test.
- A long-run invariant is decided from the property itself, never from a list of event types. "No conjured resources" uses the kernel's `resource.quantity-conservation@1` verdict and the per-kind conservation equation. "No dead actor acts" uses every event the dead actor performed after its journaled death.

See [development.md](development.md) for each command.

## Pruning

Prune unit tests outside `unitTestAreas` when integration tests cover their claims.

[Memory retrieval evaluation](../../tests/evals/retrieval/corpus/README.md) runs nightly: `pnpm eval:memory --suite retrieval`.

## Fixture soak qualification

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
