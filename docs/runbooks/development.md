# Development reference

## Tools

| Tool | Version | Needed for |
| --- | --- | --- |
| Node | 26.15.0 | Everything (`mise.toml`, `package.json` `engines`) |
| pnpm | 12.31.0 | Everything (`packageManager`, through Corepack) |
| PostgreSQL with pgvector | PostgreSQL 18 (any minor release) with pgvector 1.0.x or 0.8.6+, on `PATH` | `test:db`, `test:runtime`, `db:verify`, `dev:world`; see [database.md](database.md) |
| Python 3 | any | `verify:docs` |
| Git and Git LFS | any | LFS inputs of the checks |
| OpenTofu | 1.13.1, on `PATH` | `infra:validate`, `infra:plan` |
| Wrangler | root dev dependency | Installed by `pnpm install` |

- Optional mise pins Node and pnpm.
- On Ubuntu 26.04, CI’s `scripts/ci/toolchain.sh` installs PostgreSQL, pgvector, OpenTofu and its provider mirror. `--check` only verifies.
- `node scripts/bootstrap.mjs` checks every pin ([Local qualification](#local-qualification)).
- Verify and install in a clean checkout:

  ```bash
  command -v node >/dev/null || { echo 'Node.js 26.15.0 LTS is required (nodejs.org or mise).' >&2; exit 1; }
  node -e "if (process.versions.node !== '26.15.0') { console.error('Node.js 26.15.0 LTS is required; found ' + process.version); process.exit(1) }"
  command -v corepack >/dev/null || { echo 'Corepack is required.' >&2; exit 1; }
  command -v python3 >/dev/null || { echo 'Python 3 is required for verify:docs.' >&2; exit 1; }
  command -v git >/dev/null || { echo 'Git is required.' >&2; exit 1; }
  command -v git-lfs >/dev/null || { echo 'Git LFS is required (git-lfs.com).' >&2; exit 1; }
  corepack enable
  pnpm --version | grep -qx '12.31.0' || { echo 'pnpm 12.31.0 is required (packageManager in package.json).' >&2; exit 1; }
  pnpm install --frozen-lockfile --ignore-scripts
  ```

- After moving or removing a worktree, rebuild launchers with
  `pnpm -r install --frozen-lockfile --ignore-scripts --force && pnpm exec biome --version`.
  If hoisted links still point to a deleted checkout, move `node_modules/.pnpm/node_modules` and
  `node_modules/.modules.yaml` aside together and repeat the command. pnpm can otherwise reuse broken links.
- If an install script not approved under `allowBuilds` runs, stop and report it to the maintainer ([Dependency install scripts](#dependency-install-scripts)).
- Install separately in each comparison worktree. Sharing `node_modules` can leave links under
  `node_modules/.pnpm/node_modules` pointing to a deleted checkout, even after `--force`.
  If that happens, move `node_modules/.pnpm` and `node_modules/.modules.yaml` to a temporary
  directory outside the checkout and rerun `pnpm install --frozen-lockfile --ignore-scripts`.

## Acceptance commands

Keep CI and local acceptance identical. Never edit root `package.json` scripts `check`, `test`, `test:db`, `test:runtime` or `verify:docs`.

Apply Biome’s safe fixes and formatting with `pnpm format` (`pnpm check` only verifies). Then run in order on one frozen candidate:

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

`test:runtime` runs nightly in Qualification; do not run it before pushing. `verify:supply-chain` needs the npm registry.

### Adding a check

Extend what the canonical scripts already run:

- `scripts/check-boundaries.mjs` (run by `pnpm check`): repository-wide rules, including the test budget of [testing.md](testing.md) and the retention registry `db/retention.json` of [design-checklist.md](design-checklist.md). Every table with a BEFORE DELETE or TRUNCATE trigger needs a registry entry.
- `scripts/check-determinism.mjs`: the determinism boundary (below).
- `scripts/check-script-test-files.mjs`: every test file a `package.json` script names must exist.
- A package's `check` and `test` scripts in its `package.json`; Turbo discovers them.
- `vitest.workspace.ts` and `turbo.json`, for test discovery and task inputs. `pnpm check` names a missing `turbo.json` input ([Reused results](testing.md#reused-results)).

### Determinism boundary

`scripts/check-determinism.mjs` checks `packages/{domain,kernel,world-pack-sdk,simulator}/src`. TypeScript resolves aliases, destructuring and literal keys, ignoring types and shadowed globals. Forbidden references include clocks (`Date`, `performance`, `Temporal`), entropy (`crypto`, `Math.random`), environment (`process`, `Intl`, locale methods), timers, I/O (`fetch`, `console`, storage, workers), `globalThis`, `eval`, `Function`, `WeakRef`, `FinalizationRegistry`, dynamic `import()`, `import.meta` and Node built-in imports. No suppression comments. Exceptions require reviewed script entries with reasons. Fixtures live in `packages/kernel/test/negative-boundaries/`.

### Other commands

| Command | What it does |
| --- | --- |
| `pnpm test:long-run` | Long-horizon simulations in `*.long-run.test.ts` (one-year runs, full Node/workerd differential). Each package's `vitest.long-run.config.ts` includes them and `vitest.config.ts` excludes them; `pnpm test` keeps short variants. |
| `pnpm run goldens:regenerate` | Replays, side by side, each golden whose pack, scenario, reference or simulation code changed since it was proven, and rewrites differing references; exits 0 only if they then pass. Year-long scenarios are excluded from both replay passes. Full outputs stay in `.scenario-outputs/worlds/<dir>/` ([pack conformance](../../packages/simulator/docs/conformance.md#golden-review-workflow)). |
| `pnpm run record:scene-messages` | Records the native runtime's scene frames into `packages/client/test/fixtures/scene-messages.json`, which `recorded-scene.journey.contract.test.ts` replays. Needs PostgreSQL. Rerun when the scene protocol changes; never edit the fixture by hand. |
| `pnpm dev:world` | Runs a local world ([Local world](#local-world)). |

Focused subsets of canonical suites:

- Runtime: `test:runtime:interleaving`, `test:runtime:alarms`, `test:runtime:queues`, `test:runtime:workflows`, `test:runtime:recovery`, `verify:runtime-scenario-parity`. `pnpm check` runs `scripts/check-runtime-commands.mjs` against `scripts/ci/wave3-runtime-commands.json`, rejecting missing scripts, empty suites and duplicate file assignments.
- Projection and realtime: `test:projection`, `test:realtime`, `test:realtime:load`.
- Conversations, models, capabilities and MCP: `test:conversations`, `test:cognition:fibers`, `test:model-gateway`, `test:capabilities`, `test:mcp`, `test:channels`, `test:security:mcp`, whose files `scripts/ci/qualify-wave5-scenarios.json` lists.

`test:db` runs the runtime `*.postgres.test.ts` files `scripts/database/test.mjs` names. A bare `test:runtime` excludes exactly those files. A run naming its files excludes nothing.

### Qualification commands

| Command | Writes |
| --- | --- |
| `pnpm run qualify:wave0` | Wave 0 evidence ([Local qualification](#local-qualification)). |
| `pnpm run qualify:wave1:long-runs [<dir>] [--concurrency <n>]` | `wave1-long-runs.json`: 30-day and one-year runs on Node and workerd. Only 30-day runs compare against committed recordings. Both horizons must pass invariants and small-step versus aggregate checks. Node and workerd bundles must be byte-identical; each run's wall time and peak memory must stay within `WAVE1_LONG_RUN_BUDGETS` (`scripts/ci/qualify-wave1-long-runs.mjs`). |
| `pnpm run qualify:wave1 [--qualification <dir>] [--long-runs <dir>] [--out <dir>]` | `wave1-evidence-manifest.json`; exit items: `scripts/ci/wave1-exit-checklist.json`. |
| `pnpm run qualify:wave2 [--qualification <dir>] [--wave2 <dir>] [--out <dir>]` | `wave2-evidence-manifest.json`; exit items: `scripts/ci/wave2-exit-checklist.json`. `test:db` and `test:long-run` write its inputs only when `CLOCKGROVE_WAVE2_EVIDENCE` names a directory. |
| `pnpm run qualify:wave3:load-curves [<dir>]` | `wave3-load-curves.json`: the runtime load fixture alone, with a 10-minute wall-time bound ([runtime.md](runtime.md#runtime-budgets-and-load-curves)). |
| `pnpm run qualify:wave3 [--qualification <dir>] [--load-curves <dir>] [--out <dir>]` | `wave3-evidence-manifest.json`; exit items: `scripts/ci/wave3-exit-checklist.json`. |
| `pnpm run qualify:wave5 [--out <dir>] [--hosted-evidence <dir>]...` | `wave5-manifest.json`, default `.qualification/wave5-<ms>/`. Runs `scripts/ci/qualify-wave5-scenarios.json` suites and `test:db` on worlds/fixture with live switches and provider keys cleared. |
| `pnpm qualify:wave8:local [--out <dir>]` | Clean HEAD, fresh output. Nightly archives `wave8-local-evidence/wave8-manifest.json`. Dispatch `qualify:wave8:start:staging`, redeploy that HEAD, then dispatch `qualify:wave8:staging`. Hosted checks stay pending without paired artifacts (`--hosted-start-evidence <start-dir> --hosted-evidence <finish-dir>`). Invalid pairs fail. |

Downstream, `clockgrove/raccoon-world` owns `test:visual`, `test:e2e:demo` and `test:world-pack:green-lake`. Pin the manifest’s commit for demo qualification.

Validation recomputes each exit disposition and rejects unsupported claims.

### Wave 5 on staging

Approve each dispatch (#1344).

1. During `qualify:wave5:start:staging`, redeploy the same commit at “Wave 5 ready for redeploy” with the socket open.
2. After success, `qualify:wave5:staging` checks the PostgreSQL checkpoint and beacon.master conversation. Both require passing `--hosted-evidence`.

Locally (unset `CLOCKGROVE_CLOUD_ENVIRONMENT`, pass `--out <dir>`), both report `hosted only` and exit 1.

The rubric pilot spends Gateway credits and can change staging. Its scored records hold private dialogue, so a hosted run stores them only in private `clockgrove/internal`. Set staging secret `PILOT_EVIDENCE_TOKEN` to a fine-grained token with Contents read and write on `clockgrove/internal` and nothing else.

```sh
gh workflow run qualification.yml --ref main -f hosted=qualify:wave5:pilot:staging
```

The run keeps only `pilot/summary.json` (digests, and the `stored` folder under `clockgrove/internal/evidence/rubric-pilot/<commit>/`). To check the evidence, download the three `scored-<n>.json` files from that folder, then run `pnpm run qualify:wave5` on the deployed commit with one `--pilot-evidence` per file. Check digests against the summary, then delete the copies.

### CI

| Workflow | When | What |
| --- | --- | --- |
| Quality (`.github/workflows/quality.yml`, required check `quality`) | PRs, queue, main pushes; dispatch [cuts a candidate](release.md#release-candidates) | Shares `checks`, `tests`, `tests-simulator`, `tests-toolchain`, `runtime`, `runtime-2`, `runtime-3`, `database` run `node scripts/ci/change-checks.mjs run <share> <base>`. A candidate swaps `runtime` for `build`, recording receipts (`node scripts/bootstrap.mjs <dir> --only <names>`) into an evidence manifest. `quality` requires every share. |
| Qualification (`.github/workflows/qualification.yml`) | Daily 10:17 UTC, half-hourly repair checks and dispatch (`only`: one job, partial; `hosted`: one staging command); never required | Canonical commands, distributed long-run suites, `qualify:wave0`, Wave 1 long runs, Wave 3 load curves, Wave 8 local qualification and advisory scan. Evidence retained 90 days. |
| REUSE (`.github/workflows/reuse.yml`) | PRs, merge queue, main | `reuse lint`. |

- Quality runs affected packages and edited runtime database and tier 1 files. See [test tiers](testing.md#test-tiers).
- Only `templates/game-target/` launches a browser in Quality: its tier 0 side-on journey, per PR. Qualification's nightly `game-target-replay` runs `replay:quest`. Local runs reuse `~/.cache/ms-playwright`. The browser checker enforces this ([testing.md](testing.md#lasting-tests)).
- Only `pnpm-lock.yaml` or `scripts/supply-chain.mjs` changes trigger `verify:supply-chain`. Infrastructure checks require changes to `infra/`, `tests/infra/`, `tests/cloud/`, deploy workflows or a file their scripts import.
- Candidates allow only `test:runtime` in `extensions.missingCommands`.
- The advisory scan files `advisories` or `advisory-scan-incomplete`, one issue each, then passes.
- Command jobs use `QUALITY_RUNNER` (default `ubuntu-26.04`). Six standard long-run runners share 30 minutes. Rerun all jobs together for same-attempt evidence.
- Nightly runs even on unchanged main. Journey failures use one `tier1-red` alert, others `qualification-red`.
- Release cuts build wave manifests from a dispatched run's retained receipts.

#### Hosted qualification

After staging approval, [Qualification](../../scripts/ci/hosted-qualification.mjs) runs only the dispatched `hosted` script (`qualify:<name>:staging`) on staging’s last successful deploy (checked out from main). Manifests cite `hosted-evidence-<run>-<attempt>` (`out/`, receipt, `hosted-evidence.json`) by run ID and digest.

### Repository checks

- `verify:docs` validates ADRs and checks documentation links. Runbooks are not schema-checked.
- `scripts/check-doc-links.mjs` (in `pnpm check` and `verify:docs`) requires every repository-relative Markdown link and `#anchor` to resolve. External links are never fetched.
- `scripts/check-doc-terms.mjs` (in `pnpm check`) keeps [the words worlds are described in](../world-and-play.md) in one place.
- `.env.example` (operator and tooling names) and `.dev.vars.example` (Worker secret bindings) list every secret name of the catalog `requiredSecrets`, with no values. `local` and `ci` need none. `.env`, `.dev.vars` and their variants are git-ignored. `scripts/check-env-examples.mjs` generates both from the catalog and the secret table of [infrastructure.md](infrastructure.md); `pnpm check` refuses any drift. Run `node scripts/check-env-examples.mjs --write` after a reviewed catalog change.
- `provenance.json` lists every file or directory that is not original Clockgrove work, with source, SPDX licence expression and reason. Add an entry in the change that brings such content in. npm dependencies are not listed; the CycloneDX SBOM covers them. `pnpm check` refuses an entry whose path is missing or that lacks a source, licence or reason.
- `REUSE.toml` gives every file its licence and copyright under [REUSE 3.3](https://reuse.software/spec-3.3/) by path glob; files carry no headers. Licence texts are in `LICENSES/`. Content with a `provenance.json` entry also gets its own `REUSE.toml` annotation, after the broader ones (the last match wins). Run `reuse lint` locally from the `reuse` Python package.
- `pnpm test` runs offline. The `tests/infra/` task is uncached so the secret scan reads the current checkout; other results are cached ([Reused results](testing.md#reused-results)).

### Infrastructure commands

| Command | What it does |
| --- | --- |
| `pnpm run infra:validate` | Offline OpenTofu validation and Wrangler dry-runs for all four environments; no credentials. Offline it needs the provider mirror `scripts/ci/toolchain.sh opentofu-providers` fills. Run it after infrastructure or runtime entry changes. |
| `pnpm infra:plan <environment> [--world <dir>]` | Read-only plan; never applies. `local` and `ci` plan offline and must be empty. |
| `pnpm test:cloud [environment] [--world <dir>]` | Default `staging`. Checks the plan is reproducible with no pending change; on a hosted environment, probes the deployed origin. |
| `pnpm infra:state <command> <environment> --world <dir>` | Reports or clears a hosted environment's state lock, lists or restores state backups. |

Details are in [infrastructure.md](infrastructure.md).

## Workspace layout

- List every new workspace package in `pnpm-workspace.yaml`. Unlisted packages are not installed or checked.
- Give every new app its own `.gitignore` for `node_modules/`, `dist/` and `.turbo/`. The root `.gitignore` covers only `packages/*`.

## Dependency install scripts

- pnpm 12 refuses install scripts not approved under `allowBuilds` in `pnpm-workspace.yaml`; install fails with `ERR_PNPM_IGNORED_BUILDS`. `onlyBuiltDependencies` is ignored.
- Approved: `esbuild`, `workerd`. `core-js-pure` is declared `false`.
- Approving a build is a maintainer decision, made on `main` before the work that needs it.

## Dependency policy

- Pin exact versions in `package.json`. Choose the newest stable release older than pnpm's built-in 1440-minute `minimumReleaseAge`. Only `@clockgrove/*` is exempt.
- Add a dependency with `pnpm add --ignore-scripts`, then confirm its closure declares no install script.
- `pnpm-workspace.yaml` `overrides` pin one Zod (`zod@<4.6.7` to 4.6.7) and patched transitive releases for security advisories. Scope each override to its dependent. `dependency-cruiser.config.mjs` pins the domain's Zod path to the `zod` version; update both together.
- TypeScript is installed side by side: `@typescript/native` is `npm:typescript@7.0.2` and owns the sole `tsc`; `typescript` is `npm:@typescript/typescript6@6.0.2` and exposes only `tsc6`. Existing `typescript` imports get the 6.x compiler API. `pnpm check` verifies this layout before the boundary checks.
- PDF text extraction (context ingestion, #545) uses `unpdf` (MIT; bundles Mozilla pdf.js, Apache-2.0), pinned exactly in `apps/runtime`: built for Workers, no native binary or install script. Its version is recorded on every chunk (`apps/runtime/src/ingestion-pdf.ts`); raise both together.
- Node-side Vitest configurations of `apps/runtime` alias `agents` to `test/cloudflare-native-fake.ts`, because only workerd runs the owners.

## Supply chain and contract drift

`pnpm run verify:supply-chain` (`scripts/supply-chain.mjs`) runs in CI, not in offline agent or Pendulum validation; do not list it as a Work Item validation command. `CLOCKGROVE_SUPPLY_CHAIN_SCOPE` is `all` (default), `licenses` (no advisories) or `advisories`. It:

- enforces the licence allowlist;
- writes a CycloneDX SBOM of the full lockfile;
- checks npm's bulk advisory endpoint;
- scans the repository for secrets (`tests/infra/secrets.test.mjs` proves the scanner on the tree, the index and untracked files).

Exceptions live in `scripts/supply-chain.mjs`, keyed by exact `name@version`:

- `acceptedAdvisories`: a GHSA id, reason, evidence link and `until` date. Another version, advisory or a day past `until` fails again.
- `verifiedLicenses`: for a package with no registry licence, naming the upstream licence file it was verified from.

An `OR` licence passes when any alternative is allowed. A transient registry failure is retried, up to 5 attempts in all, then reported as `registry unavailable`, not as a licence failure.

Contract drift: `node scripts/contract-drift.mjs`, part of `pnpm check`, compares the checkout, uncommitted files included, with its [base commit](testing.md#budget-checked-by-pnpm-check). It prints the contract version and names each contract added, changed or removed. Drift is measured on parsed syntax; formatting, comments and import order do not count. No hash is committed and nothing is regenerated.

- A changed scene protocol source or successor vocabulary is refused while `docs/protocols/scene-protocol.md` is unchanged.
- Without a base commit the check fails: fetch `origin/main` or set `CONTRACT_BASE_COMMIT`.

## Runtime composition

- `apps/runtime/src/cloudflare-entry.ts` (`@clockgrove/runtime/cloudflare`) exports the default handler, Durable Object and Workflow classes and `runtimeBindingManifest`, declaring every binding and queue-name variable once.
- `scripts/check-boundaries.mjs` excludes Cloudflare types from portable `apps/runtime/src/owners.ts`, `worker.ts` and packages.
- `injectRuntimeComposition` overrides only local and test composition. Hyperdrive reads canonical journal and state.
- World reactions durably verify committed batches. Cognitive-indexing and external-effects consumers refuse.
- The post-commit notifier and scheduled handler sweep dispatch via `WORLD_REACTIONS_QUEUE`. The notifier hints subscribed actors ([proactive activation](../protocols/conversation-fibers.md#proactive-activation)).
- The scheduled handler sweeps snapshots (verification replay then snapshot) using `composeArtifactStore` over `ARTIFACTS_BUCKET` without a keyring.
- [Scene admission and bounded delivery](../protocols/realtime-projection.md#bounded-native-delivery-and-recovery) work locally.
- Logical request IDs default to decoded command IDs. Reuse `x-correlation-id` only for byte-identical retries. Otherwise assign a fresh ID.
- Clients distinguish gateway refusals by status (401 authentication, 403 authorization, 409 other conflicts).

## Local world

`pnpm dev:world` (`scripts/dev-world.mjs`) or [`clockgrove world dev --pack pack`](../../packages/world-toolchain/docs/distribution.md#local-play) runs one local world. Clients connect through [`@clockgrove/client`](../../packages/client/README.md). It requires [PostgreSQL and pgvector](#tools), without cloud credentials or model keys. It runs:

- a local PostgreSQL cluster, created from the `db/schema` baseline;
- one pack's world at its seed: `--pack <directory>`, default `worlds/fixture/reference` (`clockgrove.fixture-hall`);
- the production Worker in workerd (Miniflare) on `127.0.0.1:<port>`, with the pack's `runtime.json` as its model and approver bindings. The composition is `apps/runtime/local/world.ts`. Its entry, `apps/runtime/local/world-entry.ts`, adds the remote MCP installation operator, governed research over it, and the `local-external-effects` queue that runs actors' tool calls;
- a deterministic MCP server for that operator, `apps/runtime/local/mcp-fixture.ts`.

Pass `--media-file style.json` for [a look and its base64 files](../../packages/world-toolchain/docs/distribution.md#pictures-in-the-worlds-style).

Add `--environment staging` to try the pack’s deployment judges, personal-details policy, bringing limits and media locally. See [local play](../../packages/world-toolchain/docs/distribution.md#local-play) for the file location and spending cap.

It serves the runtime's HTTP routes and the scene socket only. `worlds/playground` is a neutral pack: `pnpm dev:world --pack worlds/playground`.

```text
pnpm dev:world [--ephemeral] [--pack <pack-directory>] [--environment <name>] [--seed <text>] [--port <port>] [--hours <hours>] [--spend-cap <dollars>] [--media-file <file>] [--referee-script <file>] [--scenario <name>] [--client-origin <origin>]... [--safety-rule <name>]... [--grant-player-move-object]
```

| Option | Effect |
| --- | --- |
| `--ephemeral` | Start fresh and discard the session on exit. |
| `--seed <text>` | Reseeds every random stream the pack declares ([random streams](../../packages/kernel/docs/random-streams.md)). Reproducible per pack and seed. Defaults to pack seeds. |
| `--port <port>` | Loopback port, default 8787. `0` picks a free one. |
| `--spend-cap <dollars>` | Required with the selected gateway key (`VERCEL_AI_GATEWAY_API_KEY` or `OPENROUTER_API_KEY`). See [session spend](../../packages/world-toolchain/docs/distribution.md#session-spend). |
| `--referee-script <file>` | Uses [recorded rulings](../../packages/world-toolchain/docs/distribution.md#local-play) without a key. Client tests pass the same JSON object as `runLocalWorld`’s `refereeScript` option. |
| `--hours <hours>` | Run and credential lifetime, default 4, at most 596. |
| `--scenario <name>` | Starts in `<pack>/local-scenarios/<name>.json`, reached through ordinary requests before the ready line. An unknown name exits 2 and lists the scenarios ([runtime runbook](runtime.md#local-world-scenarios)). |
| `--requests-per-minute <count>` | Requests each caller may make a minute: 60 by default, as a new hosted world, at most 10000. Raise it for a program that relays many players. |
| `--client-origin <origin>` | An exact browser origin, such as `http://localhost:5173`, allowed to read answers through CORS (`CLIENT_ORIGINS`). Repeatable. Native clients need none. Anything but an exact origin exits 2. |
| `--grant-player-move-object` | Grants `player` `runtime:world-move-object` across spaces for this run. |
| `--safety-rule <name>` | Enables a safety rule (`SAFETY_RULES`), such as `adults-only-free-text-chat`. Repeatable; an unknown name exits 2 ([runtime runbook](runtime.md#trusted-token-issuers)). The owner token carries `age_verified` true and the player token does not, so the player is refused naming `ageVerified`. |

**Ready line.** Once listening, the command writes one JSON line to stdout and all logs to stderr.

```json
{"event":"clockgrove.world.ready","version":1,"origin":"http://127.0.0.1:8787","scene":"ws://127.0.0.1:8787/v1/projection","scope":{"tenantId":"…","worldId":"…","timelineId":"…","spaceId":"fixture.neighborhood"},"spaces":["fixture.neighborhood","fixture.zz-household-store"],"pack":{"id":"clockgrove.fixture-hall","version":"1.7.0","contentHash":"…"},"seed":null,"scenario":null,"clock":{"running":false,"advance":"http://127.0.0.1:8787/v1/runtime/clock/advance"},"owner":{"principalId":"principal-runtime","credential":"…"},"player":{"principalId":"principal-player","credential":"…"},"mcp":{"anonymous":"https://mcp.fixture.clockgrove.test/anonymous","static":{"url":"https://mcp.fixture.clockgrove.test/static","token":"local-mcp-fixture-token"},"oauth":{"url":"https://mcp.fixture.clockgrove.test/oauth","issuer":"https://mcp.fixture.clockgrove.test/issuer"}}}
```

| Field | Meaning |
| --- | --- |
| `origin`, `scene` | Origin for `sceneSocket` and `WorldClient`, and scene socket URL. |
| `scope`, `spaces` | World and first space, plus all world spaces. |
| `pack` | Pack ID, version and provisioned artifact hash. Changing the seed changes the hash through the seeded streams. |
| `owner.credential` | `runtime:world-observe`, `-inspect`, `-command`, `-clock`, `-operate`, `-repair`, `-purchase` and `runtime:mcp-install`, with `public_scene`, `operator_evidence` and `conversation`. Not `runtime:world-author`. |
| `player.credential` | `runtime:world-observe` and `runtime:world-command`, with `public_scene` and `conversation`. |
| `scenario` | `--scenario` name or `null`. Readiness follows all scenario responses. |
| `clock` | The world's [time](../world-and-play.md#time) starts paused. `POST` `advance` with the owner credential, the `scope` and `spanMs` (or an absolute `throughMs`, safe to repeat) to move that one space forward ([local world clock](runtime.md#local-world-clock)). |
| `mcp` | Fixed local MCP endpoints. |

Built-in test issuer bearer tokens last `--hours`: owner/player cover every space; [showcase-only author/guide](../adr/2026-12-13-local-product-eval-identities.md) cover its first space. Keep tokens secret.

**Remote MCP installation.** The owner lists, installs, reviews and revokes remote MCP servers through `POST /v1/runtime/mcp/<action>` ([local operator lifecycle](runtime.md#local-operator-lifecycle)).

- Capacity is 8 installations. Credentials live in the isolated `clockgrove_mcp_secrets` connection.
- The network reaches only the in-process server at `https://mcp.fixture.clockgrove.test`. Any other host is refused `private_or_unresolved_target`.
- The server offers one tool, `lookup`, at `/anonymous` (no credential), `/static` (bearer `local-mcp-fixture-token`) and `/oauth`.
- For OAuth, `oauth-begin` answers an `authorizationUrl` no browser can open. Finish with `oauth-callback` carrying that URL's `state`, the fixture `issuer` as `iss`, and any `code`.

**Stopping.** Ctrl-C, SIGTERM or SIGHUP stops the server. Restart with the same options to continue from the ready line’s `saveDirectory`. See [local saves](../../packages/world-toolchain/docs/distribution.md#local-play).

**Testing wall time.** To cross an away threshold or a running game's deadline, use the
[owner wall-clock call](../../packages/world-toolchain/README.md#run-a-local-world).
It moves all spaces in the session and leaves paused simulation time paused.

**Client tests.** Run `node <checkout>/scripts/dev-world.mjs --ephemeral --port 0` directly. `pnpm` adds a stdout header and may swallow SIGTERM. Set `--seed` for repeatability. Parse stdout’s first line with `JSON.parse`, connect with `@clockgrove/client`, then send SIGTERM and await exit 0. See `apps/runtime/test/dev-world.journey.postgres.test.ts` (`test:db`).

## World evidence for debuggers and agents

A world debugger is a client's view. The engine serves its evidence to the owner's credential:

| Evidence | Route |
| --- | --- |
| Runtime state | `runtime-state` (`runtime:world-inspect`, `operator_evidence`) |
| Journal | `/v1/runtime/journal` ([observation protocol](../protocols/living-yard-observation.md)) |
| Recorded Why | `/v1/runtime/why` |
| Runs | `/v1/runtime/runs/search`, `/v1/runtime/runs/inspect` |
| Entities | `/v1/runtime/entity` |
| Usage | `/v1/runtime/usage/query` ([usage protocol](../protocols/usage.md)) |

A pack's checks are `clockgrove pack build` and `pack test` ([CLI](../../packages/simulator/docs/cli.md#pack-commands)).

A coding agent reads the same evidence through a deployed world's first-party MCP endpoint, `https://<your-origin>/mcp` ([world MCP](../protocols/mcp/world-tools.md), [setup](runtime.md#first-party-world-mcp-connection)). It passes an owner token from one of the world's [trusted issuers](runtime.md#trusted-token-issuers), obtained from the game's own sign-in; the engine issues none. Each exchange reads under the owner's current grants. `pnpm dev:world` relays no MCP.

- **Claude Code:** `claude mcp add --transport http clockgrove https://<your-origin>/mcp --header "Authorization: Bearer <token>"`.
- **Codex:** in `~/.codex/config.toml` add `[mcp_servers.clockgrove]` with `url = "https://<your-origin>/mcp"` and `bearer_token_env_var = "CLOCKGROVE_MCP_TOKEN"`; start Codex with that variable set.
- **Copilot (VS Code agent mode):** in `.vscode/mcp.json` add `"clockgrove": { "type": "http", "url": "https://<your-origin>/mcp", "headers": { "Authorization": "Bearer ${input:clockgrove-mcp-token}" } }` with a `promptString` input `clockgrove-mcp-token` (`"password": true`).

Never commit a token. The read tools are `world_status`, `entity_inspect`, `world_journal`, `event_why`, `command_receipt`, `run_search`, `model_call_search` and `run_receipt`. Pack checks are not an MCP tool; the agent runs `clockgrove pack test`.

## Trusted issuers

- The runtime signs no one in. A world's deployment settings name the token issuers it trusts; every request and scene connection carries a token from one ([runtime runbook](runtime.md#trusted-token-issuers)).
- `apps/runtime/src/trusted-issuers.ts` composes the issuer port: `jose` verifies signature, issuer, audience and expiry, refuses unsigned tokens and fetches OIDC keys. jose types stay in that file; only `VerifiedToken` and an opaque `ExternalIdentityId` go inward.
- Default composition reads `TRUSTED_ISSUERS`, the optional secret `TRUSTED_ISSUER_KEYS`, `MANAGEMENT_DATABASE_URL` (`clockgrove_management_reader`) for identity linking over direct PostgreSQL. Hyperdrive carries `clockgrove_runtime` traffic, including guest admission, caller checks and directory reads.
- Missing or invalid settings trust no issuer: every request gets 401 before routing, even with an injected test provider.
- Identity links, keyed by (issuer, subject), live in `clockgrove_management` (`db/schema/02_authority.sql`); world membership in `clockgrove.world_memberships` (`db/schema/01_tenancy.sql`). Runtime checks one issuer and subject through `clockgrove.check_caller` ([database.md](database.md)). Linking an identity provisions nothing.
- `CLIENT_ORIGINS` (`apps/runtime/src/cors.ts`) is a JSON list of exact browser origins allowed to read answers; anything invalid allows none. Origin never authenticates.
- Tests and `pnpm dev:world` use the built-in test issuer (`apps/runtime/local/test-issuer.ts`): an in-process ES256 key pair, passed as a `test` entry in `TRUSTED_ISSUERS`, honoured only when `PROVIDER_ENVIRONMENT` is `local` or `ci`.
- Scene upgrades at `/v1/projection` carry a connection ticket from `POST /v1/connection-tickets` (`apps/runtime/src/connection-tickets.ts`, [runtime runbook](runtime.md#trusted-token-issuers)). `RUNTIME_SIGNING_SECRET` (at least 32 characters) signs tickets and the internal scene join assertion; nothing else holds it.
- The engine has no sign-in, session, cookie, OAuth authorization server or consent screen. The only OAuth callback is the outbound MCP installation's. `scripts/check-boundaries.mjs` refuses any `better-auth` import.

## Local qualification

`node scripts/bootstrap.mjs /absolute/owned/evidence-directory` (Linux) verifies every tool pin, curl, the PostgreSQL executables (including `pg_dump` and `pg_restore` major 18) and that Git LFS inputs match their pointers. It changes no configuration. It then runs and records the canonical commands plus test:replay, db:verify, infra:validate and verify:supply-chain.

At a clean, committed candidate, run:

```bash
pnpm run qualify:wave0
```

- Without `CI_EVIDENCE_DIR`, it creates and prints an owned evidence directory and runs the portable runtime journey over restored PostgreSQL history. Missing bootstrap, disposal and CI facts stay pending; it never reruns canonical gates or invents receipts.
- With hydrated LFS inputs, it builds two separate local clones with frozen, script-disabled installs and compares their build inventories exactly. Unhydrated pointers leave the comparison pending.
- In GitHub Actions it requires every canonical receipt, the run and candidate identities and the full build inventory; both clone builds must equal the CI build.
- Local receipts cover the local checks. See [Freezing Wave 0](wave0-evidence.md) for the staging evidence and review that settle the exit checklist.
