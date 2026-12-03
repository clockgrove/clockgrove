# Development reference

Stable repository facts for contributors, human or agent. Each rule has its reason.

## Tools

- Node 24.21.0 and pnpm 12.9.1 on `PATH`. They are pinned in `mise.toml` and `package.json`.
- PostgreSQL 18.6 with pgvector 0.8.7 on `PATH`, for `test:db`, `test:runtime` and `db:verify`. See [database.md](database.md) for the exact supported set; no other version is compatible.
- Python 3, for `verify:docs`.
- OpenTofu 1.13.1 on `PATH`, required by `scripts/infra-validate.mjs` for the configuration in `infra/`. Wrangler 4.158.0 is pinned in the root development dependencies.
- The browser suites (`test:e2e`, `test:e2e:chat`, `test:visual` and the other journeys) measure text layout, and the web client's font stack falls back to system fonts. Install the Liberation fonts (`fonts-liberation`, as on CI's Ubuntu image) so Arial and Helvetica resolve to metric-compatible faces; with only DejaVu Sans, wider glyphs wrap long names and the feed's no-word-break check fails.
- On Ubuntu 26.04, `scripts/ci/toolchain.sh` installs or verifies the pinned PostgreSQL, pgvector, OpenTofu, OpenTofu provider mirror and Playwright Chromium. It installs only a component that is missing or not the exact pinned version, and `--check` only verifies. Quality's toolchain action uses it, so CI and developer machines share one set of pins. The action caches the staged pgvector build per pinned pgvector and PostgreSQL version and runner image (`PGVECTOR_STAGE`); the script reuses it only when its library digest matches its stamp.
- From a clean checkout, this verifies the Node, Corepack, Python, Git, Git LFS and pnpm prerequisites and then installs. mise is convenient for the Node and pnpm pins but not required. `node scripts/bootstrap.mjs` checks the same pins and also PostgreSQL, OpenTofu and the hydrated Git LFS inputs (see [W0-010 local bootstrap and qualification](#w0-010-local-bootstrap-and-qualification)).

  ```bash
  command -v node >/dev/null || { echo 'Node.js 24.21.0 LTS is required; install it from https://nodejs.org/ or with mise.' >&2; exit 1; }
  node -e "if (process.versions.node !== '24.21.0') { console.error('Node.js 24.21.0 LTS is required; found ' + process.version); process.exit(1) }"
  command -v corepack >/dev/null || { echo 'Corepack is required; install it using the official Node.js Corepack instructions.' >&2; exit 1; }
  command -v python3 >/dev/null || { echo 'Python 3 is required for documentation validation; install your distribution Python 3 package.' >&2; exit 1; }
  command -v git >/dev/null || { echo 'Git is required; install your distribution Git package.' >&2; exit 1; }
  command -v git-lfs >/dev/null || { echo 'Git LFS is required; install it from https://git-lfs.com/ or your distribution package.' >&2; exit 1; }
  corepack enable
  pnpm --version | grep -qx '12.9.1' || { echo 'pnpm 12.9.1 is required; let Corepack activate the packageManager version declared in package.json.' >&2; exit 1; }
  pnpm install --frozen-lockfile --ignore-scripts
  ```

- Run `pnpm install --frozen-lockfile --ignore-scripts` before any check. The lockfile is the dependency contract. Dependency lifecycle scripts must remain disabled for adapter work; if an install script that is not approved under `allowBuilds` runs, stop and report to the maintainer (approved builds are listed in [Dependency install scripts](#dependency-install-scripts)). Work in the checkout you were given: don't create extra git worktrees, because pnpm installs in each one.

## Acceptance commands

- The root `package.json` scripts `check`, `test`, `test:db`, `test:runtime` and `verify:docs` are the canonical acceptance commands. Do not edit their bodies. Every contributor and CI must mean the same thing by "passes".
- Add a check by extending what those scripts already run:
  - `scripts/check-boundaries.mjs`, run by `pnpm check`, for repository-wide boundary rules, including the test budget of [testing.md](testing.md) and the retention registry `db/retention.json` of [design-checklist.md](design-checklist.md) (every table with a BEFORE DELETE or TRUNCATE trigger needs an entry);
  - the determinism boundary of `packages/domain`, `kernel`, `world-pack-sdk` and `simulator` (their `src`), in `scripts/check-determinism.mjs`: one TypeScript program resolves every value reference with the type checker, so an alias, an argument or `String(Date())` resolves to the declaration it reaches, and so does a member read by a literal key (`Math["random"]`, `const { random } = Math`, `Reflect.get(Math, "random")`). It refuses any reference to a default-library or `@types/node` declaration of the wall clock (`Date`, `performance`, `Temporal`, `File.lastModified`, `Event.timeStamp`), entropy (`crypto`, `Math.random`), the environment (`process`, `Deno`, `Bun`, `navigator`, `Intl`, the `toLocale…` and `localeCompare` members), timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`, animation and idle callbacks and their clears, `AbortSignal.timeout`, `Atomics.waitAsync`, `scheduler`, `MessageChannel`, `MessagePort`), I/O (`fetch`, sockets, `BroadcastChannel`, workers, Web Storage, IndexedDB, Cache Storage, `console`, `require`, `module`, `__dirname`, `__filename`), ambient globals (`globalThis` itself, and a forbidden global read off it, so `globalThis.fetch` resolves to `fetch` as well, `window`, `self`, `global`), code evaluation (`eval`, `Function`, a `.constructor` member of a platform object) and garbage-collection observation (`WeakRef`, `FinalizationRegistry`); a module-local ambient declaration (`declare const performance: …`) of one of those global names, which hides the platform global but reaches it at run time; a forbidden member (`random`, `getRandomValues`, `randomUUID`, `timeout`, `waitAsync`, `lastModified`, `timeStamp`, `constructor`, the locale members) read through a value typed `any` or through a cast whose operand has the platform member (`(Math as any).random()`, `(5 as any).toLocaleString()`, `Object.getPrototypeOf(f).constructor`); a forbidden member's owner (`Math`, `Atomics`, `AbortSignal`, `File`, `Event`) used as a value anywhere but as the receiver of a `.member`, a literal-key read or a literal-key destructuring, since a structural type or a parameter would hide the platform member from later reads (`const M: { random(): number } = Math`, `draw(Math)`, `Math as { random(): number }`, `Object.values(Math)`); an import of a Node built-in module; a dynamic `import()`; and `import.meta`. A type-only use (`x: Date`) runs nothing and passes, and so does a local variable, parameter or import that shadows a refused name (a parameter named `fetch`, an imported `now`), since it resolves to its own declaration. It reports every reference in every file as `file:line:column: <global> (<rule>)`, the global being the declaration it resolves to (`Date`, `Math.random`, `Crypto.getRandomValues`, `node:fs`, `import()`). It has no allowance list and no suppression comment: an allowed use would be a reviewed entry in that script naming its file and reason. It first proves every line of `packages/kernel/test/negative-boundaries/ambient-globals.txt` is refused, a line marked `// refuses <global>, …` resolves to exactly those globals, its `// allowed` lines are not refused, and nothing in `shadowed-globals.txt` beside it is;
  - the `check` and `test` scripts in each package's own `package.json`, which Turbo discovers;
  - `vitest.workspace.ts` and `turbo.json`, for test discovery and task inputs. A new path outside `packages/*` and `apps/*`, or a package that reads another package outside its dependencies, needs its `turbo.json` entry; `pnpm check` names it (see [Reused results](testing.md#reused-results)).
  W0-010 additionally declares `qualify:wave0` for the named local evidence capability; it consumes canonical receipts rather than redefining these gates.
- `pnpm test:long-run` runs the long-horizon simulations: the one-year lifecycle run, the full Node/workerd evidence differential and full committed-scenario sets in several runtimes. They live in `*.long-run.test.ts` files that each package's `vitest.long-run.config.ts` includes and its `vitest.config.ts` excludes. `pnpm test` keeps a short variant of each (the 30-day run, a small fixture-pack Node/workerd parity check), so a PR stays fast while the long runs still execute in qualification.
- `pnpm run goldens:regenerate` rewrites the scenario references (`worlds/**/goldens/*.json`, files of hashes) in place from the current code: it runs the conformance suite over every scenario, moves each `*.actual.json` reference a mismatch wrote over the committed one and runs the suite again, exiting 0 only when that run passes. A scenario whose outcome did not change keeps its file unchanged. Any other failure exits non-zero and changes no reference. The full outputs stay under the git-ignored `.scenario-outputs/worlds/<dir>/` for diffing; see [pack conformance](../../packages/simulator/docs/conformance.md#reviewing-a-changed-reference).
- `pnpm run qualify:wave1:long-runs [<evidence-dir>] [--concurrency <n>]` runs the Wave 1 30-day and one-year scenarios of fixture-hall@1 and test-world@1 (`worlds/<pack>/long-runs/`, summarised recording) on Node and on workerd, each in its own process. It checks the plan §9.3 invariants and the declared small-step versus aggregate equivalence, requires byte-identical Node and workerd bundles, and writes `wave1-long-runs.json` with each run's wall time and peak memory per runtime (workerd's read from the host), outside the compared bundles, plus the bundles. Each runtime's counters are recorded beside its declared budget (`WAVE1_LONG_RUN_BUDGETS`, keyed by pack id, run and runtime; 2x the run's maximum in Qualification run 39604752325, except test-world's one-year workerd peak memory, 6534 MiB, 2x the highest peak across seven Qualification runs, and fixture-hall's 30-day wall times and one-year workerd wall time, 2x the run's maximum in Qualification run 46743468212 once the scenario runner settled cognition after each step (issue #580)); a counter above its budget, or one that was not measured, fails the run. Without a directory it creates one under the system temp directory and prints it. The one-year test-world runs take about 4 to 8 minutes each on the `QUALITY_RUNNER` class (budget 851.2 s on Node, 849.6 s on workerd); qualification runs them in its `wave1-long-runs` job. `tests/ci/qualify-wave1-long-runs.test.mjs` runs the same qualifier on short horizons per PR. "No negative or conjured resources" is decided by conservation, never by a list of event types: every final quantity is a non-negative safe integer, the kernel's own `resource.quantity-conservation@1` verdict over the whole run (`summary.conservation`, from the seed state, the final state and every call's events) names no violation, and for each resource kind the run's initial total plus the signed quantities its journaled events added or removed, consumption negative (`summary.resources`, the simulator's own ledger), equals the final state's total. "No dead actor acts" reads the actor's death from the journal (its `lifecycle.died` time) and fails on any event of any type the dead actor performed after it (`summary.causes`: the world vocabulary's declared actor, the attribution's effective actor and the payload's `actorId`, so movement events and pack-declared verbs count; a body moved between containers or taken from counts for the one that moved or took it, never the body). Each check records the summarised evidence it reads, and the Wave 1 evidence manifest keeps it beside each check's status. A check that a summarised recording cannot observe (private perception) is reported `not-observable`, never passed.
- `pnpm run qualify:wave1 [--qualification <dir>] [--long-runs <dir>] [--out <dir>]` writes and validates `wave1-evidence-manifest.json`, the Wave 1 evidence manifest of plan §13. It records the commit and tree, lockfile digest, toolchain pins, the qualification receipts (canonical commands, `test-long-run`, `qualify-wave0`, each authenticated by log digest and candidate), every golden's file digest and bundle hash, the long-run results with their time and memory counters, the RW-0101 to RW-0110 merge record (`scripts/ci/qualify-wave1-packets.json`, checked against the candidate's history), one disposition per literal §13 item and the exit decision. It re-authenticates the long-run bundles, reads each run's horizon from its bundle and re-runs the checks. Items that need independent review stay `pending`, and missing evidence stays missing, so the decision is `not-qualified` until every item passes. Validation recomputes every disposition from the manifest's own facts and refuses any that claim more. Qualification's `wave1-manifest` job runs it on both jobs' retained evidence.
- `pnpm run qualify:wave2 [--qualification <dir>] [--wave2 <dir>] [--out <dir>]` writes and validates `wave2-evidence-manifest.json`, the Wave 2 evidence manifest of plan §19. It records the commit and tree, lockfile digest, the digest of every `db/schema` file, the schema hash (`pg_dump --schema-only` of a fresh database created from the baseline, comment lines removed), the qualification receipts, test:db's per-case results for the crash-window and RLS suites (`test-db.vitest.json`), every golden's digest and per-run final hash, and the journal long-run results (`journal-long-runs.json`, from `test:long-run`): each scenario run's checks, which must end on its golden's final hash, and each long run's replay throughput and per-call journal latency on the recorded host. Each literal §19 item is `passed` from receipts, `review` with the named review it needs, or `deferred` with the issue that owns it (issue 2, issue 654, issue 677). The two RW-0209 items, "prior fixture matrices" and "every supported historic fixture", are `deferred` on issue 584, which retired the fixtures of earlier releases with the migration history. The exit decision is `qualified`, `pending-review` or `not-qualified`. Validation recomputes every disposition and refuses any that claim more. `test:db` and `test:long-run` write both files to the `--wave2` directory only when `CLOCKGROVE_WAVE2_EVIDENCE` names it, which only Qualification does, outside `CI_EVIDENCE_DIR`, so the Wave 0 evidence manifest is unchanged. Qualification's `wave2-manifest` job runs it on the qualification job's evidence.
- CI is split in two. Quality (`.github/workflows/quality.yml`, required check `quality`) runs the fast canonical commands and the build on every PR and main push. Recovery and reproducible-build qualification (`qualify:wave0`) needs the browser receipt, so it runs only in Qualification. Owner decision (2026-12-01): no per-PR job runs 10 minutes or more, so Quality runs neither `test:runtime` nor the browser journeys. Parallel jobs (`checks`, `tests`, `database`) each record a share of the commands with `node scripts/bootstrap.mjs <dir> --only <names>`, and the `build` job builds the immutable candidate once. A pull request runs what its change can affect: the licence, SBOM and advisory checks of `verify:supply-chain` run only when it touches a dependency manifest (otherwise `CLOCKGROVE_SUPPLY_CHAIN_SCOPE=tree` keeps the dependency-policy, secrets and provenance checks), and `infra:validate`, `infra:plan` and `test:cloud` run only when it touches `infra/`, `tests/infra/`, `tests/cloud/`, anything under `scripts/`, `.github/` or a dependency manifest. Its required `quality` job passes when every share passed. A main push runs every command, and its `quality` job also merges the receipts into one evidence manifest and fails unless the manifest's `extensions.missingCommands` holds nothing but `test:runtime`. Qualification (`.github/workflows/qualification.yml`, daily schedule and manual dispatch, never a required check, with nothing released or deployed after it) runs the full gate: every canonical command including `test:runtime`, the browser journeys, the disposal/re-bootstrap journey, `test:long-run` and `qualify:wave0`, and retains its evidence for 90 days. Both run on the `QUALITY_RUNNER` repository variable, defaulting to `ubuntu-26.04`. `node scripts/ci/evidence.mjs run` stops a command after 30 minutes; the `browser` journey, whose files run one at a time, gets 40 (`commandLimitsMs`).
- Qualification's daily scheduled run (03:17 UTC) qualifies main's head unless that workflow already succeeded on the same commit: its `stale` job, on the standard `ubuntu-26.04` runner, asks GitHub for a successful Qualification run of that commit. A failed run does not count, so the next day's run qualifies the same commit again. A failed scheduled run opens one `qualification-red` P0 issue, or comments on the open one. The Wave 1, 2 and 3 evidence manifests (`qualify:wave1`, `qualify:wave2`, `qualify:wave3`) are not built by the nightly run (owner decision, 2026-12-01): they are evidence for closed waves and are built when a release is cut, from a dispatched run's retained receipts.
- `pnpm run qualify:wave3:load-curves [<evidence-dir>]` runs the Wave 3 §19 load fixture (`apps/runtime/test/load-curves.long-run.test.ts`) alone and writes `wave3-load-curves.json`: the hot-space and catch-up-storm curves through the native workerd/PostgreSQL owner path, resource counters, each runtime budget with its status (`tripped`, `not-reached` or `not-observable`) and the load at which it trips, host facts, the candidate, wall time and peak memory. It fails over its 10-minute wall-time bound. Neither Quality nor `test:long-run` runs it. Qualification's `wave3-load-curves` job runs it alone on its runner, through `scripts/ci/evidence.mjs run` so its receipt carries the candidate and log digest, and retains the receipt and the result as `wave3-load-curve-evidence` for the Wave 3 evidence manifest. See [runtime.md](runtime.md#runtime-budgets-and-load-curves).
- `pnpm run qualify:wave3 [--qualification <dir>] [--load-curves <dir>] [--out <dir>]` writes and validates `wave3-evidence-manifest.json`, the Wave 3 evidence manifest of plan §23. It records the commit and tree, lockfile digest, the digest of every `db/schema` file and the schema hash (measured as `qualify:wave2` does); the Wrangler, Miniflare and workerd versions, each `infra/wrangler/*.json` environment's compatibility date and flags, and the binding manifest's digest over those files; the qualification receipts (the Wave 1 set and the `qualify-wave3-load-curves` receipt, each authenticated by log digest, command and candidate); the §18.1 commands; every §17 case of `scripts/ci/wave3-fault-matrix.json` with the status of its command's receipt; native-owner scenario parity, read from the `native-owner parity` lines in the authenticated `test:long-run` log, each golden run's final hash compared with the committed golden and each pack's 30-day soak with its pure run; and `wave3-load-curves.json`'s `loadCurves`, `resourceCounters`, budgets and partition seams as they are. A budget the fixture cannot observe is `pending` on its issue, never measured (none since issue 900 made `DUE_WORK_ADVANCE_BUDGET.maxInputs` observable). Each literal §23 item is `passed` from candidate-bound evidence, `review` naming the review it needs, `deferred` to the wave the plan's amendments name, `pending` naming what is missing and its issue, or `failed`. Items that need real Cloudflare and every §18.2 item stay `pending` on issue 3, and "Main remains deployable" on issue 2; the validator refuses them marked passed, recomputes every disposition and the exit decision (`qualified`, `pending-review` or `not-qualified`), and refuses any that claim more. Qualification's `wave3-manifest` job runs it on the `qualification` and `wave3-load-curves` jobs' evidence and retains `wave3-evidence-manifest`.
- The Wave 4 §15.1 suites: `pnpm run test:projection` (scene contracts in `packages/contracts/test`), `test:realtime` (the scene socket's admission, delivery, timeline clock, observer authority, viewed-space and interaction-card PostgreSQL files), `test:web` (the convergence reducer, stream and recorded-scene contracts in `packages/client/test` and the query and world-boot contracts in `apps/web/test`) and `test:scene` (the scene adapter, headless 3D fixture and React/Phaser boundaries) name files that `pnpm test`, `test:runtime` and `test:db` already run. `test:e2e` (`tests/e2e` and the renderer content journey, `tests/ci/renderer-content.journey.browser.test.mjs`, which holds the scene budgets) and `test:a11y` (`tests/accessibility`) run their files through `tests/ci/vitest.browser.config.ts`, so they need `env CI=true` and the pinned Chromium, and Qualification runs them in that config. `test:visual` runs the capture tool (`tests/visual/golden-states.journey.browser.test.mjs`) through `scripts/capture-world.vitest.config.ts`, by hand or in `qualify:wave4` only, with the pinned Chromium. `test:realtime:load` runs `apps/runtime/test/scene-fanout.journey.postgres.test.ts`, which `test:runtime` also runs. `qualify:wave4:staging` does not exist yet; it is pending on issue 881.
- `pnpm run record:scene-messages` (issue 595) records the scene socket frames the native runtime sends a client (a snapshot, a committed patch, the patch answering a reconnect's resume and the head snapshot) into `packages/client/test/fixtures/scene-messages.json`, which `packages/client/test/recorded-scene.journey.contract.test.ts` replays with no server. It needs the PostgreSQL set from [Tools](#tools) and reuses the runtime tests' native harness. Run it again when the scene protocol changes, and commit the fixture; never edit it by hand.
- `pnpm run qualify:wave4 [--out <dir>]` runs those eight suites once on the checkout, with `CLOCKGROVE_WAVE4_EVIDENCE` set, and writes `wave4-manifest.json`, the Wave 4 manifest of plan §19, with its evidence beside it. The default directory is `.qualification/wave4-<ms>/`. The evidence is the suite logs, the 78 §15.3 captures (13 states at 3 viewports, on WebGPU and on forced WebGL2) with their `captures.json`, the axe report, Web Vitals and the fanout load. The manifest records the commit and whether the tree is clean. It records the scene protocol, schema-baseline and asset-tree digests, the pinned Chromium matrix, and each suite's result. Each suite runs with Vitest's JSON reporter beside its default output (`<suite>.results.json`, its digest in the suite entry), and the native world-owner child runs it starts write theirs to `<suite>.children/` (`CLOCKGROVE_WAVE4_CHILD_RESULTS`). Every §15.2 scenario and §16 item in `scripts/ci/qualify-wave4-scenarios.json` cites its tests as `{ file, test }`, the test's full name as Vitest reports it; `scripts/ci/qualify-wave4-evidence.mjs` counts a cited test only when a report of that run lists it in that file with status `passed`. A skipped, failed, deleted or renamed test, or a suite that left no report, fails its row. A failing row lists each failing cited test with its row id, file, full name and result in its deviation and in the exit decision's blockers, ahead of any deviation text the row declares. `tests/ci/qualify-wave4-evidence.test.mjs` proves those refusals and that every cited test exists in its file. Each capture's SHA-256 is compared with the approvals in `tests/visual/approved-captures.json`, whose `review` block names its approver, a person or an agent with the delegation it acts under, recognised by the root `approvers.json` (`pnpm check` refuses any other; see the [asset pipeline](../../packages/assets/docs/pipeline.md#golden-approval)). A full-coverage row whose cited file no §15.1 suite runs is a `deviation`, not `passed`. A `not_applicable` row is an item the owner ruled out of Wave 4: it needs a `reason` and no evidence, is listed under `notApplicable` and is neither a deviation nor a blocker. The thirteen literal §19 items each carry a disposition: `passed`/`failed` from their suites, `pending` (Cloudflare on issue 3, main deployable on issue 2) or `review` for a person. A reviewer records a `review` item in `scripts/ci/qualify-wave4-review.json` with the candidate commit, the qualification run, the reviewer and the evidence; the item is `reviewed`, and no longer a blocker, only on a manifest of that same candidate with a `checked` result. Otherwise the record is attached as `lastReview` and the item stays `review`. The file's `scenarioRowsNotReviewedFull` attaches a reviewer's finding to a §15.2 row without changing its suite status. The Cloudflare items stay `pending` on issue 3. The manifest also lists known deviations and the exit decision. It refuses a directory that already holds a manifest and makes every file it wrote read-only. Capture hashes depend on the renderer and the machine, so the record comes from CI: Wave 4 qualification (`.github/workflows/qualify-wave4.yml`, manual dispatch only, on the `QUALITY_RUNNER` class) runs it and retains the output directory as the artifact `qualify-wave4-<commit>` for 90 days, whatever the exit decision. Golden reviews use that artifact's `evidence/visual/` images, and `tests/visual/approved-captures.json` pins the hashes from its `captures.json`; a capture from another machine is not an approval candidate. The daily Qualification workflow does not run it.
- The Wave 3 plan §18.1 commands are root scripts that run named `apps/runtime` test files: `test:runtime:interleaving` (the owner mailbox), `test:runtime:alarms`, `test:runtime:queues`, `test:runtime:workflows` and `test:runtime:recovery` through the `test:runtime` config, and `verify:runtime-scenario-parity` (the native-owner and autonomous scenario parity long runs) through the long-run config. They are focused reruns of files `test:runtime`, `test:db` and `test:long-run` already run, and no file is in two of them. `test:runtime:actors` and `test:runtime:transfers` are removed by a plan amendment (RW-0307 is in Wave 5, RW-0308 in Wave 11). `pnpm check` runs `scripts/check-runtime-commands.mjs`, which refuses a §18.1 command with neither a script nor a removing amendment, a script that names no file or a file that is not such a test, and a file two scripts name.
- `test:db` runs the runtime `*.postgres.test.ts` files that `scripts/database/test.mjs` names. A bare `test:runtime` excludes exactly those files, so none runs twice; a run that names its files, as `test:db` and the recovery journeys do, excludes nothing.
- The Wave 5 §17 local suites: `pnpm run test:conversations`, `test:cognition:fibers`, `test:model-gateway`, `test:capabilities`, `test:mcp`, `test:channels` and `test:security:mcp` name files that `pnpm test`, `test:runtime` and `test:db` already run; `test:e2e:chat` and `test:e2e:approvals` run their journeys through `tests/ci/vitest.browser.config.ts`, so they need `env CI=true` and the pinned Chromium. `scripts/ci/qualify-wave5-scenarios.json` lists each suite's files, and `tests/ci/qualify-wave5.test.mjs` refuses a suite whose `package.json` command runs other files. `qualify:wave5:staging` does not exist yet; it is pending on issue 3.
- `pnpm run qualify:wave5 [--out <dir>]` writes `wave5-manifest.json`, the Wave 5 manifest of plan §20, with its evidence beside it. The default directory is `.qualification/wave5-<ms>/`; it refuses a directory that exists and is not empty (a manifest, or an aborted run's evidence) and makes every file it wrote read-only. It first copies the declared comparison domains (`scripts/ci/qualify-wave5-comparison.json`, incremental-delivery ADR §5) beside the manifest with their digest. It then runs the nine §17 suites and `test:db` once on the checkout with `CLOCKGROVE_WAVE5_EVIDENCE` set, and the scripted wake-triage and moderation evals, never `--live`. It records the commit and whether the tree is clean, and the schema, policy, model and tool versions: digests of their source files plus the policy, prompt and route identifiers read from them. Each §17 scenario, crash-matrix row (eviction at every in-flight fiber phase, the tool and approval waits included, and duplicate wakes of every kind), security fixture, §18 security gate, outcome row and §20 item maps in `scripts/ci/qualify-wave5-scenarios.json` to literal test markers, re-checked in their files. A row is `passed` only when its coverage is `full` and every cited file ran in a passing suite; a `partial` row is a `deviation` with what it does not prove, and a `gap` is named. While the variable is set, every native world-owner journey writes its database's run, step, fiber, context-manifest, activation, process, effect, approval, delivery and model breaker transition rows (metadata only) to `evidence/observability/`, and the manifest's `observability` aggregates them: actor and session queue depth (the most turns open at once, from each fiber's creation to its terminal phase), activation reasons, coalescing and no-op rate, turn duration, phase time (each in-flight phase timed by the run step that does its work), fiber attempts, context tokens, sources and exclusions by rule, model attempts with token and cost distributions, tool calls, approvals, uncertainty, effect age, delivery policy results and spend by tenant, world, timeline, actor and session, over model attempts and effect attempts. A null cost or token count is unknown, counted under `unknown`, never zero. The model route's breaker opening and closing is measured from those rows (`breakerTransitions`: a count of each `<route> <from>><to>` move, issue 374). A metric no durable row records would be listed under `notObservable`, a named deviation that the exit decision counts, and the observability status would then be `partial`, not `measured`; none is listed now. Hosted items (`qualify:wave5:staging`, real-provider staging tests, hosted MCP egress) stay `pending` on issue 3, blocked on issues 1 and 2, and the conversation-usefulness rubric pilot stays `pending` on Kirk (issue 19). Real-provider runs are manual and never part of this command: it clears every `CLOCKGROVE_*LIVE` switch, the provider keys (`AI_GATEWAY_API_KEY`, `ANTHROPIC_API_KEY`) and the live model configs (`WAKE_TRIAGE_CONFIG`, `WAKE_TRIAGE_MODELS`, `MODERATION_SHADOW_CONFIG`, `MODERATION_SHADOW_MODELS`, `ACTOR_REPLY_SHADOW_CONFIG`) from every suite's and eval's environment; a test that needs a scripted config sets its own. The manifest runs on the fixture world only. The exit decision is `qualified` only when nothing is failed, a deviation or pending.
- `pnpm check` runs `scripts/check-browser-tests.mjs`, which refuses Playwright or a browser launch outside the `include` of `tests/ci/vitest.browser.config.ts`; see [testing.md](testing.md#lasting-tests).
- `verify:docs` validates ADRs and wave plans only. Runbooks are not schema-checked.
- Documentation links are checked by `pnpm check`, in Quality's `checks` job on every PR: `scripts/check-doc-links.mjs`, run by `scripts/check-boundaries.mjs`, requires every repository-relative link in the checkout's Markdown files to reach a path in the checkout and its `#anchor` to match a heading of the target as GitHub renders it. It runs offline; external links such as `https:` and `mailto:` are never fetched.
- `.env.example` (operator and tooling names) and `.dev.vars.example` (the Worker secret bindings) at the root list every secret name of the catalog `requiredSecrets`, with no values. Read them to see which names a hosted environment needs; `local` and `ci` need none. Credentials come from the operator's secret manager session, never a committed file; `.env`, `.dev.vars` and their variants are git-ignored. `scripts/check-env-examples.mjs` generates both from the catalog and the secret table of [infrastructure.md](infrastructure.md), and `pnpm check`, through `scripts/check-boundaries.mjs`, refuses a missing or extra name, a name in the wrong file, any value or any other byte of drift, after proving that on an inline fixture. Run `node scripts/check-env-examples.mjs --write` after a reviewed catalog change.
- `provenance.json` at the root is the repository provenance inventory: every file or directory that is not original Clockgrove work (reused, vendored, third-party-licensed or generated from a third-party source), with its source, SPDX license expression and reason. Add an entry in the change that brings such content in. Third-party npm dependencies are not listed there; it names the CycloneDX SBOM that `scripts/supply-chain.mjs` writes. `pnpm check`, through `scripts/check-boundaries.mjs`, refuses an entry whose path is not in the checkout or that lacks a source, license or reason, after proving that on an inline fixture; `verify:supply-chain` runs the same check.
- `REUSE.toml` at the root gives every file its licence and copyright under [REUSE 3.3](https://reuse.software/spec-3.3/), by path glob, so files carry no headers; the licence texts are in `LICENSES/`. Content that gets a `provenance.json` entry also gets its own `REUSE.toml` annotation with the same licence, after the broader ones (the last match wins). The REUSE workflow (`.github/workflows/reuse.yml`) runs `reuse lint` on every PR and merge-queue entry; run it locally with `reuse lint` from the `reuse` Python package.
- `pnpm test` runs offline, including manifest schema, secret declaration and Wrangler configuration checks against the runtime entry. Testkit discovers `tests/infra/`; its test task is uncached so the repository secret scan always inspects the current checkout. Every other `check` and `test` result is cached and reused only while nothing it reads changes ([Reused results](testing.md#reused-results)).
- Run `pnpm run infra:validate` after infrastructure or runtime entry changes. It installs the pinned providers into a fresh directory, then runs backend-free OpenTofu validation and Wrangler dry-runs for all five environments. Without network, it needs the provider mirror that `scripts/ci/toolchain.sh opentofu-providers` fills beside the `tofu` on `PATH` (`<prefix>/share/opentofu-providers`); with no complete mirror it downloads from the public OpenTofu registry, as CI does. A mirror is allowed only because `tofu init -lockfile=readonly` checks every package against the hashes in `infra/opentofu/.terraform.lock.hcl` and refuses a mismatch; no other mirror, cache or user CLI configuration is used. Agent sandboxes without network rely on it. It uses no cloud credentials and creates no resources. The Quality workflow runs it as a separate step; see [infrastructure.md](infrastructure.md) for details.
- `pnpm infra:plan <environment>` makes a read-only OpenTofu plan of `local`, `ci`, `development` or `staging` and never applies; `local` and `ci` plan offline with no credentials and must stay empty. `pnpm test:cloud [environment]` (default `staging`) checks that the plan is reproducible with no pending change and, on a hosted environment, probes the deployed origin. Quality's `checks` job runs both for `ci`. `pnpm infra:state <command> <environment>` reports a hosted environment's state lock, clears a stale one by its ID, and lists or restores its dated state backups. See [infrastructure.md](infrastructure.md).

## Workspace layout

- List every new workspace package in `pnpm-workspace.yaml`. Unlisted packages are not installed or checked.
- Give every new app its own `.gitignore` for `node_modules/`, `dist/` and `.turbo/`. The root `.gitignore` covers only `packages/*`, not apps.

## Dependency install scripts

- pnpm 12 refuses install scripts that are not approved under `allowBuilds` in `pnpm-workspace.yaml`. Install fails with `ERR_PNPM_IGNORED_BUILDS`. `onlyBuiltDependencies` is ignored. Approved today: `esbuild`, `workerd`.
- Approving a dependency's build is a maintainer decision made on `main` before work that needs it. It lets third-party code run on every machine and CI.

## Runtime composition

- `apps/runtime/src/cloudflare-entry.ts` is the Cloudflare entry, exported as `@clockgrove/runtime/cloudflare`. It holds the default handler, the native Durable Object and Workflow classes, and the binding manifest `runtimeBindingManifest`. The manifest is the exact deployment surface: bindings and queue-name variables are declared once there.
- Portable shells (`apps/runtime/src/owners.ts`, `worker.ts` and the packages) stay free of Cloudflare types. `scripts/check-boundaries.mjs` enforces this, so provider types stay replaceable.
- Fresh Worker and World/Space/Actor isolates compose directly from scalar bindings. `injectRuntimeComposition` remains an explicit local/test override for readers, consumers and optional PostgreSQL services; it is not a deployed initializer. Hyperdrive supplies the default canonical PostgreSQL journal and state reader. Cloudflare composition always selects the Better Auth reference adapter or a refusing provider; it never uses an injected deterministic authentication provider. The default world-reactions consumer verifies committed batches durably; cognitive-indexing and external-effects keep refusing consumers. The post-commit notifier and scheduled handler run the canonical dispatch sweep through WORLD_REACTIONS_QUEUE; the post-commit notifier also hints the actors subscribed to the committed events ([proactive activation](../protocols/conversation-fibers.md#proactive-activation)). The scheduled handler also runs the snapshot sweep (verification replay, then a snapshot) over the artifact store that `composeArtifactStore` builds on the `ARTIFACTS_BUCKET` R2 binding, with no artifact keyring. Native local Queue evidence extends the existing world-owner fixture with operation-owned Queue storage, PostgreSQL and process cleanup; it does not claim hosted deployment or full Wave 3 qualification. Scene admission and bounded projection delivery are available locally ([realtime projection](../protocols/realtime-projection.md#bounded-native-delivery-and-recovery)); hosted hibernation and redeploy qualification remain pending on issue 881.
- Default metadata uses the decoded command ID as its logical request ID. Clients retain `x-correlation-id` when retrying exact command bytes; request correlation is otherwise generated per invocation.
- The runtime gateway answers an authentication refusal with 401, an authorization refusal with 403, and other request conflicts with 409. Browser and API clients rely on the distinction.

## Local world

`pnpm dev:world` (`scripts/dev-world.mjs`, issue 666) is the engine's one command for running a world locally. A client (the plain-text client, the web client or another engine's) starts it as a process and connects through the protocol alone, with [`@clockgrove/client`](../../packages/client/README.md); it imports nothing from the engine's tests. It needs the PostgreSQL 18.6 and pgvector 0.8.7 set from [Tools](#tools) and no cloud account or model key. It runs:

- a disposable PostgreSQL cluster in a new temporary directory, created from the `db/schema` baseline;
- the world of one pack, provisioned at its seed: `--pack <directory>`, by default `worlds/fixture/reference` (`clockgrove.fixture-hall`);
- the production Worker (`apps/runtime/src/cloudflare-entry.ts`) in workerd (Miniflare) on `127.0.0.1:<port>`, with the pack's `runtime.json` as its model and approver bindings. The composition is `apps/runtime/local/world.ts`; its Worker entry, `apps/runtime/local/world-entry.ts`, adds the remote MCP installation operator (issue 670, below);
- a deterministic MCP server for that operator to install, `apps/runtime/local/mcp-fixture.ts`.

It serves the runtime's HTTP routes and the scene socket and nothing else: no web shell, no static assets, no MCP relay.

```text
pnpm dev:world [--pack <pack-directory>] [--seed <text>] [--port <port>] [--hours <hours>] [--scenario <name>]
```

- `--seed <text>` reseeds every random stream the pack declares from that text (the kernel's installation seeding, [random streams](../../packages/kernel/docs/random-streams.md)) and records the seed projection it gives. The same pack and seed start the same world every run, so a client's tests are repeatable; without `--seed` the pack's own declared seeds are used. A pack with no random streams starts the same world whatever the seed.
- `--port <port>` is the loopback port, 8787 by default (wrangler's local port); `--port 0` picks a free one, so several worlds and test runs can run side by side.
- `--hours <hours>` bounds the run and its credentials' lifetime, 4 by default (a decision: it covers one session; restart for more).
- `--scenario <name>` starts the world in one of the pack's named states, `<pack>/local-scenarios/<name>.json`, reached through ordinary protocol requests and the world's scripted model route before the ready line is printed. An unknown name exits 2 and lists the pack's scenarios. The fixture world's scenarios and the file format are in the [runtime runbook](runtime.md#local-world-scenarios).

**The ready line.** When the world accepts connections the command prints one line of JSON on stdout, the only thing it prints there; its progress and the runtime's logs go to stderr:

```json
{"event":"clockgrove.world.ready","version":1,"origin":"http://127.0.0.1:8787","scene":"ws://127.0.0.1:8787/v1/projection","scope":{"tenantId":"…","worldId":"…","timelineId":"…","spaceId":"fixture.neighborhood"},"spaces":["fixture.neighborhood","fixture.zz-household-store"],"pack":{"id":"clockgrove.fixture-hall","version":"1.6.0","contentHash":"…"},"seed":null,"scenario":null,"owner":{"principalId":"principal-runtime","credential":"…"},"player":{"principalId":"principal-player","credential":"…"},"mcp":{"anonymous":"https://mcp.fixture.clockgrove.test/anonymous","static":{"url":"https://mcp.fixture.clockgrove.test/static","token":"local-mcp-fixture-token"},"oauth":{"url":"https://mcp.fixture.clockgrove.test/oauth","issuer":"https://mcp.fixture.clockgrove.test/issuer"}}}
```

- `origin` is what `sceneSocket` and `WorldClient` take; `scene` is the scene socket's endpoint on it. `scope` is the world and its first space; `spaces` lists every space of the world.
- `pack` names the pack and the content hash of the artifact the world was provisioned from; it covers the seeded random streams, so the same pack and seed give the same `contentHash` and another seed another one. A client's tests can assert it to know they run against the world they expect.
- `owner.credential` is the world's owner: `runtime:world-observe`, `runtime:world-inspect`, `runtime:world-command`, `runtime:world-clock`, `runtime:world-operate`, `runtime:world-repair`, `runtime:world-purchase` and `runtime:mcp-install`, with the `public_scene`, `operator_evidence` and `conversation` privacy categories. It does not hold `runtime:world-author` (forks), an explicit grant no local world gives.
- `player.credential` is a player: `runtime:world-observe` and `runtime:world-command`, with `public_scene` and `conversation`.
- Both are members of every space. Each is a bearer session credential, new every run; it is valid for the run and goes with its database. Treat it as a secret.
- `scenario` names the scenario the world was started in, `null` without `--scenario`. The line is printed only once every step of the scenario has been answered, so the state is there when a client reads it.
- `mcp` names the endpoints of the world's local MCP server (below): the same every run.

**Remote MCP installation.** The owner can list, install, review (consent to a tool) and revoke remote MCP servers through `POST /v1/runtime/mcp/<action>`, the routes the web client's Capabilities screen uses ([local operator lifecycle](runtime.md#local-operator-lifecycle)). The operator is composed as the engine's contract test composes it: credentials in the isolated `clockgrove_mcp_secrets` connection under a key made for the run, capacity 8 installations, and the same safe HTTP policy. Its network reaches one server only, the deterministic one in the world's own process at `https://mcp.fixture.clockgrove.test` (`.test` never resolves publicly), so a client's tests need no network and no outside account; any other host is refused `private_or_unresolved_target`, since the engine has no outbound adapter for real servers before hosted egress (issue 3). The server offers one tool, `lookup`, at `/anonymous` (no credential), `/static` (bearer `local-mcp-fixture-token`) and `/oauth`. For OAuth, `oauth-begin` answers an `authorizationUrl` no browser can open; finish with `oauth-callback` carrying that URL's `state`, the fixture `issuer` as `iss`, and any `code`. Installations go with the database at exit.

**Stopping.** Ctrl-C, SIGTERM or a closed terminal (SIGHUP) stops the world, PostgreSQL and every temporary directory the command made, and it exits 0. The world runs in a child process of its own process group whose output goes straight to the command's stderr, so its tools never write to stdout; a signal reaches only the command, which asks the child over IPC to stop and tears down in order. A SIGKILL of the command closes that channel and the child still removes everything; only a SIGKILL of the child itself leaves its database directory behind.

**A client's tests.** Run `node <checkout>/scripts/dev-world.mjs` directly (`pnpm` prints its own header on stdout and may not pass a SIGTERM on) with `--port 0` (and `--seed` for repeatable state), read lines from its stdout until the first, `JSON.parse` it, connect with `@clockgrove/client`, and send SIGTERM when done; wait for exit 0 before the next run. `apps/runtime/test/dev-world.journey.postgres.test.ts`, in the per-PR `test:db`, does exactly that with the plain-text client and the player credential, round-trips a Say, installs, reviews and revokes the local MCP server with the owner credential, and checks that SIGTERM exits 0 leaving its temporary directory empty and no process naming it; it also checks that the same seed seeds the same world.

`pnpm dev:world` replaced the living-yard checkpoint (which served the web shell on Vite) and `pnpm playground` (issue 327: its Vite host, Pack panel, migration preview and MCP relay), both removed in issue 666: Clockgrove is an SDK, and a world's UI belongs to the client that uses it. `worlds/playground` stays as a neutral pack: `pnpm dev:world --pack worlds/playground`.

## World debugger

The signed-in shell shows a **World debugger** disclosure beside the scene (`apps/web/src/world-debugger.tsx`) on any world, local or deployed, to the world's owner only. It is asked for only when the world's URL carries `?debugger` (for example `https://<your-origin>/worlds/…?debugger`), so ordinary play makes no owner read and writes no audit row. A link that names a section (below) also opens the disclosure on it. When asked, it makes one read of the existing owner-only `runtime-state` inspection of that world (`runtime:world-inspect`, audited and rate-limited as above): a `401` or `403` renders nothing, so an observer or player never sees it; any other refusal (the inspector's hourly limit, `inspection_rate_limited`, or an unavailable runtime) shows **World debugger unavailable** with its code and a **Retry world debugger** button. Every section then reads evidence through the runtime's inspection and observation routes under the same credential, so the runtime refuses whatever that credential may not read; the debugger writes nothing and adds no grant or privacy category. Its sections:

- **Journal:** **Load journal** reads the space's journal through `/v1/runtime/journal` (see the [observation protocol](../protocols/living-yard-observation.md)): every event the owner's ceiling may read, of every type (the clock's `time.advanced` records included), newest first, 100 journal positions per page with **Older journal events** paging back to the journal's start. Each event shows its recorded cause from its envelope: command, causation, actor, root action, and the rule firing or decision trace when there is one. For a `public_scene` event, **Cause of event** reads its Recorded Why (`/v1/runtime/why`) and shows the command's receipt status and parent and child commands; **Open Why** opens the full Recorded Why.
- **Timeline:** the loaded journal oldest first, with **Earlier position** and **Later position**, which hold the chosen journal position (not its place in the list) while older events are loaded, and its replay: **Replay to #n** replays the journal from the world's birth (or its latest compatible snapshot) to that position, folding at most 2,000 events past that start: the local hosts run no snapshot sweep (it is the deployed Worker's `snapshots` Cron Trigger), so there a position more than 2,000 events past birth reads **unavailable** with how far it is, rather than folding the whole journal in one request and shows the rebuilt revision, simulation time, rain, state hash and each entity's location and action, and whether the replay reproduces the live projection when the position is its head. A journal holding evidence above the owner's ceiling (private cognition) cannot be replayed under it and says so. **Go to Timeline** moves focus to the Timeline panel's recent material events.
- **Runs:** **Load runs** lists up to 20 runs (`/v1/runtime/runs/search`); **Inspect run** reads one (`/v1/runtime/runs/inspect`): each step with its model, tool, tokens (`unknown` where not recorded) and cost, the counts of model calls, tool calls and approvals, and the run's cost. A run's priced steps are its `model_attempt` and `tool_execution` steps and any other step that records a cost; the cost reads `$x` when every priced step has a known cost, `at least $x (n of m priced steps without a known cost)` when some do not, and `unknown` when none does.
- **Actors:** pick an actor and **Show decisions**: its location, current action and needs from the entity read (`/v1/runtime/entity`), and for each of its 5 most recent decisions (following its history's cursor back through at most 20 windows of 100 journal positions; when the world's revision moves on while it pages, it reads the current revision and goes on from the same cursor, since the journal below it does not change; it says so when it stops before the history's start, at the bound or on a refusal, with the refusal's status) the recorded routine trace from `/v1/runtime/why`: perception (each candidate perceived, or excluded as not perceived), beliefs (`expectation`, `freshness`), goals (the need features and the candidate actions) and the choice (selected action, tier and score). This is the public decision evidence the Why already releases; redacted or unavailable evidence says so, and private cognition stays under its audience rules.
- **Usage:** **Load usage** reads the space's usage feed (`/v1/runtime/usage/query`, the owner's `runtime:world-inspect` and `operator_evidence`; see the [usage protocol](../protocols/usage.md)), 100 events a page oldest first with **More usage**: each event's category and resource, its status and outcome (a refused call reads `usage_refused`), its native quantities (`unknown` where not known), the player and the actor. It is what the developer's own code receives: model and tool calls, deliveries, and the offer events. The world's mode is the HUD's, beside the clock.
- **Checks:** names `clockgrove pack build` and `pack test` ([CLI](../../packages/simulator/docs/cli.md#pack-commands)), which run a pack's conformance checks.

The product contracts behind the debugger have their own tests: Talk runs (`runs.journey.postgres.test.ts`), the inspector and replay (`operator-inspector.postgres.test.ts`), the world MCP server's tools and links (`world-mcp-server.postgres.test.ts`) and pack conformance (`packages/simulator/test/conformance/conformance.test.ts`).

A debugger link names a section and an item in the world's URL: `?debugger=journal` loads the journal, with `&event=<eventId>` it also shows that event's recorded cause (**Linked event**) and its Why; `?debugger=runs` loads the runs, with `&run=<runId>` it also inspects that run (**Linked run**); `?debugger=actors&actor=<objectId>` shows that actor's decisions. A link only opens sections: the same owner gate and reads apply.

## Ask your coding agent

Your own coding agent (Claude Code, Codex or Copilot) can reason about a world's evidence and your pack's code together through the world's first-party MCP endpoint ([world MCP](../protocols/mcp.md#first-party-server-readiness)), `https://<your-origin>/mcp` on a deployed world (configured as in the [runtime runbook](runtime.md#first-party-world-mcp-connection)). As the world's owner, create a member token at `https://<your-origin>/mcp/tokens` (or let the client use OAuth). The token holds no grant of its own: every exchange authenticates anew and reads under the owner's current grants and privacy ceiling, with the principal limits of the MCP endpoint (60 exchanges a minute). The endpoint speaks the current stateless MCP protocol (`2026-07-28`) and, for an agent whose build still negotiates the 2025-era protocol (`2025-11-25`), the SDK's stateless legacy lane. `pnpm dev:world` relays no MCP.

- **Claude Code:** `claude mcp add --transport http clockgrove https://<your-origin>/mcp --header "Authorization: Bearer <token>"`, then ask, for example, "why did playground.cube choose that action?".
- **Codex:** in `~/.codex/config.toml` add `[mcp_servers.clockgrove]` with `url = "https://<your-origin>/mcp"` and `bearer_token_env_var = "CLOCKGROVE_MCP_TOKEN"`, and start Codex with that variable set to the token.
- **Copilot (VS Code agent mode):** in `.vscode/mcp.json` add a server `"clockgrove": { "type": "http", "url": "https://<your-origin>/mcp", "headers": { "Authorization": "Bearer ${input:clockgrove-mcp-token}" } }` with a `promptString` input `clockgrove-mcp-token` (`"password": true`), and paste the token when asked. Never commit a token.

The read tools the agent sees are the debugger's evidence: `world_status`, `entity_inspect`, `world_journal` (the journal with each event's recorded cause, and its replay), `event_why` (the Recorded Why of an event or command, with the public decision traces: perception, beliefs, goals and the choice), `command_receipt`, `run_search` and `run_receipt` (model calls, tool calls, costs and approvals). Each successful world read carries `debugger`, a path into the world debugger on the origin serving the MCP endpoint, so the agent's answer links to the evidence; the owner opens it after signing in. The pack's checks are not an MCP tool: the agent runs `clockgrove pack test` on the pack's code ([CLI](../../packages/simulator/docs/cli.md)).

Open the debugger with `?debugger` on the world's URL. The debugger and the MCP tools answer only what that owner's grants allow, on any world.

## Cloud check (optional)

Clockgrove runs no service: every deployment is the developer's, in their own Cloudflare and Neon accounts, and only a world is deployed. The optional cloud check deploys the playground to the developer's own accounts and confirms there the cloud-only behaviour (queues, recovery, the database and limits) before they deploy their own world; Clockgrove's validation deployment is the same check, run by us. It uses the world-scope deploy tooling of issue 402 (owner decision, 2026-11-17); this Objective builds no deploy path of its own. Until issue 402 lands, running it against a real Cloudflare account is the owner's step after merge.

## Better Auth reference composition

- The runtime pins Better Auth 1.7.15. Its adapter uses `better-auth`, Kysely 0.29.8's built-in `PostgresDialect` and `pg` 8.23.1. Each authentication request owns a `Pool` limited to one connection, destroyed in `finally`. Request-owned Client and Pool error listeners retain connection failures through cleanup and refuse authentication before returning an identity. Ending a connection can discard a termination the request has not read yet (issue 983; per-transport results in issue 1004): on Workers, `pg-cloudflare` 1.4.1 `CloudflareSocket.end()` calls the workerd socket's `close()`, which drops data its read loop has not delivered, and passes a failed write only to its callback; on a Unix socket `pg` ignores its Terminate write's EPIPE while ending. Node over TCP, with or without TLS, read the termination first. So once the identity is resolved the adapter sends one `SELECT 1` on the connection it used (the pool's idle timeout is off, so that connection is still the one), and a termination fails that round trip on every transport. It costs one round trip per successful authentication. A termination that reaches the connection only while it closes, after every read, is not observed. SDK types remain in `apps/runtime/src/better-auth-adapter.ts`; the composition root consumes project-owned configuration and ports.
- The existing named secret is `BETTER_AUTH_SECRET`. Supply it through the environment's secret binding, never a committed value. It must contain at least 32 characters with no surrounding whitespace. No default or process-environment secret discovery is used by the adapter.
- The five manifests declare `AUTH_ORIGIN` as the exact HTTPS runtime origin and `PROVIDER_ENVIRONMENT` as the canonical environment. Default composition consumes `AUTH_DATABASE_URL` (`clockgrove_auth_verifier`), `MANAGEMENT_DATABASE_URL` (`clockgrove_management_reader`) and `WORLD_AUTHORIZATION_DATABASE_URL` (`clockgrove_world_reader`) through direct PostgreSQL transport. These generated connections stay in the existing protected handoff; no function-valued deployment binding or process-environment discovery is used. Hyperdrive retains `clockgrove_runtime` exclusively for canonical state/journal traffic.
- The baseline holds the pinned Better Auth core schema in `clockgrove_auth` and Management principals/identity links/optional workspace administration in `clockgrove_management` (`db/schema/02_authority.sql`), and Runtime committed participation in `clockgrove.world_memberships` (`db/schema/01_tenancy.sql`). Verification can SELECT only user/session storage; it cannot enroll, refresh, link accounts or write canonical participation. Management and World readers use separate request-owned clients, read-only transactions, exact transaction-local scopes and forced RLS. Runtime World access requires committed membership/persona, explicit grants and decoded privacy categories; workspace administration never supplies World authority.
- Explicit injection may supply project-owned `referenceAuthentication` configuration for local integration, with a Management `resolveIdentity(environment, subject)` seam. Production SDK subjects/types terminate at the adapter and that Management lookup; only opaque identity/principal IDs proceed inward. Configuration and connection information remain in memory; never commit credentials.
- Missing/invalid configuration refuses authentication with 401 before routing or canonical mutation, even if an injected composition includes a test provider. A configured storage outage also refuses new authentication. No cloud calls or credentials are needed to validate this work.
- Scene WebSocket upgrades at `/v1/projection` use the dedicated
  `clockgrove.bearer.<session-credential>` subprotocol carrier alongside `clockgrove.scene.v1`.
  The gateway verifies the current provider session on every upgrade, using the same
  `TrustedRuntimeRequestAuthenticator` and principal/authorization readers as HTTP requests.
  Only the protocol name is selected in the response. URL credentials and cookie-only sessions
  are refused. The existing `BETTER_AUTH_SECRET` also signs domain-separated internal scene join
  assertions with a 30-second engineering expiry, bounding a single gateway-to-owner hop.
- Runtime bearer credentials are passed to Better Auth's bearer plugin and `getSession` API. Cookie caching and session refresh are disabled for verification; each request checks the current stored session, including expiry and revocation. Unmapped subjects fail closed. Better Auth user/account/session IDs stay in the adapter and the Management link reader; only an opaque `ExternalIdentityId` enters application authorization. Better Auth supplies no canonical `PrincipalId`, so `PrincipalMappingPort` uses the durable Management reader by default. Linking provider accounts does not provision principals, worlds, memberships, roles or grants.
- Local/test compositions explicitly instantiate `DeterministicTestAuthProvider` from `apps/runtime/local/test-auth.ts` with `TrustedRuntimeRequestAuthenticator`, outside the Cloudflare production selector. There is no environment flag that permits production to select the deterministic provider.
- `apps/runtime/test/auth-conformance.ts` registers the same cases for both adapters. Better Auth uses its real memory storage and server APIs with local synthetic test data; no hosted service or network is used. Its organization plugin is enabled only in the conformance fixture to demonstrate that provider organization drift cannot replace canonical participation. Production does not enable provider organizations or invitations. Better Auth has no external session-event ingestion here: duplicate/reordered notifications are read-only hints and cannot rewrite the authoritative session store; the deterministic adapter additionally exercises versioned events and conflicting duplicates.

Hyperdrive uses one request-owned `pg` Client from the binding connection string.
Cleanup rolls back unfinished transactions and closes the connection. Its error listener
retains connection failures through cleanup so the operation rejects instead of returning
success. Ending can discard a termination the operation has not read yet: Workers'
`pg-cloudflare` 1.4.1 socket drops unread data on close, and `pg` ignores EPIPE on a Unix
socket while ending; Node over TCP, with or without TLS, reads it first. Authentication and
authorization reads therefore confirm their session with one `SELECT 1` on the same
connection before release, which a termination fails on every transport (08006 when the
server's error is not seen), at one round trip per successful read: an authority read that
observes a termination refuses. Canonical state and journal results stay valid
after a later termination, which would only cause a retry, so they do not confirm; that
includes the canonical read behind the scene-join assertion's `authorityEpoch`. The
local NUL-prefixed abstract socket URL uses pg's declared `stream`
configuration with a real Node socket; ordinary Hyperdrive URLs retain default transport.
All five Wrangler configurations enable `nodejs_compat`.

## Pinned dependency selection

Official npm publication metadata was read at `2026-10-06T06:17:05.204Z`, and again on `2026-11-10` for
the rows the minor-and-patch npm update moved, and on `2026-11-16` for `libpg-query` (the newest 18.x, matching PostgreSQL 18; it has no install script and one dependency, `@pgsql/types`); every selection is older than the unchanged 1440-minute
release-age cutoff at its selection. These are the newest eligible stable releases; Node typings stay on the supported Node 24 major. All resolved
dependencies must also pass pnpm's unchanged age, provenance and build controls during
`pnpm install --frozen-lockfile --ignore-scripts`. No release-age exclusions are authorized.

| Official package | Exact selection | Publication time (UTC) |
| --- | --- | --- |
| [@ai-sdk/anthropic](https://registry.npmjs.org/%40ai-sdk%2Fanthropic) | `4.0.97` | `2026-11-05T01:11:40.981Z` |
| [@biomejs/biome](https://registry.npmjs.org/%40biomejs%2Fbiome) | `2.6.4` | `2026-10-28T23:54:35.729Z` |
| [@types/node](https://registry.npmjs.org/%40types%2Fnode) | `24.19.1` | `2026-10-01T22:38:02.894Z` |
| [@types/react](https://registry.npmjs.org/%40types%2Freact) | `19.3.0` | `2026-09-09T18:08:49.750Z` |
| [@types/react-dom](https://registry.npmjs.org/%40types%2Freact-dom) | `19.3.0` | `2026-09-09T18:07:51.886Z` |
| [@typescript/typescript6](https://registry.npmjs.org/%40typescript%2Ftypescript6) | `6.0.2` | `2026-07-06T18:06:47.459Z` |
| [ai](https://registry.npmjs.org/ai) | `7.0.163` | `2026-11-05T01:12:02.967Z` |
| [better-auth](https://registry.npmjs.org/better-auth) | `1.7.15` | `2026-11-01T09:14:09.595Z` |
| [cloudevents](https://registry.npmjs.org/cloudevents) | `10.0.0` | `2025-06-10T13:00:55.923Z` |
| [dependency-cruiser](https://registry.npmjs.org/dependency-cruiser) | `18.7.1` | `2026-11-01T23:44:30.330Z` |
| [drizzle-orm](https://registry.npmjs.org/drizzle-orm) | `0.45.4` | `2026-10-08T10:50:41.953Z` |
| [kysely](https://registry.npmjs.org/kysely) | `0.29.8` | `2026-11-01T02:05:55.068Z` |
| [libpg-query](https://registry.npmjs.org/libpg-query) | `18.2.4` | `2026-11-12T22:35:18.214Z` |
| [@types/pg](https://registry.npmjs.org/%40types%2Fpg) | `8.23.1` | `2026-08-17T20:10:18.296Z` |
| [pnpm](https://registry.npmjs.org/pnpm) | `12.9.1` | `2026-10-03T20:48:16.304Z` |
| [pg](https://registry.npmjs.org/pg) | `8.23.1` | `2026-09-30T15:39:58.489Z` |
| [react](https://registry.npmjs.org/react) | `19.3.1` | `2026-10-14T16:47:15.290Z` |
| [react-dom](https://registry.npmjs.org/react-dom) | `19.3.1` | `2026-10-14T16:49:10.081Z` |
| [standardwebhooks](https://registry.npmjs.org/standardwebhooks) | `1.3.0` | `2026-11-17T21:28:35.320Z` |
| [turbo](https://registry.npmjs.org/turbo) | `2.11.10` | `2026-10-20T20:35:57.341Z` |
| [typescript](https://registry.npmjs.org/typescript) | `7.0.2` | `2026-07-08T15:55:18.431Z` |
| [vite](https://registry.npmjs.org/vite) | `8.3.5` | `2026-10-21T06:38:54.907Z` |
| [vitest](https://registry.npmjs.org/vitest) | `5.1.0` | `2026-11-02T16:12:37.770Z` |
| [wrangler](https://registry.npmjs.org/wrangler) | `4.156.2` | `2026-11-02T15:35:39.760Z` |
| [zod](https://registry.npmjs.org/zod) | `4.6.7` | `2026-10-12T16:29:37.778Z` |

Advisories published after `2026-10-22` moved three locked packages to their patched releases on
`2026-10-27`, all older than the unchanged 1440-minute cutoff: `zod` (now 4.6.7, direct; `better-auth`
and the AI SDK declare ranges that still admit older releases, so `pnpm-workspace.yaml` overrides `zod@<4.6.7`
to the direct version and the workspace bundles one Zod), through a scoped override `fast-uri` 3.1.9
(`2026-10-19T23:05:26.357Z`, via `ajv` 8.20.0), and `undici` 7.30.1 (`2026-10-15T14:18:31.283Z`), which
`miniflare` 5.20261102.0-beta now declares itself; `undici` 8.12.3 is unchanged.
GHSA-ghv9-86vm-4v8m (critical, `2026-12-01`) moved `cross-spawn` 7.0.6 to 7.1.2 (`2026-11-29T03:57:00.653Z`),
the newest release past the cutoff, through a scoped override on its only dependent, `@modelcontextprotocol/client` 2.4.0.
GHSA-37g9-w4hg-h9qr (high, `2026-12-01`) moved `ws` 8.21.0 to 8.23.1 (`2026-11-27T18:19:04.388Z`), the newest
release past the cutoff, through a scoped override on its only dependent, `miniflare` 5.20261104.0-beta. The domain's declared Zod path pin in
`dependency-cruiser.config.mjs` follows the `zod` version.

The driver swap reconfirmed official npm metadata at `2026-10-06T10:50:38Z`:
`pg` and `@types/pg` latest stable releases remain 8.23.1. pg supplies no TypeScript
declarations, so `@types/pg` is a runtime development dependency. The added closure
has no install lifecycle scripts; unrelated locked versions and toolchain policy are retained.

Issue 329 added `standardwebhooks` 1.3.0 (MIT, the Standard Webhooks reference library) to `apps/runtime` to sign usage webhooks
(`docs/protocols/usage.md`) and, in the journey test, verify them. It was resolved on `2026-11-24` by `pnpm add --ignore-scripts` under the
unchanged release-age and supply-chain policy. Its closure is `fast-sha256` 1.3.0 and `@stablelib/base64` 1.0.1; none declares an install script.

Issue 329 added `cloudevents` 10.0.0 (Apache-2.0, the CloudEvents JavaScript SDK) as a development dependency of `packages/contracts` only, so the usage forwarding test validates the mapped event
against the official SDK in strict mode. It was resolved on `2026-11-24` by `pnpm add -D --ignore-scripts` under the unchanged policy.

Issue 474 added [music-metadata](https://registry.npmjs.org/music-metadata) `13.0.2` (MIT, published
`2026-11-27T15:32:54.441Z`, the newest stable release) to `packages/assets`, which reads audio masters' and
renditions' container headers in a child process (`packages/assets/src/inspect-audio.mjs`). It was locked on
`2026-11-29T04:34Z`, about 37 hours after publication, past the unchanged 1440-minute
cutoff, under the unchanged supply-chain policy. Official npm metadata, read on `2026-11-29T05:04Z`, gives its
closure, each the newest stable release: `strtok3` 10.8.0 (`2026-11-13T15:25:36.985Z`), `token-types` 6.2.0
(`2026-11-02T09:41:18.706Z`), `@borewit/text-codec` 0.2.3 (`2026-10-28T20:10:23.703Z`), `content-type` 3.1.1
(`2026-09-17T17:22:57.746Z`), `media-typer` 2.0.0 (`2026-05-27T21:49:57.356Z`), `win-guid` 0.2.1
(`2026-01-29T08:51:23.452Z`), `@tokenizer/token` 0.3.0 (`2021-07-12T18:56:47.869Z`), all MIT, and `ieee754`
1.2.1 (`2020-10-27T23:06:07.424Z`, BSD-3-Clause); `debug` and `ms` were already locked. None declares a
`preinstall`, `install` or `postinstall` script.

Issue 474 also added [mp4box](https://registry.npmjs.org/mp4box) `2.6.0` (BSD-3-Clause, GPAC's mp4box.js,
published `2026-11-20T16:09:43.460Z`, the newest stable release) to `packages/assets`, which reads an `.m4a`
rendition's RFC 6381 codec string (`mp4a.40.2` for AAC-LC) in the same inspection child, because
music-metadata reports any `mp4a` entry as AAC. It was locked on `2026-11-29T06:00Z` by `pnpm add`
under the unchanged release-age and supply-chain policy. It has no dependencies and declares no
`preinstall`, `install` or `postinstall` script.

Issue 16 added `ai` 7.0.163 and `@ai-sdk/anthropic` 4.0.97 to `packages/model-gateway`, with `zod` 4.6.6
(already pinned) as a direct dependency. Their closure added `@ai-sdk/gateway` 4.0.136,
`@ai-sdk/provider` 4.0.36, `@ai-sdk/provider-utils` 5.0.75, `@vercel/oidc` 3.2.0, `@workflow/serde` 4.1.0,
and `eventsource-parser` 3.1.1. They were resolved on `2026-11-07` by `pnpm add` under
the unchanged release-age and supply-chain policy; `ai` 7.0.164 and `@ai-sdk/anthropic` 4.0.98, published
`2026-11-06T19:44Z` and `19:46Z`, were inside the 1440-minute window and are not selected. Registry metadata
shows no `preinstall`, `install` or `postinstall` script in the closure.
`@ai-sdk/provider` also declares `json-schema` 0.4.0, licensed `(AFL-2.1 OR BSD-3-Clause)`. The supply-chain
check reads an SPDX `OR` as any one alternative, and BSD-3-Clause is allowed, so the package stays in the tree.

Issue 19 makes `apps/runtime` depend on `@clockgrove/model-gateway` (workspace link, no new external package):
the actor owner builds the gateway and the pack-configured responder (`apps/runtime/src/actor-model.ts`) from it. The runtime reads
`ANTHROPIC_API_KEY` and `AI_GATEWAY_API_KEY` from its environment; without either it answers from the scripted fixture.

Issue 18 pins the Cloudflare Agents SDK for `ActorAgentDO`, as the implementation plan §10.1 and the
Wave 5 plan §2 amendment require. [agents](https://registry.npmjs.org/agents) `0.33.0` was published
at `2026-11-03T13:16:52.689Z`, past the unchanged 1440-minute cutoff on `2026-11-07`. It is the
newest stable release and the exact selection in `apps/runtime/package.json`. Its closure has no
install lifecycle scripts. Node-side Vitest configurations alias `agents` to the local fake, because
only workerd runs the owner.

| Official package | Exact selection | Publication time (UTC) | License |
| --- | --- | --- | --- |
| [@gltf-transform/core](https://registry.npmjs.org/%40gltf-transform%2Fcore) | `4.5.1` | `2026-09-28T12:51:13.194Z` | MIT |
| [@gltf-transform/extensions](https://registry.npmjs.org/%40gltf-transform%2Fextensions) | `4.5.1` | `2026-09-28T12:48:44.869Z` | MIT |
| [@gltf-transform/functions](https://registry.npmjs.org/%40gltf-transform%2Ffunctions) | `4.5.1` | `2026-09-28T12:49:17.189Z` | MIT |
| [meshoptimizer](https://registry.npmjs.org/meshoptimizer) | `1.3.0` | `2026-09-25T15:42:07.109Z` | MIT |
| [gltf-validator](https://registry.npmjs.org/gltf-validator) | `2.0.0-dev.3.10` | `2024-10-22T14:21:47.401Z` | Apache-2.0 |
| [ktx2-encoder](https://registry.npmjs.org/ktx2-encoder) | `0.6.0` | `2026-07-19T12:09:02.909Z` | MIT |
| [sharp](https://registry.npmjs.org/sharp) | `0.35.5` | `2026-09-27T13:46:24.509Z` | Apache-2.0 |

Issue 163 makes `packages/assets` depend on [ktx2-encoder](https://registry.npmjs.org/ktx2-encoder)
`0.6.0` (MIT, published `2026-07-19T12:09:02.909Z`, the newest release on `2026-11-09`), which the
lockfile already carried for the spike above, so no new package or version enters the tree. It
bundles a single-threaded Basis Universal encoder wasm (Apache-2.0, upstream commit
`1b33fd5098c6e7b58324146b8f5518cbb4cdfb72`, per its `THIRD_PARTY_NOTICES.md`) and depends on
`ktx-parse` 1.1.0 (MIT); neither runs an install script. The asset build encodes material pages
with it (see the [asset pipeline](../../packages/assets/docs/pipeline.md#lit-material-rollout)).
The web app transcodes them with the Basis transcoder that `three` 0.187.0 ships
(`examples/jsm/libs/basis`, Apache-2.0), built into the app's assets from the lockfile.

Vite 8.3.3 was published at `2026-10-06T04:10:19.326Z` and was ineligible at this
cutoff. Vite 8.3.2 is selected without a workspace policy exception.

The official side-by-side TypeScript declarations are exactly
`@typescript/native: npm:typescript@7.0.2` and
`typescript: npm:@typescript/typescript6@6.0.2`. The first owns the sole `tsc`
executable; the API compatibility package exposes only `tsc6`, so installation order
cannot select a different `tsc`. Existing `typescript` imports resolve the supported
JavaScript compiler API implementation 6.0.3. `pnpm check` verifies the installed
`tsc` target/version, package identities, and shared API resolution for repository AST
consumers and dependency-cruiser before exercising the existing boundary checks.

## W0-009 CI controls

The only additional root command is `pnpm run verify:supply-chain`. It enforces the retained
license allowlist, inventories the full workspace lockfile in a CycloneDX SBOM, checks npm's
bulk vulnerability advisory endpoint, and scans the complete repository secret surface. Every
reported advisory fails the check unless `acceptedAdvisories` in `scripts/supply-chain.mjs`
accepts it: an entry is keyed by exact `name@version` and GHSA id, says why the advisory does not
apply here, links its evidence and has an `until` date. Another locked version, another advisory or
a day after `until` fails the check again, so an entry is a dated decision to re-review, not a
standing suppression. It needs the npm registry (license metadata and advisories), so it runs in CI's
Quality job, not in offline agent or Pendulum validation; don't list it as a Work Item
validation command. A package's licence is its registry `license` string; without one, npm's
legacy `licenses` array, whose types become one `OR` expression; without either, an entry in
`verifiedLicenses` in `scripts/supply-chain.mjs`. That entry is keyed by exact `name@version`
and names the upstream licence file it was verified from, so a version bump fails until someone
re-verifies it. Every expression still goes through the allowlist, and a malformed array counts
as no licence. Dependency policy and contract inventory drift also run through the existing
boundary checker. `pnpm check` proves the boundary rules reject their negative fixtures, and
`tests/infra/secrets.test.mjs` proves the scanner finds a constructed credential in the
committed tree, the index and untracked files. `tests/ci/regressions.test.mjs` proves the
contract checker refuses drift, evidence never promotes an unobserved outcome, Quality measures
a pull request against the main its merge commit was built on, and a CI deadline settles
a termination-resistant command. Contract drift requires
`scripts/contracts.generated.json` to match the sources: it holds one digest per contract file, so a
contract change cannot land without its digest line in the diff. The contract version is derived
from those digests (one `sha256:` digest of the set), never hand-assigned, so pull requests that
change different contracts merge in either order without predicting each other's version; the
evidence manifest records it. Drift is measured on the parsed syntax, so formatting, comments and
import order never count; `node scripts/contract-drift.mjs . --generate` rewrites the inventory and
prints the version. No fixture is exempted.

Offline root tests discover those controls through testkit, but never discover the real
browser journey. Quality installs the exact lockfile-pinned Playwright Chromium and native
libraries with `scripts/ci/toolchain.sh browser-deps browser`. `browser-deps` installs the
system packages that Chromium needs with that Playwright's `install-deps chromium` (sudo, no
`pnpm install` needed) unless the pinned Chromium already launches or none is missing.
`browser` runs `pnpm exec playwright install chromium` into the user's Playwright cache, with no
sudo, unless that Chromium is already installed and launches. Pendulum's setup step runs
`browser-deps` and its unprivileged install step runs `browser`. Quality then explicitly invokes
`node node_modules/vitest/vitest.mjs run --config tests/ci/vitest.browser.config.ts` in CI.
This runs the retained browser/RuntimeWorker/PostgreSQL smoke and accessibility journey.
A private browser cache or locally excluded test is not CI browser evidence.

`pnpm run journey:scope` (`scripts/journey-scope.mjs`) says whether a branch's change reaches the browser journey; nothing requires running the journey before pushing, since it runs nightly in Qualification.

Quality keeps its required `quality` job, minimum read permissions and all previous checks.
`recordCommand` captures actual candidate-bound command outcomes; the schema-validated
manifest binds their output hashes, browser outcome, schema inventory, security outcomes,
fixture hashes and immutable build inventory. Absent evidence remains missing or pending.
Only declared ordinary artifacts are accepted; state/plan files, secret-shaped output and
symlinks are refused. Artifact upload requires successful evidence validation. No manifest
created by these scripts establishes an independent focused review or hosted qualification.

Official metadata checked on 2026-10-06 UTC selected these newest eligible stable additions:

| Source | Version | Official publication (UTC) |
| --- | --- | --- |
| [ajv](https://registry.npmjs.org/ajv) | 8.20.0 | 2026-04-24T15:22:16.529Z |
| [axe-core](https://registry.npmjs.org/axe-core) | 4.14.0 | 2026-10-05T17:43:36.099Z |
| [playwright](https://registry.npmjs.org/playwright) | 1.64.1 | 2026-10-14T11:54:49.998Z |

The unchanged 1440-minute cutoff at selection was 2026-10-05T22:26:41Z. Frozen installation
verified their complete closure under the unchanged release-age, provenance and build policy.
The existing Wrangler/Sharp remediation and other tool pins are retained exactly.
Official Actions release and tag-ref endpoints confirmed the pinned commit identities for
checkout v7.0.1, setup-node v7.0.0, upload-artifact v7.0.1 and download-artifact v8.0.1.

Run `pnpm format` first: it applies Biome's formatting and safe fixes, which `pnpm check` only verifies. Then run the complete local gate on one frozen candidate in this order:

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm test
pnpm run test:db
pnpm run test:runtime
pnpm run verify:docs
pnpm run infra:validate
pnpm run verify:supply-chain
```

These are account-independent implementation checks. Final Objective acceptance separately
requires actual exact-candidate CI logs/artifacts proving license enforcement, SBOM,
vulnerability/tree-secret scanning, generated validated evidence and the installed real
browser journey, plus verified external independent focused review. Owner setup (issue 1),
the authenticated path on the validation deployment and full Wave 0 exit (issue 2) remain pending.

## W0-010 local bootstrap and qualification

The command list starts with `pnpm install --frozen-lockfile --ignore-scripts`.
Use `node scripts/bootstrap.mjs /absolute/owned/evidence-directory` on Linux. It verifies
Node 24.21.0, pnpm 12.9.1, Corepack, Python 3, Git/Git LFS, curl, OpenTofu 1.13.1 and every
PostgreSQL executable, including actual `pg_dump`/`pg_restore` 18.6. Schema creation verifies available
and installed pgvector 0.8.7. Git LFS inputs must match their committed pointer size/digest.
No LFS filters, tool prefixes, package-manager policy or cloud configuration are changed.

The shared entrypoint records install, check, offline test, test:db, test:replay, db:verify,
test:runtime, verify:docs, infra:validate and verify:supply-chain through the integrated recorder.
Quality retains `Quality/quality`, credentials-disabled checkout, pinned browser installation
and separate recorded browser invocation. The browser remains outside offline `pnpm test`.

At a clean frozen candidate, run the standalone local entrypoint:

```bash
pnpm run qualify:wave0
```

Without `CI_EVIDENCE_DIR`, it creates an owned evidence directory and runs the existing portable
runtime journey over real restored PostgreSQL history. It records missing bootstrap/disposal,
browser and published CI facts as pending; it never repeats canonical gates or invents receipts.
When actual hydrated LFS inputs are available, it builds two separately owned local clones with
independent frozen script-disabled installs and hydrated read-only LFS copies. Unhydrated pointer
bytes make this build comparison pending, never passed. The evidence directory is printed and
retained for inspection.

The qualification workflow supplies `CI_EVIDENCE_DIR`, actual canonical command receipts and hydrated
LFS inputs. Quality does not run `qualify:wave0`. Qualification records the
real browser journey and builds the complete immutable candidate before qualification, with one
build invocation. In GitHub Actions
the same qualifier requires every canonical command receipt, records a missing bootstrap/disposal
proof as pending, and requires the passing browser command/candidate/tree/log receipt, actual
run/run-attempt/candidate identities and complete Worker/web build inventory. It runs the full
recovery/build comparison and requires both independent inventories to equal that actual CI
build; missing or mismatched receipts, LFS inputs, run identity or build facts fail. Supplied local
receipts are also checked against actual command identities, candidate and log hashes.
It invokes scripts/ci/build.mjs in each source root and compares the complete worker/ and web/
relative-path/digest inventories and build digests exactly. Compiled bytes, README, maps and
secret scanning remain intact. The build producer changes only pinned Wrangler metadata inputs
before production: sourceRoot is relative/empty, and README generation time uses Git's commit time.
The scoped Node loader refuses drift in those exact pinned producer expressions; installed tool
contents and dependencies remain fixed. Qualification removes only its unique source/build owner.

The collector validates exactly one disposition for each literal section 20 item. Current command
receipts establish observed local behavior; historical commands do not establish acceptance.
Unverified prior capability acceptance/boundary applicability remains a named pending fact.
Native local runtime-loss evidence is collected separately by the genuine pinned Workers
journey. Actual missed/duplicate/reordered Queue/webhook effects, owner setup (issue 1), and
full Wave 0 (issue 2) remain pending.

Before integration, an operator-appointed independent reviewer must examine the exact collected
commit/tree for backup/restore ownership, PostgreSQL persisted-state authority and evidence/
credential handling. The worker never creates this external acceptance fact. Missing review is
needs-human; negative review refuses integration. Later phase review cannot substitute. Final
Objective review verifies fresh exact published-head Quality/browser/artifact facts and compares
the exact candidate CI build manifest wherever its source/build contract applies. The required
quality check blocks integration; a local manifest does not waive these obligations. Disposal,
long-run and reproduction facts come from a qualification workflow run at the frozen candidate,
not from per-PR Quality.

The authentication composition packet is account-independent preparation. Controlled local rows
exercise stored-session and authority readers only. Enrollment/World-participation handoff, hosted
configuration, authenticated qualification on the validation deployment and full Wave 0 qualification
remain pending until an authorized bounded enrollment/provisioning path declares grants/privacy, or the
planned provisioning path exists.
Before integration, the operator must supply a passing independent review of the exact collected
commit/tree covering every changed credential, authority and schema boundary. Missing review prevents
integration; a negative review refuses integration. Final Objective review also requires fresh protected
Quality evidence with applicable browser and artifact facts. Local commands establish no hosted execution.

The qualifier records a separate native recovery command through existing `test:runtime`
discovery, alongside the delivered portable restored-history proof. See [runtime.md](runtime.md)
and [database.md](database.md) for its storage-loss, complete authority-comparison and loopback
transport boundaries. Receipt production requires a clean frozen commit/tree; an uncommitted
implementation checkout can run behavior checks but cannot claim candidate-bound qualification.
Native local evidence never supplies external review, published CI or hosted acceptance facts.

When those whole-Objective facts remain unavailable, retain their pending dispositions and ask:
"Which retained, authenticated, candidate-bound receipts satisfy each still-pending whole-Objective criterion, including real missed/duplicate Queue or webhook effects, approved owner setup and enrollment/World-grant/privacy handoff, protected validation deployment, authenticated correlation on the validation deployment and the complete Wave 0 evidence manifest?"
