# Testing

## Unit tests are scaffolding

- Write unit tests freely during development for fast feedback.
- Delete them before handoff except the lasting tests below: shipped unit tests pin implementation details and slow CI.
- Exception: high-churn code and tricky pure algorithms poorly reached by integration tests (canonical hashing, codecs, random streams). These retain focused unit tests in directories listed under `unitTestAreas` in `scripts/test-budget.json`; adding one is a reviewed change.

[word-budget]: # (72)

## Lasting tests

- **One test per claim, at the cheapest level that proves it.** Prove a simulation rule in-process, and authorization and storage against PostgreSQL. Use the full stack (native owner, PostgreSQL, HTTP surface) only for claims about the stack, such as recovery or exactly-once delivery. Assert exact values, not presence. Add no second test for a covered claim, and loop over variants only when the variant is the claim.
- **Goldens and parity.** Scenario goldens and replay/parity runs prove determinism across every scenario at once.
- **The database attack suite** (`tests/database/`) proves authorization and isolation.
- Reuse existing fixtures and harnesses. Build no new helper frameworks.

Integration test files carry their kind in the name: `*.postgres.test.ts`, `*.long-run.test.ts` or `*.journey.*.test.ts`. Other `*.test.ts` or `*.test.mjs` files are unit tests.

Browser qualification: `scripts/browser-host/` and `tests/browser-host/` (#1013), nightly Qualification on main, never pull requests. `templates/game-target/` Chromium replay (#1015, `comment:7668848177`): `pnpm --filter @clockgrove/game-target replay:quest` screenshots quest. `pnpm check`/`scripts/check-browser-tests.mjs` refuses browser imports/launches/connections elsewhere. UI journeys downstream; protocol/application engine proofs.

`pnpm run build:browser-host` records size; `pnpm run test:browser-host` checks frozen goldens and tick/month timing in pinned engines. Operator: `--project=chromium` outside sandbox on delivered head (`comment:7670435935`); Firefox/WebKit follow nightly after handover (`comment:7668847469`). [Browser qualification](../../packages/simulator/docs/in-page-host.md#browser-bundle-and-qualification).

[word-budget]: # (198)

### Timeouts

Vitest timeouts are at least 30 s: its 5 s test and 1 s `expect.poll` defaults time out locally passing tests on CI's 2-core runners.

- Every Vitest config (root `vitest.config.ts`, `vitest.workspace.ts` and its inline projects, each package's and app's configs) sets `testTimeout`, `hookTimeout` and `expect.poll.timeout` to at least 30,000 ms.
- No `it`, `test`, `describe`, hook, `expect.poll` or `vi.setConfig` call passes a shorter timeout.
- Polling tests' timeouts exceed their poll windows; otherwise the test expires first, losing the poll's assertion message.

`scripts/check-test-timeouts.mjs`, run by `pnpm check`, enforces this and requires the root `vitest.config.ts` (`pnpm test:replay` runs a bare `vitest run`). It reads literals, literal arithmetic and same-file constants, following aliased Vitest imports. It cannot see a computed timeout, `vi.waitFor` or `vi.waitUntil` (1 s default too).

[word-budget]: # (129)

## Test tiers

Tier 0 and tier 1 files a PR edits block its merge. Tier 0, on pull requests: checks, simulation, database and runtime contracts, 30 s per file (CI runs up to 3× slower). Tier 1, in the merge queue: real-stack journeys, 60 s per file, in five shares of 10 min each; a failure keeps the change off main (owner decision, 2026-12-28). Tier 2, nightly Qualification: long runs, load curves, advisories, 60 min total. A slow test never blocks a change (owner decision, 2026-12-23): the slowest are cut separately, never split or given a longer deadline; tests for new behaviour go in their own file within the same limit. Owner-approved allowances in `scripts/test-file-limit.json` retain tier totals.

- A new test opens with `// test-tier: 0`, `// test-seconds: 1.2`, `// test-claim: …` and, above tier 0, `// test-reason: …`; `//` plus two spaces continues a line. Some packages' older files stay in `test-tiers.json`.
- Every config loads `scripts/test-file-limit.mjs`, which fails an undescribed file and reports one over its tier's budget (`scripts/test-file-limit.json`) in the log and GitHub's step summary. Config timeouts run 4× as hang guards, polls 2×; a test's own stays exact. Long runs are exempt. `pnpm test` runs one package per 4 CPUs.
- `pnpm check` refuses undescribed, twice-described or missing files and absent claims or reasons; it reports recorded seconds over budget.
- `CLOCKGROVE_TEST_TIER` selects a tier; unset, or naming files, runs all. `scripts/ci/change-checks.mjs` runs tier 0; `scripts/ci/affected.mjs` gates uncached suites: workflow, skill and docs changes run none.
- Quality's three `runtime` shares run `test:runtime`'s database files related to the change (`change-checks.mjs runtime-files <base>`) plus edited tier 1 files; the package's `test` runs the rest; `runtime.yml` runs all post-merge.
- Red runs open P0 issues ([evidence](red-tier-evidence.md)).

[word-budget]: # (280)

### Nightly runtime tests

Qualification runs all of `test:runtime` across three standard runners. Vitest balances files by recorded seconds. Each share has 30 minutes. The `qualification-commands` job verifies all three receipts against the candidate and combines them into one `test-runtime` result before Wave 0.

[word-budget]: # (45)

### Timing artifacts

The merge queue's tier 1 and Qualification runs upload `timings.json`, including failures, under **Artifacts**: `test-timings-tier1-<run_id>-<run_attempt>-<share>` or `test-timings-tier2-<run_id>-<run_attempt>-<job>[-<lane>]`.

Extract a red run's artifact into `after/`, the last green run's match into `before/`, then compare:

```bash
pnpm test:timings before/timings.json after/timings.json
```

Output ranks per-file increases and lists changed toolchain versions. Partial runs can omit files.

[word-budget]: # (54)

### Tier 1's time

`scripts/ci/tier1-evidence.mjs` runs package tests alongside two runtime lanes on CI. Share 1 starts with the package total. Deal runtime files longest first by `test-seconds` to the lightest share. Missing or zero times count as the median positive runtime estimate. Timing artifact assembly warns when a file takes twice or half its estimate and differs by at least five seconds. Replay one complete run with `node scripts/ci/tier1-balance.mjs share-{1,2,3,4,5}/timings.json` or pass a single unsharded artifact from the same test inventory.

[word-budget]: # (81)

## A slow test must earn its time

Every operation needs a current reason. Before adding or retaining a test, check or job over 30 s, answer five questions; default to deletion.

1. **What decision or regression does it protect?** A decision already made needs no recurring test. Delete a spike, comparison or equality proof in the pull request that records its result.
2. **Does it test the product or our own tooling?** A developer command or CI script gets one small check that it runs, not a journey.
3. **Is the claim already proven by something cheaper?** The same claim on a second runtime, renderer or longer horizon runs nightly at most.
4. **Does the time come from the claim or from the method?** Waiting on a wall clock, simulating up to a boundary and starting a stack are method. Start at the boundary, control the clock, borrow a shared stack.
5. **What has it caught?** A slow operation with no recorded catch and weak answers above goes.

Moving a slow test nightly does not answer these questions.

[word-budget]: # (179)

## Running one test file

Name the package and package-relative path: `pnpm --filter @clockgrove/runtime test test/material-scene.journey.contract.test.ts`. Root `pnpm test <file>` fails with "Could not find task": Turborepo interprets paths as task names.

`pnpm run test:runtime apps/runtime/test/<name>.postgres.test.ts` runs on half the CPUs, then `alone` files serially. Tier 1 and `alone` files reuse one local Worker build. Tests copy a shared PostgreSQL baseline. Visitor journal copies a private cluster’s baseline for snapshot xmin. Other files stopping PostgreSQL or asserting server-wide state call [`needsOwnDatabaseServer("<why>")`](database.md#one-shared-server-per-test-run).

[word-budget]: # (82)

## The native runtime

The runtime config bundles the native Worker once per run (`@clockgrove/testkit/runtime`). Each test process keeps one Miniflare across files (the `native` project, `isolate: false`), and each test gets its own world on it: a database copy, its own Durable Object and Workflow storage, and a [clock](../world-and-play.md#time) at zero. The parent test runs the file's child tests in its own process. `native-harness.ts` names the exceptions with reasons: `OWN_RUNTIME` (tests that restart the runtime get their own), `ONE_JOURNEY` (one journey written as steps that share one world by design, an owner-accepted exception) and `CHILD_RUN` (files still run in a second Vitest run). `node scripts/runtime-timings.mjs <report>` prints the median native file time and the five slowest files from a `test:runtime` JSON report.

The harness drives Miniflare from Node, not Cloudflare's Vitest integration (`@cloudflare/vitest-plugin`). On issue 723 that integration (1.10.3, Vitest 5.1.2) ran the bundled `WorldDO` and a `WorldReadinessWorkflow`, but refused `child_process.spawnSync` with `ERR_METHOD_NOT_IMPLEMENTED`: it runs test files inside workerd, while the native files and the shared database fixture need Node (`psql`, template copies).

[word-budget]: # (174)

## Reused results

`pnpm check` runs package checks and then Turbo root tasks in `scripts/repository-checks.mjs`. Their separate configuration keeps package globals out of repository hashes. Push and merge-group CI force these tasks. When adding a rule, declare its inputs and plant a violation in `node scripts/test-repository-checks.mjs`.

Package tasks in `turbo.json` follow these rules.

- A package's `check` and `test` hash its own files and, through the `transit` task, those of every workspace package it depends on. `test` depends on `check`.
- Extra package reads, including through root scripts and dependencies’ production code, add the other package’s `transit` to `check.dependsOn`.
- The edge goes on the reader's `check`, not its `transit`, to avoid cycles. For example `domain`, `kernel` and `world-pack-sdk` declare `application` on their `check`.
- `globalDependencies` holds only inputs of every result. Root directories package code reads are `check` and `test` inputs; paths no task reads (workflows, skills, wave plans) are unhashed.
- Never cached: `@clockgrove/testkit#test` (its secret scan reads the whole checkout), `test:db`, `test:runtime`, `test:long-run`, `test:replay`, and any failed task.
- In CI, a pull request's `checks` share only reads the cache main's last push saved (`TURBO_CACHE=local:r`). Test shares use none: `affectedTests` (`scripts/ci/affected.mjs`) picks their packages.

`scripts/check-task-inputs.mjs`, run by `pnpm check`, holds the rule. It refuses:

- a root path a task's files name, directly or through root scripts, outside its inputs and the global ones;
- a package read outside a task's dependencies and inputs, including reads through a root script or a dependency's code.

`node scripts/check-task-inputs.mjs --list` prints the problems alone.

[word-budget]: # (259)

## Budget, checked by `pnpm check`

`scripts/check-test-budget.mjs` compares the change with its base. The base is `CONTRACT_BASE_COMMIT` in CI (a pull request's merge-commit first parent), else `PENDULUM_BASE_SHA`, else the merge base with `origin/main`. A push to `main` skips it: each change passed it before its merge. It counts code lines in `.ts`, `.tsx`, `.mjs`, `.js` and `.sql` files, uncommitted and untracked included.

- Net test lines (added minus deleted) must not exceed half the added production lines, beyond `testLineAllowance` for test-only fixes. A change shrinking the tests always passes.
- A new unit-test file outside `unitTestAreas` is refused.

Exceeding the budget requires a recorded exception, never increased `testLineAllowance`. Each `scripts/test-budget.json` `testLineExceptions` entry names:

- `file`: one test file the change creates;
- `lines`: the most added lines it excuses, set to the change's overrun;
- `decision`: the owner's decision with date and issue;
- `reason`.

Adding one requires review. Entries lapse after merging.

Test code is anything under a `test/` or `tests/` directory or in a `*.test.*` file. `db/` is production code.

[word-budget]: # (163)

## Wave qualification

A wave's qualification command runs its suites once on a frozen candidate and writes a read-only manifest; the manifest is the record.

[Wave 6 qualification](wave6-qualification.md) collects the local evidence manifest.

Run `pnpm eval:memory --suite learning [--out file]` for the paired Wave 6 decisions, testimony, and later observations. Default report: `.qualification/memory-learning.json`.

For Wave 5, commit or stash changes. With the [PostgreSQL toolchain](development.md#tools), run `pnpm run qualify:wave5 [--out <dir>] [--hosted-evidence <dir>]...` (nine §17 suites and `test:db`). Use fresh, empty output (default `.qualification/wave5-<ms>/`). Read `wave5-manifest.json` and `evidence/` (suite logs, scripted evals, §18 samples).

Pass `--hosted-evidence` per [staging artifact](development.md#wave-5-on-staging) (`qualify:wave5:staging`, `qualify:wave5:mcp:staging`) and `--pilot-evidence` per [scripted pilot](../../scripts/ci/run-rubric-pilot.mjs) file. Missing rows stay pending. Real providers remain separate (#3). Never edit manifests.

A manifest proves a claim only from evidence run on its candidate:

- A cited test is named by file and full name and counts only with status `passed` in its suite's Vitest JSON report. A skipped, renamed or deleted test fails its row, naming the row and the test.
- A long-run invariant is decided from the property itself, never from a list of event types. "No conjured resources" uses the kernel's `resource.quantity-conservation@1` verdict and the per-kind conservation equation. "No dead actor acts" uses every event the dead actor performed after its journaled death.

Commands: [development.md](development.md).

[word-budget]: # (215)

## Pruning

Prune unit tests outside `unitTestAreas` when integration tests cover their claims.

[Memory retrieval evaluation](../../tests/evals/retrieval/corpus/README.md) runs nightly: `pnpm eval:memory --suite retrieval`.

See [fixture soak qualification](../../packages/testkit/docs/soak.md) and [`pnpm eval:product`](../../tests/evals/product/README.md).

[word-budget]: # (29)
