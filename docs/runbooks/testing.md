# Testing

Rules for what tests to keep, for contributors human or agent. Each rule has its reason.

## Unit tests are scaffolding

- Write unit tests freely while building a change, test-first if it helps. They give fast feedback while the code is still moving.
- Before handoff, delete them. Keep only the lasting tests below. Once a feature ships, a unit test's value decays quickly: it pins implementation details, slows CI and must be maintained, while the integration tests already protect the behaviour.
- Exception: code that keeps changing (high churn), or a pure, tricky algorithm the integration path cannot reach well (canonical hashing, codecs, random streams). These keep focused unit tests. Their directories are listed in `scripts/test-budget.json` `unitTestAreas`; adding one is a reviewed change.

## Lasting tests

- **One test per claim, at the cheapest level that can prove it.** A simulation rule is proven in-process. Authorization and storage are proven against PostgreSQL. The full stack (the native owner, PostgreSQL, the HTTP surface) is for claims about the stack itself, such as recovery or exactly-once delivery. The test asserts exact values, not presence. Don't add a second test for a claim already covered, and don't loop over variants unless the variant is the claim.
- **Goldens and parity.** Scenario goldens and replay/parity runs prove determinism across every scenario at once.
- **The database attack suite** (`tests/database/`) proves authorization and isolation.
- Reuse existing fixtures and harnesses. Don't build new helper frameworks.

Integration test files carry their kind in the name: `*.postgres.test.ts`, `*.long-run.test.ts` or `*.journey.*.test.ts`. Any other `*.test.ts` or `*.test.mjs` is a unit test.

A test that imports Playwright or launches a browser lives in the `include` of `tests/ci/vitest.browser.config.ts`, not merely under `tests/ci/`: only that config runs where CI installs Chromium (Qualification, nightly and on dispatch), so anywhere else it passes on a host with browsers and fails in CI. `scripts/check-browser-tests.mjs`, run by `pnpm check`, refuses a Playwright or `@vitest/browser` import or a `chromium`/`firefox`/`webkit` launch or connect in any other source file, test or support module, except the browser toolchain probe, the Pendulum benchmark graders (`.factory/bench/graders/`, run on a host, never in CI) and the `include` of `scripts/capture-world.vitest.config.ts` (the capture tool, run by hand through `scripts/capture-world.mjs` and `qualify:wave4`, never by a CI test run), naming its file and line.

Vitest timeouts have a 30 s floor, since its 5 s test and 1 s `expect.poll` defaults time out tests on CI's 2-core runners that pass locally: every Vitest config (the root `vitest.config.ts`, `vitest.workspace.ts` and its inline projects, each package's and app's configs, `tests/ci/`) sets `testTimeout`, `hookTimeout` and `expect.poll.timeout` to at least 30,000 ms, and a test, suite, hook or `expect.poll` call passes no shorter timeout. `scripts/check-test-timeouts.mjs`, run by `pnpm check`, refuses a config that omits any of the three or sets it lower, a missing root `vitest.config.ts` (`pnpm test:replay` runs a bare `vitest run`), and a timeout below 30,000 ms passed to `it`, `test`, `describe`, a hook, `expect.poll` or `vi.setConfig`, naming its file and line. It reads a timeout given as a literal, arithmetic on literals or a constant from the same file (a shorthand `{ timeout }` included) and follows aliased Vitest imports; one computed any other way it can't see, and it doesn't cover `vi.waitFor` or `vi.waitUntil`, which share the 1 s default and which nothing uses yet. A test that polls sets its own timeout above its poll windows, or at the 30 s defaults the test times out first and loses the poll's assertion message. The benchmark graders' `node:test` self-tests are outside it.

## No test file runs longer than 60 s

No test file runs longer than 60 s (owner decision, 2026-12-01, issue 578): the goal is less total test time, so a slow file is cut, never split across more files or shards and never given a longer deadline. Every test config (the root `vitest.config.ts`, the inline projects of `vitest.workspace.ts`, each package's and app's `vitest.config.ts`, `apps/runtime/vitest.runtime.config.ts`, `tests/ci/vitest.browser.config.ts`, and the long-run configs (`*.long-run.config.ts`, `apps/runtime/vitest.load-curves.config.ts`) that nightly Qualification runs) loads `scripts/test-file-limit.mjs` as a setup file. It times each file from its first `beforeAll` to its last `afterAll`, the run time Vitest reports beside the file (its import is not counted), and fails a file over `limitSeconds` in `scripts/test-file-limit.json` with its path and duration, so the run fails. Only the scripts' session and evaluation configs (`scripts/*.vitest.config.ts`) are outside it: they host a dev world or score a model evaluation, run by a person or by a journey whose own file the limit bounds, and hold no test file of a CI run. `scripts/goldens-regenerate.vitest.config.ts` is the one that names a CI test file: `pnpm run goldens:regenerate` (`scripts/regenerate-goldens.mjs`) runs `packages/simulator/test/conformance/conformance.test.ts` through it over every committed scenario, about 130 s, to rewrite the scenario references. That is a command a person runs, not a test run; every CI run of that file goes through `packages/simulator/vitest.config.ts` and is held to 60 s, and the nightly every-scenario replay is `conformance.long-run.test.ts`. Capture runs are exempt (owner decision, 2026-12-02): `scripts/capture-world.mjs` and the manually dispatched `qualify:wave4` are tools a person runs by hand to produce and approve pictures, not CI tests. They run `tests/visual/golden-states.journey.browser.test.mjs` through `scripts/capture-world.vitest.config.ts`, which no CI test run uses (issue 619), so the limit does not bound it, while every test file in a CI run, Quality and the nightly Qualification, is held to 60 s. Long simulation runs are named nightly benchmarks, exempt as a class (owner decision, 2026-12-01, issue 580): the limit does not apply to a `*.long-run.test.*` file, which its own budget and its config's timeouts bound, and the exception list may not name one.

The files over the limit when it was set are the `exceptions` of `scripts/test-file-limit.json`. The list can only shrink: `scripts/check-test-file-limit.mjs`, run by `pnpm check`, refuses an entry the base's list lacks, a file that does not exist, a listed entry twice, a browser journey and a raised limit, and every test config that does not load the setup file. Cutting a listed file under the limit removes its entry.

## A slow test must earn its time

Every operation needs a reason to exist now; being useful once is not a reason to exist a month later (owner decision, 2026-12-01). Before adding or keeping a test, check or job that takes more than about 15 s, answer five questions. The default answer is to delete it.

1. **What decision or regression does it protect?** A decision already made needs no recurring test. A spike, a comparison or a proof that two things are equal is deleted in the pull request that records its result.
2. **Does it test the product or our own tooling?** A developer command or a CI script gets one small check that it runs, not a journey.
3. **Is the claim already proven by something cheaper?** The same claim on a second runtime, a second renderer or a longer horizon runs nightly at most.
4. **Does the time come from the claim or from the method?** Waiting on a wall clock, simulating up to a boundary and starting a stack are method. Start from a state at the boundary, control the clock, borrow a shared stack.
5. **What has it caught?** A slow operation with no catch on record and weak answers above goes.

Moving a slow test to the nightly run is not an answer to these questions.

## Running one test file

To run one file, name its package and give the path relative to that package: `pnpm --filter @clockgrove/runtime test test/material-scene.journey.contract.test.ts`. At the repository root, `pnpm test <file>` hands the path to Turborepo as a task name and fails with "Could not find task", so no test runs. Runtime Postgres files run through the root runtime config with a database: `pnpm run test:runtime apps/runtime/test/<name>.postgres.test.ts`.

## Reused results

`pnpm check` and `pnpm test` run their package tasks through Turborepo, which replays a task's earlier result when the hash of everything it reads is unchanged. A wrong reuse would hide a failure, so `turbo.json` declares the reads broadly (owner decision, 2026-12-01: when in doubt, a path is a global input):

- A package's `check` and `test` hash its own files, and through the `transit` task the files of every workspace package it depends on. A package whose files read another package outside its dependencies adds that package's `transit` to its `check`'s `dependsOn` (`test` depends on `check`). A task also reads what its files reach: the packages that a script outside the package tree, which one of its files runs or imports, names (followed through every such script), and the packages that the code, not the tests, of each package it depends on reads. The declaration goes on the reader's `check`, not its `transit`: `testkit` reads `application`, which depends on `testkit` through `domain`, so a `transit` edge would be a cycle; `domain`, `kernel` and `world-pack-sdk` declare `application` themselves.
- Every path outside `packages/*` and `apps/*` is in `globalDependencies`, so a change there re-runs every task. Only documentation (`docs/**` and root `*.md`) that no code names may stay out, so a docs-only change reuses every result.
- `@clockgrove/testkit#test` (its secret scan reads the whole checkout), `test:db`, `test:runtime`, `test:long-run`, `test:replay` and the browser config are never cached. A failed task is never cached.
- In CI, once the Quality workflow change handed over in issue 626 is applied, a pull request restores the cache that main's last Quality run saved and only reads it (`TURBO_CACHE=local:r`); only a main push saves it, after running every task. Until then CI carries no cache, so every run executes every task.

`scripts/check-task-inputs.mjs`, run by `pnpm check`, holds the rule. It refuses a file outside the package tree that is not a global input (documentation excepted), a document a string literal in any code file names that is not one, and a package read outside a task's dependencies and inputs, including one made through a root script or a dependency's code; two controls drop a declaration (simulator's reads through `scripts/decision-shadow-runner.mjs`, domain's through testkit's code) and require the check to refuse it. Its negative control appends a line to `docs/protocols/realtime-projection.md`, which `packages/contracts/test/scene-wire.test.ts` reads, and to `packages/contracts/src/index.ts`, and requires Turbo's dry-run hashes of `@clockgrove/contracts#test` and `@clockgrove/kernel#test` to change; a change to `apps/web` or to an unread document must leave them unchanged. Each file is restored afterwards. `node scripts/check-task-inputs.mjs --list` prints the problems alone.

## Budget, checked by `pnpm check`

`scripts/check-test-budget.mjs` compares the change with its base (`CONTRACT_BASE_COMMIT` in CI: a pull request's merge-commit first parent, a push's previous `main`; else the merge base with `origin/main`). It counts code lines in `.ts`, `.tsx`, `.mjs`, `.js` and `.sql` files, including uncommitted and untracked ones:

- Net test lines (added minus deleted) must not exceed added production lines, beyond a small allowance (`testLineAllowance`) for test-only fixes. Aim for about half. A change that shrinks the tests, such as rewriting them smaller, always passes this rule.
- A new unit-test file is refused outside `unitTestAreas`.

The only way over the line budget is a recorded exception, never a larger `testLineAllowance`. Each `testLineExceptions` entry in `scripts/test-budget.json` names one test `file` that the change creates, the most added lines of that file it excuses (`lines`, set to the change's overrun), the owner's `decision` with its date and issue, and the `reason`. Adding one is a reviewed change. The check prints every excused file, and an entry lapses once its change has merged, because the file is no longer created against later bases.

Test code is anything under a `test/` or `tests/` directory or in a `*.test.*` file. Migrations and `db/` are production code.

## Wave qualification

A wave's qualification command runs its suites once on a frozen candidate and writes a read-only manifest to a directory it owns; the manifest, not a plan checklist, is the record. For Wave 5, commit or stash every change first, so the manifest records a clean candidate, then run `pnpm run qualify:wave5 [--out <dir>]` on a host with the PostgreSQL toolchain and the pinned Playwright Chromium of [development.md](development.md#tools). It takes as long as the nine §17 suites and `test:db` together. The manifest is `<dir>/wave5-manifest.json`, by default under `.qualification/wave5-<ms>/`, with the suite logs, the scripted eval reports and the §18 samples in `<dir>/evidence/`. A second run needs a new directory: the command refuses one that exists and is not empty, an aborted run's included. Hosted, real-provider and human-owned items stay `pending` with their owner; never edit a manifest to mark them otherwise.

A manifest proves a claim only from evidence that ran on its candidate, and records the form of that evidence. A test it cites is cited by file and full name and counts only with status `passed` in its suite's Vitest JSON report: a skipped, renamed or deleted test fails its row, naming the row and the test, never warns (Wave 4). A long-run invariant is decided from the property itself, never from a list of event types: Wave 1's "no conjured resources" from the kernel's `resource.quantity-conservation@1` verdict and the per-kind conservation equation, and "no dead actor acts" from every event the dead actor performed after its journaled death; each check names the summarised evidence it reads. See [development.md](development.md) for each command.

## Pruning

Shipped unit tests outside `unitTestAreas` are removed over time. A recurring maintenance task ranks the remaining unit-test files by how often their subject code changed recently and by CI time, and deletes the ones guarding stable code whose behaviour an integration test already covers.
