# Pack conformance

One shared suite, `packages/simulator/test/conformance/`, runs under `pnpm test` and proves every
committed world pack. Packs are data under `worlds/`. The suite is not a production loader; the
`clockgrove pack` commands ([CLI](cli.md)) read the same layout byte-exact.

Per pull request every pack gets every check, but scenario replay is cut: the small fixture pack
(`SMALL_PACKS`) runs every scenario in Node and workerd, and each other pack runs a fixed set in Node
that covers every scenario step kind (`PR_SCENARIOS` in `conformance.test.ts`). The nightly
`conformance.long-run.test.ts` replays every scenario of those packs in Node, one test per scenario,
and a fixed set in workerd (`WORKERD_SCENARIOS`) that covers every scenario step kind, against the
same references. Long-horizon Node/workerd identity is proven by the Wave 1 long runs
(`pnpm run qualify:wave1:long-runs`), not by replaying every scenario in workerd.
`pnpm run goldens:regenerate` runs every scenario in Node.

## External worlds from a pinned checkout

An external world consumes a Clockgrove source checkout at an exact commit; no npm publishing
is required. Use the Node and pnpm versions pinned in that checkout's `mise.toml` and
`package.json`. Install its locked dependencies with lifecycle scripts disabled:

```sh
git clone https://github.com/clockgrove/clockgrove.git clockgrove
git -C clockgrove checkout <full-clockgrove-commit>
pnpm --dir clockgrove install --frozen-lockfile --ignore-scripts
```

Keep this checkout separate from the world repository. From the world repository, invoke the
checkout's conformance entry point with the world's pack and asset-manifest directories:

```sh
node ../clockgrove/scripts/check-world-pack.mjs \
  --pack worlds/sample --assets assets/manifests
```

Both options are required exactly once; paths are absolute or relative to the caller's working
directory. For a pack without presentation metadata, pass an existing empty asset-manifest
directory. The command never discovers or tests Clockgrove's committed packs. It reads the selected
pack in the layout below and reuses the shared validation/build, reproducibility, immutability,
genesis, contract coverage, presentation binding and scenario/golden-layout checks. Every selected
scenario runs in Node and actual workerd, including parity, assertions, references, rule intents and
runtime observations. Presentation manifests resolve under the explicit `--assets` directory.
Engine-source neutrality remains a platform repository check; external world source is allowed
to contain its own identities.

Successful runs print the existing `conformance-run` observation lines followed by
`{"status":"ok","reports":[...]}`. Exit code 0 means all checks passed, 1 means a conformance
failure, 2 means invalid arguments or a directory option that is missing or not a directory,
and 70 means an unexpected internal error. Failures print their diagnostic to stderr. A missing
manifest in an existing pack directory is a `load-pack` conformance failure. Reference mismatches
use the same review workflow below; committed references are never rewritten.
Only a reference mismatch (or a missing reference) writes into the pack directory, as before:
`goldens/<scenario-name>.actual.json`, which the world repository's `.gitignore` should list. The full
outputs kept for review go to the operating system's temporary directory, under
`clockgrove-scenario-outputs/<pack directory name>-<path hash>/<scenario-name>/`, never into the world
repository, so a passing check leaves its tree clean; a failure names the directory.
Temporary Workers resources are disposed on success and failure.

This entry point supports the same dependency-free packs as the shared suite. It does not
run `long-runs/`, publish static assets or start the web shell. CI in an external repository can
install a pinned checkout and invoke this command on every PR without copying the world into
Clockgrove or publishing workspace packages.

## External visual goldens

The same pinned checkout can capture the world's Wave 4 visual matrix without an npm project
or dependencies in the world repository. Install the checkout as above, then provision its
pinned PostgreSQL, pgvector and Playwright Chromium toolchain (see the
[development reference](../../../docs/runbooks/development.md)). Hydrate reviewed world art
before rendering. From the world repository, for example:

```sh
node ../clockgrove/scripts/capture-world.mjs \
  --pack worlds/sample --shell worlds/sample/shell.json \
  --assets assets/reviewed --out tests/visual
```

All four options are required exactly once. Paths resolve from the caller's current directory;
absolute paths also work, so the command can run from any directory. `--assets` is the reviewed
static-asset directory, unlike conformance's asset-manifest directory. Optional `--actor <id>`
and `--object <id>` select the projected entities for the rail captures; otherwise the suite
selects suitable entities from the selected world. The actor must produce recorded Why evidence.
The pack's optional adjacent `runtime.json` supplies its runtime presentation bindings, just as
in the local session. The world is never copied into the platform checkout.

The command invokes the fixture's existing capture suite with the selected pack, shell and assets.
It captures every shared state at 1536×864, 1280×720 and 390×844 on WebGPU and forced WebGL2.
PNG files, hashes and reports are written under `--out` in the world repository; approvals in
that directory's `approved-captures.json` belong to the world too. Capturing never approves an
image. A changed digest requires a new person or explicitly owner-delegated agent approval;
CI must not create approvals. See the [visual golden workflow](../../../tests/visual/README.md)
for the matrix, file layout and review procedure.

Like external conformance, successful capture prints `{"status":"ok","reports":[...]}` after
its progress output. Exit 0 means captures completed, even when approvals remain pending;
1 means capture validation failed, 2 means invalid arguments or invalid input locations,
and 70 means an unexpected internal error. Diagnostics go to stderr. A run stopped by SIGINT,
SIGTERM or SIGHUP removes its database and processes and exits 128 plus the signal number. Capture success is not
approval or whole-wave qualification. Clockgrove's fixture invocation and approvals are unchanged.

## World-repository CI recipe

Keep the full 40-character Clockgrove commit in the world repository's CI configuration as
`CLOCKGROVE_COMMIT`; update it deliberately when upgrading the platform. After CI checks out
the world repository, the following commands install the separate pinned platform and validate
Raccoon World's actual repository layout:

```sh
git clone https://github.com/clockgrove/clockgrove.git ../clockgrove
git -C ../clockgrove checkout --detach "${CLOCKGROVE_COMMIT:?set the pinned platform commit}"
pnpm --dir ../clockgrove install --frozen-lockfile --ignore-scripts
node ../clockgrove/scripts/check-world-pack.mjs \
  --pack worlds/raccoons --assets assets/manifests
```

Provision the pinned Node and pnpm versions before installation, on a runner supported by the
checkout's workerd toolchain. This single check validates the pack, runs every committed scenario
in both runtimes, and compares every reference; a nonzero exit must fail the CI job. For another
world, change only the two world-relative input paths. The world remains the current directory.
The check needs asset manifests, not hydrated art bytes. Rendering needs the reviewed art hydrated
through the world repository's Git LFS setup.

Local verification used Raccoon World commit
`bfb69ada45a0ac549d5fceec5e42add26b7aa33e` against Clockgrove commit
`86a4e14e59dddf2a342a7b6febcf03b4233faeca`: all 24 Node/workerd reports passed.
This is local conformance evidence, not an external CI result. The world maintainer adds the
workflow to that repository and pins the delivered platform commit. For a themed browser build
and a complete local runtime session, use the
[external shell commands](../../../docs/protocols/world-presentation.md#external-local-session).

## Pack directory layout

```text
worlds/<dir>/manifest.json                    the SDK source manifest
worlds/<dir>/resources/<manifest path>        the exact resource bytes
worlds/<dir>/scenarios/<scenario-name>.json   scenario documents ([Scenarios](scenarios.md))
worlds/<dir>/goldens/<scenario-name>.json     the scenario's reference: hashes of the bundle runScenario returns
worlds/<dir>/long-runs/<scenario-name>.json   long-horizon qualification scenarios (not part of the pack)
worlds/<dir>/presentation.json             optional presentation metadata (not part of the pack)
worlds/<dir>/README.md
```

`long-runs/` holds the summarised 30-day and one-year scenario documents that `pnpm run
qualify:wave1:long-runs` runs in the qualification workflow. Neither this suite nor the CLI reads them, they
have no references and they are not in the pack artifact. The full outputs the suite keeps for review are
outside the pack, under the checkout's git-ignored `.scenario-outputs/` (see below).

`manifest.json` and the scenario files use the SDK resource JSON conventions (`encodeResource` /
`decodeResource`: key-sorted JSON, bigints written as `{"$bigint":"n"}`). Resource files are the bytes the
manifest `sha256` values cover, stored under `resources/` at the manifest `path`.

A reference (`packages/simulator/cli/reference.ts`) is JSON with sorted keys and a final newline:

```text
{ kind: "clockgrove.scenario-reference", version: 1,
  size, sha256,                    byte length and SHA-256 of the whole canonical bundle
  bundleHash, pack, artifact,      copied from the bundle
  fields: { <field>: sha256 },     each top-level bundle field except runs
  runs: [{ name, finalStateHash,   each run, in bundle order
           parts: { <part>: sha256 },   each recorded field of the run: events, decisions, finalState, ...
           parity: { events, randomState, schedules, steps: [{ identity, outcome, retryConflict? }] } }] }
```

`parity` holds what the runtime's journal parity (`apps/runtime/test/journal-parity.ts`) compares a
Journal run of the scenario with, so it reads the committed file and makes no kernel run of its own:
`events` is `<count>:<sha256>` of the run's kernel events in order (each without the record's `call`,
`reducer` and `ruleFiringId` and without `attribution.authorityDecisionId`), `randomState` and
`schedules` hash the canonical `randomState.after` and `schedule.remaining`, and each step hashes a
recorded command's identity (step, role, chunk, command ID) and outcome, marking a retry with whether
it was refused as a `revision-conflict`. The bundle's `sha256` covers these values too, so they are
checked whenever the reference is.

A part's hash is the SHA-256 of that field's canonical node as JSON text. A run matches its reference
only when the committed file is byte for byte the reference of its bundle, whose `sha256` covers the whole
bundle, so a reference is as strict as the bundle bytes
were; the field and part hashes only name what differs. The committed packs are
`worlds/fixture/` (`clockgrove.test-world@1.2.0`) and `worlds/fixture/reference/`
(`clockgrove.fixture-hall@1.6.0`).

## Discovery

Every directory recursively under `worlds/` that contains a `manifest.json` is a committed pack. Nothing
else is discovered; there is no registry or configuration. The suite loads the manifest, every file under
`resources/`, every `scenarios/*.json` and every `goldens/*.json` (except `*.actual.json`) byte-exact (copies, never rewritten) and
builds the SDK source `{ manifest, resources, dependencyArtifacts: [] }`; packs with dependencies are not
supported by the suite. When no pack is committed (or `worlds/` is absent) only the engine-neutrality check
runs and the suite passes. A changed file under `worlds/` invalidates the cached Turbo `test` result,
because the task inputs include `$TURBO_ROOT$/worlds/**`; the git-ignored `goldens/*.actual.json` review
copies are excluded from those inputs, and the kept full outputs are outside `worlds/`, so a test run
does not invalidate its own cache.

## Checks

Failures are `pack "<dir>": check "<check>": <detail>`, one line per problem.

| Check | Proves |
| --- | --- |
| `load-pack` | the manifest and scenario files decode as SDK resource JSON |
| `validate-and-build` | `validateWorldPack` and `buildWorldPack` with `createSimulatorPackPorts` succeed |
| `reproducible-build` | building the same source twice and from a reordered copy gives identical artifact references (content, resource-manifest, asset-manifest and migration-set hashes) and identical artifact bytes |
| `artifact-immutability` | the built artifact and bytes record are frozen and cannot be changed by the caller, mutating returned bytes does not affect a later build, and building leaves the loaded source (manifest and resources) unchanged |
| `seed-genesis` | the recorded `expectedSeedProjectionHash` equals the actual seed projection, `seedGenesis` succeeds and `verifyGenesisBundle` verifies the genesis bundle |
| `contract-coverage` | at least one space; a placed mobile subject with needs; a stationary conversational object (a placed actor without needs bound to an `embodied-dialogue` or `interpreted-perspective` capability); a resource holder (a `clockgrove.resource` component); a need (a `clockgrove.needs` component); a scripted memory entry (`kind: "memory"` in a `clockgrove.scripted-cognition` seed); a rule; a capability |
| `scenario-golden-layout` | at least one scenario; every scenario file has exactly one reference and every reference exactly one scenario; no other entries in `scenarios/` or `goldens/` |
| `node-workers-parity` | each scenario runs in Node and in actual workerd and yields byte-identical bundles with equal bundle hashes |
| `workers-runtime` | workerd (Miniflare from the pinned root Wrangler, bundled with `wrangler deploy --dry-run`) starts and answers as `Cloudflare-Workers`; the resolved Wrangler equals the root `package.json` pin |
| `scenario-assertions` | every assertion recorded in the bundle passed |
| `golden-match` | the committed reference is byte for byte the reference of the bundle, so the bundle's SHA-256 is the recorded one |
| `rule-intent-coverage` | at least one of the pack's rules emits an intent in some committed scenario. Coverage means an emitted intent, whatever its firing's disposition: the runner executes it as a command and records the firing `committed`, `refused` or `suppressed` in `rules.firings` ([scenarios](scenarios.md)), and the reference pins that disposition |
| `run-observations` | every run has a runtime identifier, duration and peak memory (or a stated reason for null), next to its bundle hash |
| `presentation-bindings` | when the pack has `presentation.json`, it decodes as `PackPresentation` ([shared contracts](../../../docs/protocols/shared-contracts.md#asset-manifests-and-pack-presentation)), names the pack's id and version, binds only declared actors, and every binding and effect resolves to a decodable `assets/manifests/<assetId>/<family>.json` that depicts that actor (its `semantic.entity`) or, for a shared variant with a null entity, the actor's archetype. When it has `surfaces`, the pack's behaviour policy must declare `surfaces`; every labelled zone must be a zone of the pack and every treatment a channel band of the pack, and the decals must hold every mark (`SURFACE_DECAL_BUDGET_EXCEEDED` when a tier's summed `markCapacity` of the labelled zones whose treatments draw marks there exceeds that tier's budget; [world presentation](../../../docs/protocols/world-presentation.md)). The file is outside the pack source, so `seed-genesis` and `golden-match` prove the state hashes do not depend on it |
| `engine-neutrality` | no engine source under the `contracts`, `domain`, `kernel`, `world-pack-sdk` and `simulator` `src` directories contains, outside comments, an identity declared by a committed pack (its id and the ids of its archetypes, traits, spaces, actors, rules, capabilities, policies, cognitive seeds and assets) or a reference-world name (`raccoon`, `stevie`, `gracie`, `green-lake`, case-insensitive). A comment that mentions one is not a violation |

Both runtimes receive the same committed bytes, decode them with the SDK, build the artifact and call
`runScenario`; only the runtime differs. The suite compares the Node bundle bytes with the Workers
bytes, and the checked bundle with its reference.

## Reviewing a changed reference

References are reviewed artifacts: the suite never writes, rewrites or deletes a committed file under
`worlds/`. Every run keeps its full bundle, in exact canonical bytes, as
`.scenario-outputs/worlds/<dir>/<scenario-name>/<sha256>.json` at the repository root. That directory is git-ignored and holds at most two
outputs per scenario: the one the committed reference records, when it ever ran on this machine, and the
newest other one. On a mismatch, `golden-match` fails with a message that names the scenario and each
differing part: a top-level field such as `assertions`, or a part of a named run such as
`runs[main].events` or `runs[offline].finalState`. The message also names that outputs directory with both
full outputs in it, the expected one and the actual one. The expected output exists only when this
machine ran the scenario on the commit that wrote the reference; otherwise it is reported as not on this
machine (a fresh CI runner always reports it so), and step 1 below says how to have it. The
actual reference is written next to the committed one as `goldens/<scenario-name>.actual.json`.
`*.actual.json` files are git-ignored, are never loaded as references, and are removed by the next run in
which that reference matches. The other tests that compare a run with its reference (the scenario
journeys and the CLI scenario tests) keep the actual output in the same
directory on a mismatch and name it, the scenario and the differing parts the same way. The runtime's
journal parity compares each run of a committed scenario through the Journal with the parity hashes of
its reference; when a run fails, its message names the scenario, the run and each failed check with its
detail, keeps the Journal run's full output in the same directory and names it, with the parts of that
output that differ from the reference, or says that the output matches and the difference is in what the
database holds. Workers and temporary directories are disposed in a `finally`, including
when a check fails.

To review a change that alters scenario outcomes:

1. Before making the change, run `pnpm run goldens:regenerate` once on the commit it starts from. Every
   reference matches there, so it changes nothing, but it runs every scenario and keeps each one's
   expected output under `.scenario-outputs/`. This is the precondition for step 4: the `pnpm test` run covers
   only some scenarios, and a CI runner keeps nothing. The expected output a failure names is always the
   one the working-tree reference records, and only that one and the newest other output are kept, so
   the base commit's output survives one regeneration: after the first `goldens:regenerate` rewrites a
   reference, a later mismatching run of that scenario (a second regeneration, `pnpm test`, or another
   comparer) names the rewritten reference's output as expected and removes the base one. To diff
   against the base again, repeat this step on the base commit.
2. After the change, run `pnpm run goldens:regenerate` from the repository root. It runs this suite (`conformance.test.ts`)
   over every scenario, moves each `*.actual.json` that a `golden-match` failure names over its reference
   (a missing reference, which also fails `scenario-golden-layout`, is accepted the same way), and runs the
   suite again. It exits 0 only when that second run passes, or when every reference already matched and
   nothing was changed. When any other check fails (or a failure names no check, such as a build or load
   error) it exits 1, lists the failing tests and checks, and leaves every reference as it was. It writes
   no committed file but `worlds/**/goldens/*.json`, and a scenario whose outcome did not change keeps its
   file byte for byte.
3. Read which parts changed: the failure lines of the first run name them, and the diff of each
   rewritten reference shows the same thing hash by hash. A behaviour change that should only touch
   decisions, for example, must not change `events` or `finalState`.
4. When a changed part needs a closer look, diff the two full outputs the failure names under
   `.scenario-outputs/worlds/<dir>/<scenario-name>/` with `simulate diff <expected> <actual>` ([CLI](cli.md)), which
   names the differing fields and paths. The expected output is the base commit's when step 1 ran on
   this checkout and no mismatching run of the scenario followed the first regeneration (see step 1).

A merge that conflicts on references is resolved the same way: take either side's references and
regenerate. `CLOCKGROVE_CONFORMANCE_WORLDS` points the suite at another worlds root; the command ignores it
and always uses `worlds/`, unless given an explicit `--worlds=<dir>` argument, which only its journey test
passes, on a temporary copy of the fixture pack.

The CLI's `simulate scenario` resolves named scenarios from the committed packs only (`worlds/`) and runs the
same scenario execution path as this suite. It reports a reference mismatch, with the differing parts, but
never writes a reference or an output.

## Authoring values from failures

A pack author who can only run `pnpm test` and read the checkout gets every value to commit from the
failure output; the test still fails until the values are committed.

1. Run `pnpm test`.
2. `validate-and-build` failures end with `actual values:`: each manifest resource `sha256` (and asset
   `byteLength`) that differs from the bytes under `resources/`, and the actual
   `expectedSeedProjectionHash` (use any 64-hex placeholder until then). A wrong but well-formed seed
   projection hash fails `seed-genesis` with the actual value.
3. A `golden-match` failure names `goldens/<scenario-name>.actual.json` and the full output under
   `.scenario-outputs/`. Review the output and the reported parts, then copy the actual reference
   unchanged to `goldens/<scenario-name>.json`.
4. Rerun `pnpm test` until it passes, then commit the pack.

## Runtime observations

Each run is reported as one `conformance-run {...}` log line and as a `RunReport`:
`{ pack, scenario, runtime, bundleHash, durationMs, peakMemoryBytes, peakMemoryNullReason }`. They are
measured by the harness, never by simulator sources, and are not part of the hashed bundle or the reference:

- Node: `runtime` is `node/<version>`, `durationMs` is wall time around the run, `peakMemoryBytes` is the
  process high-water RSS (`process.resourceUsage().maxRSS`).
- workerd: `runtime` is `Cloudflare-Workers (workerd)`, `durationMs` is the host-side round trip of the
  request, and `peakMemoryBytes` is `null` with `peakMemoryNullReason` stating that workerd has no
  in-isolate memory API. Measuring it from the host is left to wave qualification.

The `run-observations` check fails when a runtime identifier, duration, peak memory (a number, or null
with a reason) or bundle hash is missing.

## Negative controls

`negative-controls.test.ts` runs the same checks against temporary pack directories written from the
section-hall simulator fixture (`fixture-pack.ts`) and requires each planted defect to fail with a message
naming the pack and the check: a mismatched reference (whose message must name the run and part and
the kept output), a missing reference, and an engine source that uses a
pack identity or a reference-world name.


For external asset validation, atlas builds and asset golden approval from the same
pinned checkout, use the [asset command guide](../../assets/docs/pipeline.md#external-world-commands).
