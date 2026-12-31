# Pack conformance

`pnpm test` checks every committed pack under `worlds/` via `packages/simulator/test/conformance/`.
The [CLI](cli.md) reads the identical layout byte-for-byte.

| Run | Packs | Scenarios replayed |
| --- | --- | --- |
| Per PR (`conformance.test.ts`) | `SMALL_PACKS` (`fixture` and `fixture/personality`) | every scenario, in Node and workerd |
| Per PR | every other pack | the `PR_SCENARIOS` set in Node, covering every step kind |
| Nightly (`conformance.long-run.test.ts`) | every other pack | every scenario in Node, one test each; the `WORKERD_SCENARIOS` set in workerd |
| Nightly (`qualify:wave1:long-runs`) | fixture packs | `long-runs/` in Node and workerd |
| `pnpm run goldens:regenerate` | every pack | each scenario and 30-day long run whose inputs changed |

All other checks cover every pack per PR. `pnpm run qualify:wave1:long-runs` verifies long-horizon Node/workerd parity.

Frozen-source processes share compiled JavaScript. Sessions retain isolated workerd instances and directories. Failed compilation remains retryable.

## Installed conformance

The [world toolchain](../../world-toolchain/README.md) runs these checks with `clockgrove pack check` without an engine checkout,
all but `contract-coverage`, which only the engine's own packs need.

## External worlds from a pinned checkout

Pin CI's `CLOCKGROVE_COMMIT` to a full 40-character hash. From the world repository,
use a workerd-compatible runner with Node and pnpm from `mise.toml` and `package.json`.

```sh
git clone https://github.com/clockgrove/clockgrove.git ../clockgrove
git -C ../clockgrove checkout --detach "${CLOCKGROVE_COMMIT:?set the pinned platform commit}"
pnpm --dir ../clockgrove install --frozen-lockfile --ignore-scripts
node ../clockgrove/scripts/check-world-pack.mjs --pack worlds/<pack>
```

Supply `--pack` once with an absolute or working-directory-relative path. Only that pack undergoes
validation, build, reproducibility, immutability, genesis and scenario/reference layout checks.
`contract-coverage` is the engine's test of itself, so it runs only on the packs under `worlds/`.
Every scenario runs in Node and real workerd with parity, assertions, references, rule intents and
runtime observations. World-specific identities are allowed, so engine neutrality
is unchecked.

Conformance excludes `long-runs/`, dependent packs, asset manifests, art and presentation files.
Packs reference [assets by ID](../../../docs/protocols/shared-contracts.md#asset-ids). Clients own the files.

| Exit | Meaning |
| --- | --- |
| 0 | All checks passed. stdout has the `conformance-run` lines, then `{"status":"ok","reports":[...]}`. |
| 1 | A conformance failure, diagnostic on stderr. A missing manifest is a `load-pack` failure. |
| 2 | Invalid arguments, or a `--pack` that is missing or not a directory. |
| 70 | An unexpected internal error. |

Fail CI on nonzero exit. Ignore `goldens/<scenario-name>.actual.json` in Git. Only missing or
mismatched references produce this file. Full outputs go under the OS temporary directory at
`clockgrove-scenario-outputs/<pack directory name>-<path hash>/<scenario-name>/`; a failure names the
directory. Committed references are never rewritten. Review mismatches as in
[Reviewing a changed reference](#reviewing-a-changed-reference).

## Pack directory layout

```text
worlds/<dir>/manifest.json                    the SDK source manifest
worlds/<dir>/resources/<manifest path>        the exact resource bytes
worlds/<dir>/media/<path>                     the files its [found media](../../world-pack-sdk/docs/visitor-policy/found-media.md) name
worlds/<dir>/scenarios/<scenario-name>.json   scenario documents ([Scenarios](scenarios.md))
worlds/<dir>/goldens/<scenario-name>.json     the scenario's reference: hashes of its bundle
worlds/<dir>/long-runs/<scenario-name>.json   long-horizon qualification scenarios (not part of the pack)
worlds/<dir>/long-runs/goldens/<scenario-name>.json   30-day references only
worlds/<dir>/README.md
```

`long-runs/` holds summarised 30-day and one-year scenarios that `pnpm run qualify:wave1:long-runs`
runs nightly on Node and workerd. Both horizons must pass invariants, small-step versus aggregate
equivalence, byte parity and time and memory budgets. Only 30-day runs have committed references.
Regeneration never replays a year, even after engine changes or during confirmation. A change that
appears after day 30 and passes all checks can therefore go undetected.
The suite and the CLI never read these long runs;
they are not in the artifact. The suite fails a `goldens/` file that is not a reference, and committed
references totalling 1 MiB or more.

`manifest.json` and scenario files use SDK resource JSON (`encodeResource`/`decodeResource`: key-sorted
JSON, bigints as `{"$bigint":"n"}`). Resource files are the bytes the manifest `sha256` values cover.

A reference (`packages/simulator/cli/reference.ts`) is JSON with sorted keys and a final newline:

```text
{ kind: "clockgrove.scenario-reference", version: 2,
  size, sha256,                    of the canonical bundle without `kernel` and `bundleHash`
  pack, artifact,                  copied from the bundle
  fields: { <field>: sha256 },     each other top-level field except runs
  runs: [{ name, finalStateHash,   each run, in bundle order
           parts: { <part>: sha256 },   each recorded field of the run: events, decisions, finalState, ...
           eventBlocks: { size, hashes, summarised? },   absent when the run records no event hashes
           parity: { events, randomState, schedules, steps: [{ identity, outcome, retryConflict? }] } }] }
```

`kernel` lists the engine's commands, events and reducers, and `bundleHash` covers it, so both stay out: a
new act changes no reference. `packages/simulator/engine-list/` holds it, a file per name:
`<kind> <name> <version>` lines. `test/cli/diff.test.ts` names any changed entry;
`pnpm run goldens:regenerate --engine-list` accepts it in seconds.

A part's hash is the SHA-256 of that field's canonical node as JSON text. A run matches only when the
committed file is byte for byte its bundle's reference; field and part hashes only name what differs.

`hashes` concatenates 8 hex characters of each block's SHA-256 (its events' canonical nodes, each
length-prefixed). `size` is 1, doubling while a run has over 4096 blocks. A summarised run, such as a
long run, copies its `summary.eventBlocks` ([Scenarios](scenarios.md)) with `summarised: true`; its miss
names the first differing event or block by index, in `golden-match` and in `qualify:wave1:long-runs`.

`parity` is what the runtime's journal parity (`apps/runtime/test/journal-parity.ts`) compares a Journal
run with, needing no kernel run:

- `events`: `<count>:<sha256>` of the run's kernel events in order, each without the record's `call`,
  `reducer`, `ruleFiringId` and `attribution.authorityDecisionId`;
- `randomState` and `schedules`: hashes of the canonical `randomState.after` and `schedule.remaining`;
- each step: hashes of a recorded command's identity (step, role, chunk, command ID) and outcome, and for
  a retry whether it was refused as a `revision-conflict`.

| Directory under `worlds/` | Pack |
| --- | --- |
| `fixture` | `clockgrove.test-world@1.7.0` |
| `fixture/personality` | `clockgrove.personality-hall@1.0.0` |
| `fixture/reference` | `clockgrove.fixture-hall@1.8.0` |
| `fixture/routines` | `fixture.routines@1.1.0` |
| `mirror-room` | `clockgrove.mirror-room@1.0.0` |
| `playground` | `clockgrove.playground@1.1.0` |
| `routine-household` | `fixture.routine-household@1.0.0` |
| `tallowmere` | `clockgrove.tallowmere@1.3.0` |
| `wickerfold` | `sample.wickerfold@1.1.0` |

### Personality-free controls

`packages/simulator/test/fixtures/neutral/fixture` freezes test-world 1.2.0 and fixture-hall 1.7.0
inputs byte-for-byte. Regeneration rewrites its goldens; review changes against the baseline.
PRs check neutral-conformance.
`node scripts/verify-neutral-fixtures.mjs` replays all 26 outputs in Node. The frozen packs
include 30-day scenarios and references and omit years entirely.

## Discovery

Every directory under `worlds/` (recursively) with a `manifest.json` is a committed pack; there is no
registry. The suite loads the manifest, every file under `resources/`, the `media/` files its things name, every `scenarios/*.json` and every
`goldens/*.json` except `*.actual.json`, byte-exact. It builds the source
`{ manifest, resources, media?, dependencyArtifacts: [] }`, so packs with dependencies are not supported. With no
pack, only the engine-neutrality check runs. Turbo's `test` inputs include `worlds/**` but exclude
`goldens/*.actual.json`, and full outputs live outside `worlds/`, so a test run never invalidates its
own cache.

## Checks

Failures read `pack "<dir>": check "<check>": <detail>`, one line per problem.

| Check | Proves |
| --- | --- |
| `load-pack` | The manifest and scenario files decode as SDK resource JSON. |
| `validate-and-build` | `validateWorldPack` and `buildWorldPack` with `createSimulatorPackPorts` succeed. |
| `reproducible-build` | Building twice, and from a reordered copy, gives identical artifact references and bytes. |
| `artifact-immutability` | The built artifact and bytes are frozen; mutating returned bytes does not affect a later build; building leaves the loaded source unchanged. |
| `seed-genesis` | `expectedSeedProjectionHash` equals the actual projection, `seedGenesis` succeeds and `verifyGenesisBundle` verifies the bundle. |
| `contract-coverage` | Engine packs under `worlds/` only. The pack has a space; a placed mobile resident; a stationary conversational object (a placed object without the actor component bound to an `embodied-dialogue` or `interpreted-perspective` capability); a `clockgrove.resource` holder; a `clockgrove.actor` component; a `kind: "memory"` scripted cognition entry; a rule; a capability. |
| `scenario-golden-layout` | At least one scenario; scenarios and references pair one to one; nothing else in `scenarios/` or `goldens/`. |
| `node-workers-parity` | Each scenario gives byte-identical bundles in Node and real workerd. |
| `workers-runtime` | workerd (Miniflare from the pinned root Wrangler, bundled with `wrangler deploy --dry-run`) answers as `Cloudflare-Workers`, and the resolved Wrangler equals the root `package.json` pin. |
| `scenario-assertions` | Every assertion recorded in the bundle passed. |
| `golden-match` | The committed reference is byte for byte the reference of the bundle. |
| `rule-intent-coverage` | A pack with rules has some committed scenario where one of them emits an intent, whatever the firing's disposition in `rules.firings` ([scenarios](scenarios.md#rules)). |
| `run-observations` | Every run has a runtime identifier, duration, peak memory (a number, or null with a reason) and bundle hash. |
| `engine-neutrality` | No engine source under `contracts`, `domain`, `kernel`, `world-pack-sdk` or `simulator` `src` contains, outside comments, an identity a committed pack declares, or a name in `REFERENCE_WORLD_NAMES` (`test/conformance/neutrality.ts`, case-insensitive). |

## Reviewing a changed reference

The suite never writes, rewrites or deletes a committed file under `worlds/`. Every run keeps its full
bundle as `.scenario-outputs/worlds/<dir>/<scenario-name>/<sha256>.json` at the repository root
(git-ignored). It keeps at most two outputs per scenario: the one the committed reference records, if it
ran on this machine, and the newest other one.

On a mismatch, `golden-match` names the scenario, each differing part (`assertions` or
`runs[main].events`), each run's first differing event and the outputs directory. The event reads `runs[main].events[69]: actual
#69 needs.changed at 240000`, with `expected #69 ...` when the expected output is here; blocks over one
event name a range. The expected output exists only if this machine ran the scenario on the commit that wrote
the reference, never on a CI runner. The actual
reference is written as `goldens/<scenario-name>.actual.json`. These files are git-ignored, never loaded
as references, and removed by the next run where that reference matches.

The scenario journeys and CLI scenario tests report mismatches the same way. The runtime's journal
parity names the scenario, run and failed check; it keeps the Journal run's output in the same directory
and names the differing parts, or says the difference is in what the database holds.

### Golden review workflow

1. After the change, run `pnpm run goldens:regenerate`. It writes the engine's list, prints
   `replay` or `skip` with reasons, accepts each differing reference and replays those units; it exits 0
   only if they pass. Any other failure exits non-zero and leaves every reference as it was.
2. Read the changed parts in the failure lines or reference diffs, or diff two outputs with
   `simulate diff <expected> <actual>` ([CLI](cli.md#simulate-diff-a-b)). For one scenario's base
   output, run `pnpm run goldens:regenerate --scenario=<pack>/<name>` on the base commit
   (`git stash`, `git switch --detach <base>`, then back), the pack as its `replay` line prints it
   (`fixture/reference/memory-answers`; `<pack>/long-runs/<name>` for a 30-day run).

Only branches changing the same scenario conflict (`merge.journey.test.ts`); take either side and
regenerate.

### What a regeneration replays

A unit is a scenario, a pack's checks, a 30-day run or a frozen fixture scenario. Its inputs are four digests: the pack (`manifest.json` and
`resources/`), the scenario, the committed reference, and the simulation code (each file esbuild bundles
from `scripts/lib/golden-replay-worker.mjs` and `cli/worker.ts`, plus tool versions). A unit whose digests match a proof in the git-ignored ledger
(`.scenario-outputs/goldens-proofs/`, or `--proofs=<dir>`) is skipped; others replay.
A proof's digests are read before its replay and must still hold after it. A `worlds/` scenario's
proof names the rules that emitted intents (`rule-intent-coverage`).
Nothing replays when no input differs from `origin/main`, unless `--all` is given.

Replays run side by side, longest first, at most `os.availableParallelism()` or available memory at
1.5 GiB each (934 MiB, the largest Node budget in `qualify-wave1-long-runs.mjs`,
plus headroom); `--jobs=<n>` lowers it.

## Authoring values from failures

1. Run `pnpm test` for the values to commit.
2. A `validate-and-build` failure ends with `actual values:`: each manifest resource `sha256` that
   differs from the bytes under `resources/`, and the actual `expectedSeedProjectionHash`. Use any 64-hex
   placeholder until then. A wrong but well-formed projection hash fails `seed-genesis` with the actual
   value.
3. A `golden-match` failure names `goldens/<scenario-name>.actual.json` and the full output. Review them,
   then copy the actual reference unchanged to `goldens/<scenario-name>.json`.
4. Rerun `pnpm test` until it passes, then commit the pack.

## Runtime observations

Each run is reported as one `conformance-run {...}` log line and a `RunReport`:
`{ pack, scenario, runtime, bundleHash, durationMs, peakMemoryBytes, peakMemoryNullReason }`. The harness
measures them; they are not in the bundle or the reference.

- Node: `runtime` is `node/<version>`; `durationMs` is wall time around the run; `peakMemoryBytes` is
  `process.resourceUsage().maxRSS`.
- workerd: `runtime` is `Cloudflare-Workers (workerd)`; `durationMs` is the host-side round trip;
  `peakMemoryBytes` is `null`, and `peakMemoryNullReason` says workerd has no in-isolate memory API.

## Negative controls

`negative-controls.test.ts` runs the checks on temporary packs written from `fixture-pack.ts`. Each
planted defect must fail with a message naming the pack and the check: a mismatched reference (naming the
run, the part and the kept output), a missing reference, and an engine source that uses a pack identity
or a reference-world name.
