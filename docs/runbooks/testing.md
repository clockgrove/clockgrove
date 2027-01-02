# Testing

## Unit tests are scaffolding

- Write unit tests freely during development for fast feedback.
- Delete them before handoff except the lasting tests below: shipped unit tests pin implementation details and slow CI.
- Exception: high-churn code and tricky pure algorithms poorly reached by integration tests (canonical hashing, codecs, random streams). These retain focused unit tests in directories listed under `unitTestAreas` in `scripts/test-budget.json`; adding one is a reviewed change.

## Lasting tests

- **One test per claim, at the cheapest level that proves it.** Prove a simulation rule in-process, and authorization and storage against PostgreSQL. Use the full stack (native owner, PostgreSQL, HTTP surface) only for claims about the stack, such as recovery or exactly-once delivery. Assert exact values, not presence. Add no second test for a covered claim, and loop over variants only when the variant is the claim.
- **Goldens and parity.** Scenario goldens and replay/parity runs prove determinism across every scenario at once.
- **The database attack suite** (`tests/database/`) proves authorization and isolation.
- Reuse existing fixtures and harnesses. Build no new helper frameworks.

Classify by what starts, including helpers and suite setup. A world, server, browser, database or installed package makes the file integration (tier 1). Keep dedicated long runs in tier 2. Pure state transitions are unit work (tier 0).

Browser qualification: `scripts/browser-host/` and `tests/browser-host/` (#1013), nightly Qualification on main, never pull requests. `templates/game-target/` Chromium replay (#1015, `comment:7668848177`): `pnpm --filter @clockgrove/game-target replay:quest` screenshots quest. `pnpm check`/`scripts/check-browser-tests.mjs` refuses browser imports/launches/connections elsewhere. UI journeys downstream; protocol/application engine proofs.

`pnpm run build:browser-host` records size; `pnpm run test:browser-host` checks frozen goldens and tick/month timing in pinned engines. Operator: `--project=chromium` outside sandbox on delivered head (`comment:7670435935`); Firefox/WebKit follow nightly after handover (`comment:7668847469`). [Browser qualification](../../packages/simulator/docs/in-page-host.md#browser-bundle-and-qualification).

### Timeouts

Vitest timeouts are at least 30 s: its 5 s test and 1 s `expect.poll` defaults time out locally passing tests on CI's 2-core runners.

- Every Vitest config (root `vitest.config.ts`, `vitest.workspace.ts` and its inline projects, each package's and app's configs) sets `testTimeout`, `hookTimeout` and `expect.poll.timeout` to at least 30,000 ms.
- No `it`, `test`, `describe`, hook, `expect.poll` or `vi.setConfig` call passes a shorter timeout.
- Polling tests' timeouts exceed their poll windows; otherwise the test expires first, losing the poll's assertion message.

`scripts/check-test-timeouts.mjs`, run by `pnpm check`, enforces this and requires the root `vitest.config.ts` (`pnpm test:replay` runs a bare `vitest run`). It reads literals, literal arithmetic and same-file constants, following aliased Vitest imports. It cannot see a computed timeout, `vi.waitFor` or `vi.waitUntil` (1 s default too).

## Test tiers

PRs and merge groups run affected units, edited tier 1 files by name and database upgrade verification. Nightly Qualification runs every tier. Keep the 30 s unit and 60 s integration budgets. A moved file retains 30 s with `// test-tier: 1 (30s)` or `"limit": 30`. Named allowances still apply.

- A new test opens with `// test-tier: 0`, `// test-seconds: 1.2`, `// test-claim: …` and, above tier 0, `// test-reason: …`; `//` plus two spaces continues a line. Some packages' older files stay in `test-tiers.json`.
- Every config loads `scripts/test-file-limit.mjs`, which fails an undescribed file and reports one over its tier's budget (`scripts/test-file-limit.json`) in the log and GitHub's step summary. Config timeouts run 4× as hang guards, polls 2×; a test's own stays exact. Long runs are exempt. `pnpm test` runs one package per 4 CPUs.
- `pnpm check` refuses undescribed, twice-described or missing files and absent claims or reasons; it reports recorded seconds over budget.
- `CLOCKGROVE_TEST_TIER` selects a tier; unset, or naming files, runs all. `scripts/ci/change-checks.mjs` runs tier 0; `scripts/ci/affected.mjs` gates uncached suites: workflow, skill and docs changes run none.
- `pnpm check` rejects tier 0 launches. Set `test-tier: 1` and explain the startup in `test-reason`. The database attacks run nightly and on pinned qualification.
- Red runs open P0 issues ([evidence](red-tier-evidence.md)). Pendulum repairs one `tier1-red` alert. Qualification verifies the merge, closing on green or reopening with remaining failures.
- Before cave deployment run `gh workflow run qualification.yml --ref main -f only=tier1 -f commit=<full-sha>`. Admission requires every passing share on that main commit.

### Nightly runtime tests

Qualification runs all of `test:runtime` across six standard runners. Vitest balances files by recorded seconds. Each share has 30 minutes. The `qualification-commands` job verifies all three receipts against the candidate and combines them into one `test-runtime` result before Wave 0.

### Timing artifacts

Qualification uploads `timings.json`, including failures, under **Artifacts**: `test-timings-tier1-<run_id>-<run_attempt>-<share>` or `test-timings-tier2-<run_id>-<run_attempt>-<job>[-<lane>]`.

Extract a red run's artifact into `after/`, the last green run's match into `before/`, then compare:

```bash
pnpm test:timings before/timings.json after/timings.json
```

Output ranks per-file increases and lists changed toolchain versions. Partial runs can omit files.

### Database trips

The test log lists the ten longest serial runs, worst first. Multiply trips by 40 ms for the displayed seconds of network waiting. The relay injects no delay. Find every figure under `files[].work` in `timings.json`, with standalone setup under `setup`. A Worker line counts its own [database work](runtime.md), and a player line includes awaited owners. Never add them. Each local `psql` or `pg_dump` process counts separately, including the completion exchange for COPY FROM.

Compare the maximum per file, full test name, kind and work name. Native children contribute work to the parent artifact without counting their elapsed time twice. The timing command compares two supplied reports. Scheduled main runs every timed share twice in parallel. Before comparison, `database-trips` requires both sets of artifacts for this attempt and prints each pair as steady or varying. Rerun **all jobs** together. A partial rerun cannot replace the reference.

The first complete night seeds `passing-database-trips`. Compare the lower of tonight's two maxima to the high end of the last passing range. A single observation stands alone. One extra trip fails if both runs show it. Overlapping ranges retain their combined endpoints so a low draw cannot reset a known high. A lower disjoint range replaces the old one. Removed work passes. New player calls must clear the previous global player maximum to fail. A failure leaves the reference unchanged.

Parallel flights can finish in different orders. If the deeper observation still has overlapping flights (total flights exceed depth) and the total is unchanged, treat the difference as scheduling variation. This can miss a reordering that reduces concurrency while preserving some overlap. A fully serial run or an increase in total flights gets the ordinary depth comparison. Player totals include awaited owners.

Run `node scripts/ci/prove-trips.mjs` for the comparison cases or add `--repeat` for five PostgreSQL journeys. In two local runs 69 figures matched, including six trips for the batched schema installation, eight for the upgrade and 916, 278 and 459 for the populated copy's schema dump, snapshot and restore. In deployed-start, player `play_act` measured 238 then 236 and Worker `ActorAgentDO.playTalk` 163 then 161. These observations set no budgets.

### Tier 1's time

Quality deals affected packages by measured wall time, falling back to file estimates for unmeasured packages. The 26 ten-minute shares take all tier 1 files longest first, assigning each to the lightest share. Zero estimates get the median positive time. Review drift in timing artifacts and replay a complete run with `node scripts/ci/tier1-balance.mjs share-*/timings.json` or one unsharded artifact.

## A slow test must earn its time

Every operation needs a current reason. Before adding or retaining a test, check or job over 30 s, answer five questions; default to deletion.

1. **What decision or regression does it protect?** A decision already made needs no recurring test. Delete a spike, comparison or equality proof in the pull request that records its result.
2. **Does it test the product or our own tooling?** A developer command or CI script gets one small check that it runs, not a journey.
3. **Is the claim already proven by something cheaper?** The same claim on a second runtime, renderer or longer horizon runs nightly at most.
4. **Does the time come from the claim or from the method?** Waiting on a wall clock, simulating up to a boundary and starting a stack are method. Start at the boundary, control the clock, borrow a shared stack.
5. **What has it caught?** A slow operation with no recorded catch and weak answers above goes.

Moving a slow test nightly does not answer these questions.

## Running one test file

Run `pnpm run test:one tests/ci/tier-headers.test.mjs -t "reads a test"` from the repository root. Omit `-t "reads a test"` to run the whole file.

`pnpm run test:runtime apps/runtime/test/<name>.postgres.test.ts` runs on half the CPUs, or fewer where memory is short, then `alone` files serially. Tier 1 and `alone` files reuse one local Worker build. Tests copy a shared PostgreSQL baseline. Visitor journal copies a private cluster’s baseline for snapshot xmin. Other files stopping PostgreSQL or asserting server-wide state call [`needsOwnDatabaseServer("<why>")`](database.md#one-shared-server-per-test-run).

## The native runtime

The runtime config bundles the native Worker once per run (`@clockgrove/testkit/runtime`). Each test process keeps one Miniflare across files (the `native` project, `isolate: false`), and each test gets its own world on it: a database copy, its own Durable Object and Workflow storage, and a [clock](../world-and-play.md#time) at zero. The parent test runs the file's child tests in its own process. `native-harness.ts` names the exceptions with reasons: `OWN_RUNTIME` (tests that restart the runtime get their own), `ONE_JOURNEY` (one journey written as steps that share one world by design, an owner-accepted exception) and `CHILD_RUN` (files still run in a second Vitest run). `node scripts/runtime-timings.mjs <report>` prints the median native file time and the five slowest files from a `test:runtime` JSON report.

The harness drives Miniflare from Node, not Cloudflare's Vitest integration (`@cloudflare/vitest-plugin`). On issue 723 that integration (1.10.3, Vitest 5.1.2) ran the bundled `WorldDO` and a `WorldReadinessWorkflow`, but refused `child_process.spawnSync` with `ERR_METHOD_NOT_IMPLEMENTED`: it runs test files inside workerd, while the native files and the shared database fixture need Node (`psql`, template copies).

## Reused results

Run `pnpm check:repo` before each commit. `pnpm check` runs these rules before package checks. Separate Turbo configuration excludes package globals from rule hashes. Push and merge-group CI force all rules. Declare inputs in `scripts/repository-checks.mjs` and plant violations in `scripts/test-repository-checks.mjs`.

Local `pnpm run check:affected` compares the tree (including untracked files) with the merge base of `origin/main` (fallback `main`), follows Turbo dependencies, includes shared-file readers and runs repository checks. Without a base it runs everything. CI keeps `pnpm check`. Compare both with `node scripts/test-check-affected.mjs`.

Both group compatible TypeScript projects, caching state in `.turbo/cache/types`. Run tests alone with `pnpm exec turbo run test --filter=@clockgrove/domain` or check alone with `pnpm --filter @clockgrove/domain check`.

Package tasks in `turbo.json`:

- Keep default inputs and `transit` for workspace dependencies. Declare extra reads separately for tests and checks.
- Reserve globals for common inputs. List exact shared paths for compilation and check scripts. Keep runtime fixtures on test tasks.
- Never cached: `@clockgrove/testkit#test` (its secret scan reads the whole checkout), `test:db`, `test:runtime`, `test:long-run`, `test:replay`, and any failed task.
- In CI, a pull request's `checks` share only reads the cache main's last push saved (`TURBO_CACHE=local:r`). Test shares use none: `affectedTests` (`scripts/ci/affected.mjs`) picks their packages.

`scripts/check-task-inputs.mjs`, run by `pnpm check`, holds the rule. It refuses:

- missing or unused shared check inputs and uncovered test reads, including through scripts;
- a package read outside a task's dependencies and inputs, including reads through a root script or a dependency's code.

`node scripts/check-task-inputs.mjs --list` prints the problems alone.

For input-rule CPU and peak memory comparisons, use three fresh local clones per revision on one machine. Install frozen dependencies, run `node scripts/feature-lists.mjs`, then run `/usr/bin/time -f '%U %S %M' node scripts/repository-checks.mjs inputs` before and after appending a comment to `packages/kernel/src/canonical.ts`. Compare median user plus system seconds and report every peak RSS (KiB on Linux). The rule opens fresh native compiler projects on each run. It batches overlapping projects to share parsing within the memory limit.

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

## Wave qualification

A wave's qualification command runs its suites once on a frozen candidate and writes a read-only manifest; the manifest is the record.

[Wave 6 qualification](wave6-qualification.md) collects the local evidence manifest.

Run `pnpm eval:memory --suite learning [--out file]` for the paired Wave 6 decisions, testimony, and later observations. Default report: `.qualification/memory-learning.json`.

For Wave 5, commit or stash changes. With the [PostgreSQL toolchain](development.md#tools), run `pnpm run qualify:wave5 [--out <dir>] [--hosted-evidence <dir>]...` (nine scenario suites and `test:db`). Use fresh, empty output (default `.qualification/wave5-<ms>/`). Read `wave5-manifest.json` and `evidence/` (suite logs, scripted evals, observability samples).

Pass `--hosted-evidence` per [staging artifact](development.md#wave-5-on-staging) (`qualify:wave5:staging`, `qualify:wave5:mcp:staging`) and `--pilot-evidence` per [scripted pilot](../../scripts/ci/run-rubric-pilot.mjs) file. Missing rows stay pending. Real providers remain separate (#3). Never edit manifests.

A manifest proves a claim only from evidence run on its candidate:

- A cited test is named by file and full name and counts only with status `passed` in its suite's Vitest JSON report. A skipped, renamed or deleted test fails its row, naming the row and the test.
- A long-run invariant is decided from the property itself, never from a list of event types. "No conjured resources" uses the kernel's `resource.quantity-conservation@1` verdict and the per-kind conservation equation. "No dead actor acts" uses every event the dead actor performed after its journaled death.

Commands: [development.md](development.md).

## Pruning

Prune unit tests outside `unitTestAreas` when integration tests cover their claims.

[Memory retrieval evaluation](../../tests/evals/retrieval/corpus/README.md) runs nightly: `pnpm eval:memory --suite retrieval`.

See [fixture soak qualification](../../packages/testkit/docs/soak.md) and [`pnpm eval:product`](../../tests/evals/product/README.md).
