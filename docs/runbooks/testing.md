# Testing

Rules for which tests to keep, each with its reason.

## Unit tests are scaffolding

- Write unit tests freely while building a change. They give fast feedback while the code moves.
- Delete them before handoff, keeping only the lasting tests below. A shipped unit test pins implementation details, slows CI and needs upkeep, while integration tests already protect the behaviour.
- Exception: high-churn code, and pure, tricky algorithms the integration path reaches poorly (canonical hashing, codecs, random streams). These keep focused unit tests. Their directories are `unitTestAreas` in `scripts/test-budget.json`; adding one is a reviewed change.

## Lasting tests

- **One test per claim, at the cheapest level that proves it.** Prove a simulation rule in-process, and authorization and storage against PostgreSQL. Use the full stack (native owner, PostgreSQL, HTTP surface) only for claims about the stack, such as recovery or exactly-once delivery. Assert exact values, not presence. Add no second test for a covered claim, and loop over variants only when the variant is the claim.
- **Goldens and parity.** Scenario goldens and replay/parity runs prove determinism across every scenario at once.
- **The database attack suite** (`tests/database/`) proves authorization and isolation.
- Reuse existing fixtures and harnesses. Build no new helper frameworks.

Integration test files carry their kind in the name: `*.postgres.test.ts`, `*.long-run.test.ts` or `*.journey.*.test.ts`. Any other `*.test.ts` or `*.test.mjs` is a unit test.

The engine runs no browser: no test, check or job launches one. A client with a user interface tests its own journeys downstream. The engine proves what they reach through protocol and application tests, the plain-text client and the protocol conformance suite. `scripts/check-browser-tests.mjs`, run by `pnpm check`, refuses a Playwright or `@vitest/browser` import and a `chromium`/`firefox`/`webkit` launch or connect in any engine file, naming its file and line.

### Timeouts

Vitest timeouts have a 30 s floor. Vitest's 5 s test and 1 s `expect.poll` defaults time out tests on CI's 2-core runners that pass locally.

- Every Vitest config (root `vitest.config.ts`, `vitest.workspace.ts` and its inline projects, each package's and app's configs, `tests/ci/`) sets `testTimeout`, `hookTimeout` and `expect.poll.timeout` to at least 30,000 ms.
- No `it`, `test`, `describe`, hook, `expect.poll` or `vi.setConfig` call passes a shorter timeout.
- A test that polls sets its own timeout above its poll windows. At the defaults the test times out first and loses the poll's assertion message.

`scripts/check-test-timeouts.mjs`, run by `pnpm check`, enforces this and requires the root `vitest.config.ts` (`pnpm test:replay` runs a bare `vitest run`). It reads literals, arithmetic on literals and same-file constants, and follows aliased Vitest imports. It cannot see a computed timeout, and does not cover `vi.waitFor` or `vi.waitUntil`, which share the 1 s default.

## No test file runs longer than 60 s

No test file runs longer than 60 s (owner decision). The goal is less total test time, so a slow file is cut, never split, sharded or given a longer deadline.

- Every test config loads `scripts/test-file-limit.mjs` as a setup file. That includes the root, workspace, package and app configs, `apps/runtime/vitest.runtime.config.ts`, and the nightly long-run and load-curve configs.
- It times each file from its first `beforeAll` to its last `afterAll` (the run time Vitest reports, import excluded). It fails a file over `limitSeconds` in `scripts/test-file-limit.json`.
- `*.long-run.test.*` files are exempt as a class. Their own budgets and config timeouts bound them.
- The `scripts/*.vitest.config.ts` session and evaluation configs are outside the limit; no CI test run uses them. `pnpm run goldens:regenerate` runs `packages/simulator/test/conformance/conformance.test.ts` through `scripts/goldens-regenerate.vitest.config.ts` over every scenario (about 130 s). Every CI run of that file uses `packages/simulator/vitest.config.ts` and is held to 60 s.

No file is exempt by name. `scripts/check-test-file-limit.mjs`, run by `pnpm check`, refuses a raised limit and any test config that does not load the setup file.

## A slow test must earn its time

Every operation needs a reason to exist now (owner decision, 2026-12-01). Before adding or keeping a test, check or job that takes more than about 15 s, answer five questions. The default answer is to delete it.

1. **What decision or regression does it protect?** A decision already made needs no recurring test. Delete a spike, comparison or equality proof in the pull request that records its result.
2. **Does it test the product or our own tooling?** A developer command or CI script gets one small check that it runs, not a journey.
3. **Is the claim already proven by something cheaper?** The same claim on a second runtime, renderer or longer horizon runs nightly at most.
4. **Does the time come from the claim or from the method?** Waiting on a wall clock, simulating up to a boundary and starting a stack are method. Start at the boundary, control the clock, borrow a shared stack.
5. **What has it caught?** A slow operation with no recorded catch and weak answers above goes.

Moving a slow test to the nightly run does not answer these questions.

## Running one test file

Name the package and give the path relative to it: `pnpm --filter @clockgrove/runtime test test/material-scene.journey.contract.test.ts`. At the root, `pnpm test <file>` fails with "Could not find task", because Turborepo reads the path as a task name.

Run a runtime Postgres file through the root runtime config: `pnpm run test:runtime apps/runtime/test/<name>.postgres.test.ts`. That config starts one PostgreSQL server per run and gives each test a fresh copy of the baseline. Files run in parallel on half the machine's CPUs, after its `alone` project runs the files near 60 s one at a time. A file that stops the server or asserts on server-wide state calls `needsOwnDatabaseServer("<why>")` ([database runbook](database.md#one-shared-server-per-test-run)).

## The native runtime

The runtime config's global setup bundles the native world owner's Worker once per run (`@clockgrove/testkit/runtime`). Every file and its nested child run use that bundle. A config without that setup, such as the nightly long runs, bundles the Worker per file.

Each test process keeps one Miniflare runtime across its files (`withRuntimeWorld` in `@clockgrove/testkit/runtime`). Each test gets its own world on it: a copy of the database its parent provisioned, its own storage directory for Durable Objects and Workflows, and a clock that starts at zero; a test's later `withNativeWorldOwner` calls continue its world. The parent test runs the file's child tests in its own process, with the environment restored after each. The native files run in the runtime config's `native` project with `isolate: false`, except files that declare `needsOwnDatabaseServer`, which stay in the isolated `parallel` project.

`native-harness.ts` names the exceptions, each with its reason. `OWN_RUNTIME` lists the files whose tests restart the runtime (`replace`): each of their worlds gets a runtime of its own, and `replace` on the shared runtime fails until the file is listed. `ONE_JOURNEY` lists files whose tests are steps of one journey and share one world. `CHILD_RUN` lists files that still need a second Vitest run, as do configs without the shared bundle, such as the nightly long runs.

The harness drives Miniflare from Node, not Cloudflare's Vitest integration (`@cloudflare/vitest-plugin`). A run of that integration on issue 723 (version 1.10.3, Vitest 5.1.2) hosted the bundled `WorldDO` and started a `WorldReadinessWorkflow` instance. It also refused `child_process.spawnSync` with `ERR_METHOD_NOT_IMPLEMENTED`. The integration runs each test file inside workerd, and the native files and the shared database fixture run Node-side: they start `psql` and copy templates on the run's PostgreSQL server.

## Reused results

`pnpm check` and `pnpm test` run package tasks through Turborepo, which replays a task's earlier result when the hash of everything it reads is unchanged. A wrong reuse would hide a failure, so `turbo.json` declares reads broadly: when in doubt, a path is a global input (owner decision, 2026-12-01).

- A package's `check` and `test` hash its own files and, through the `transit` task, those of every workspace package it depends on. `test` depends on `check`.
- A package whose files read another package outside its dependencies adds that package's `transit` to its `check`'s `dependsOn`. This covers packages named by a root script its files run or import (followed through every such script), and packages read by the non-test code of its dependencies.
- The edge goes on the reader's `check`, not its `transit`, to avoid cycles. For example `domain`, `kernel` and `world-pack-sdk` declare `application` on their `check`.
- Every path outside `packages/*` and `apps/*` is in `globalDependencies`, so a change there re-runs every task. Only documentation (`docs/**`, root `*.md`) that no code names stays out, so a docs-only change reuses every result.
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

The only way over the line budget is a recorded exception, never a larger `testLineAllowance`. Each `testLineExceptions` entry in `scripts/test-budget.json` names:

- `file`: one test file the change creates;
- `lines`: the most added lines it excuses, set to the change's overrun;
- `decision`: the owner's decision with date and issue;
- `reason`.

Adding one is a reviewed change. The check prints every excused file. An entry lapses once its change merges, because later bases no longer see the file created.

Test code is anything under a `test/` or `tests/` directory or in a `*.test.*` file. `db/` is production code.

## Wave qualification

A wave's qualification command runs its suites once on a frozen candidate and writes a read-only manifest; the manifest is the record.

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

Shipped unit tests outside `unitTestAreas` are removed over time. A recurring maintenance task ranks the remaining unit-test files by recent churn of their subject code and by CI time. It deletes those that guard stable code an integration test already covers.
