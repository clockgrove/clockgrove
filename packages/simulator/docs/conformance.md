# Pack conformance

One shared suite, `packages/simulator/test/conformance/`, runs under `pnpm test` and checks every
committed world pack under `worlds/`. The `clockgrove pack` commands ([CLI](cli.md)) read the same layout
byte-exact.

| Run | Packs | Scenarios replayed |
| --- | --- | --- |
| Per PR (`conformance.test.ts`) | `SMALL_PACKS` (the fixture pack) | every scenario, in Node and workerd |
| Per PR | every other pack | the `PR_SCENARIOS` set in Node, covering every step kind |
| Nightly (`conformance.long-run.test.ts`) | every other pack | every scenario in Node, one test each; the `WORKERD_SCENARIOS` set in workerd |
| Nightly (`qualify:wave1:long-runs`) | fixture packs | the `long-runs/` 30-day and one-year runs in Node and workerd, against their references |
| `pnpm run goldens:regenerate` | every pack | every scenario and long run in Node |

Every other check runs on every pack per PR. Long-horizon Node/workerd identity is proven by
`pnpm run qualify:wave1:long-runs`.

## External worlds from a pinned checkout

An external world uses a Clockgrove source checkout at an exact commit; nothing is published to npm.
Keep the checkout separate from the world repository. Provision the Node and pnpm versions pinned in its
`mise.toml` and `package.json`, on a runner the checkout's workerd toolchain supports. Pin the full
40-character commit in the world's CI as `CLOCKGROVE_COMMIT`. From the world repository:

```sh
git clone https://github.com/clockgrove/clockgrove.git ../clockgrove
git -C ../clockgrove checkout --detach "${CLOCKGROVE_COMMIT:?set the pinned platform commit}"
pnpm --dir ../clockgrove install --frozen-lockfile --ignore-scripts
node ../clockgrove/scripts/check-world-pack.mjs --pack worlds/<pack>
```

`--pack` is required exactly once; the path is absolute or relative to the working directory. The
command checks only that pack, never Clockgrove's own packs. It runs the shared checks: validation and
build, reproducibility, immutability, genesis, contract coverage and scenario/reference layout. Every
scenario runs in Node and real workerd, with parity, assertions, references, rule intents and runtime
observations. Engine neutrality is not checked: a world's source may contain its own identities.

Conformance never reads asset manifests, art or presentation files. A pack names assets by id only; the
client that draws the world owns their files ([asset ids](../../../docs/protocols/shared-contracts.md#asset-ids)).
It does not run `long-runs/` or support packs with dependencies.

| Exit | Meaning |
| --- | --- |
| 0 | All checks passed. stdout has the `conformance-run` lines, then `{"status":"ok","reports":[...]}`. |
| 1 | A conformance failure, diagnostic on stderr. A missing manifest is a `load-pack` failure. |
| 2 | Invalid arguments, or a `--pack` that is missing or not a directory. |
| 70 | An unexpected internal error. |

A nonzero exit must fail the CI job. Only a reference mismatch or a missing reference writes into the
pack directory: `goldens/<scenario-name>.actual.json`, which the world's `.gitignore` should list. Full
outputs for review go to the OS temporary directory, under
`clockgrove-scenario-outputs/<pack directory name>-<path hash>/<scenario-name>/`; a failure names the
directory. Committed references are never rewritten. Review mismatches as in
[Reviewing a changed reference](#reviewing-a-changed-reference).

## Pack directory layout

```text
worlds/<dir>/manifest.json                    the SDK source manifest
worlds/<dir>/resources/<manifest path>        the exact resource bytes
worlds/<dir>/scenarios/<scenario-name>.json   scenario documents ([Scenarios](scenarios.md))
worlds/<dir>/goldens/<scenario-name>.json     the scenario's reference: hashes of its bundle
worlds/<dir>/long-runs/<scenario-name>.json   long-horizon qualification scenarios (not part of the pack)
worlds/<dir>/long-runs/goldens/<scenario-name>.json   their references
worlds/<dir>/README.md
```

`long-runs/` holds summarised 30-day and one-year scenarios that `pnpm run qualify:wave1:long-runs`
runs nightly in Qualification, against their references in `long-runs/goldens/<scenario-name>.json`
(the same format). The suite and the CLI never read them, and they are not in the artifact.
`pnpm run goldens:regenerate` rewrites those references too.

All committed references together stay under 1 MiB; the suite fails otherwise, and fails any file under
a `goldens/` directory that is not a reference.

`manifest.json` and scenario files use SDK resource JSON (`encodeResource`/`decodeResource`: key-sorted
JSON, bigints as `{"$bigint":"n"}`). Resource files are the bytes the manifest `sha256` values cover.

A reference (`packages/simulator/cli/reference.ts`) is JSON with sorted keys and a final newline:

```text
{ kind: "clockgrove.scenario-reference", version: 1,
  size, sha256,                    byte length and SHA-256 of the whole canonical bundle
  bundleHash, pack, artifact,      copied from the bundle
  fields: { <field>: sha256 },     each top-level bundle field except runs
  runs: [{ name, finalStateHash,   each run, in bundle order
           parts: { <part>: sha256 },   each recorded field of the run: events, decisions, finalState, ...
           eventBlocks: { size, hashes },   absent when the run records no event list (summarised)
           parity: { events, randomState, schedules, steps: [{ identity, outcome, retryConflict? }] } }] }
```

A part's hash is the SHA-256 of that field's canonical node as JSON text. A run matches only when the
committed file is byte for byte the reference of its bundle; `sha256` covers the whole bundle. The field
and part hashes only name what differs.

`eventBlocks` cuts the run's events into blocks of `size` events. `hashes` concatenates the first 8 hex
characters of each block's SHA-256 (each event's canonical node as JSON text, prefixed by its length).
`size` is 1 up to 4096 events and doubles until a run has at most 4096 blocks. Every committed run is
under that, so each block is one event. The hashes only locate a difference: a mismatch names the first
differing event without the expected output.

`parity` is what the runtime's journal parity (`apps/runtime/test/journal-parity.ts`) compares a Journal
run with, so it needs no kernel run of its own:

- `events`: `<count>:<sha256>` of the run's kernel events in order, each without the record's `call`,
  `reducer`, `ruleFiringId` and `attribution.authorityDecisionId`;
- `randomState` and `schedules`: hashes of the canonical `randomState.after` and `schedule.remaining`;
- each step: hashes of a recorded command's identity (step, role, chunk, command ID) and outcome, and for
  a retry whether it was refused as a `revision-conflict`.

The committed packs are `worlds/fixture/` (`clockgrove.test-world@1.2.0`), `worlds/fixture/reference/`
(`clockgrove.fixture-hall@1.6.0`) and `worlds/playground/` (`clockgrove.playground@1.1.0`).

## Discovery

Every directory under `worlds/` (recursively) with a `manifest.json` is a committed pack; there is no
registry. The suite loads the manifest, every file under `resources/`, every `scenarios/*.json` and every
`goldens/*.json` except `*.actual.json`, byte-exact. It builds the source
`{ manifest, resources, dependencyArtifacts: [] }`, so packs with dependencies are not supported. With no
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
| `contract-coverage` | The pack has a space; a placed mobile subject with needs; a stationary conversational object (a placed actor without needs bound to an `embodied-dialogue` or `interpreted-perspective` capability); a `clockgrove.resource` holder; a `clockgrove.needs` component; a `kind: "memory"` scripted cognition entry; a rule; a capability. |
| `scenario-golden-layout` | At least one scenario; scenarios and references pair one to one; nothing else in `scenarios/` or `goldens/`. |
| `node-workers-parity` | Each scenario gives byte-identical bundles in Node and real workerd. |
| `workers-runtime` | workerd (Miniflare from the pinned root Wrangler, bundled with `wrangler deploy --dry-run`) answers as `Cloudflare-Workers`, and the resolved Wrangler equals the root `package.json` pin. |
| `scenario-assertions` | Every assertion recorded in the bundle passed. |
| `golden-match` | The committed reference is byte for byte the reference of the bundle. |
| `rule-intent-coverage` | Some committed scenario has one of the pack's rules emit an intent, whatever the firing's disposition in `rules.firings` ([scenarios](scenarios.md#rules)). |
| `run-observations` | Every run has a runtime identifier, duration, peak memory (a number, or null with a reason) and bundle hash. |
| `engine-neutrality` | No engine source under `contracts`, `domain`, `kernel`, `world-pack-sdk` or `simulator` `src` contains, outside comments, an identity a committed pack declares, or a name in `REFERENCE_WORLD_NAMES` (`test/conformance/neutrality.ts`, case-insensitive). |

## Reviewing a changed reference

The suite never writes, rewrites or deletes a committed file under `worlds/`. Every run keeps its full
bundle as `.scenario-outputs/worlds/<dir>/<scenario-name>/<sha256>.json` at the repository root
(git-ignored). It keeps at most two outputs per scenario: the one the committed reference records, if it
ran on this machine, and the newest other one.

On a mismatch, `golden-match` names the scenario, each differing part (a top-level field such as
`assertions`, or a run part such as `runs[main].events`), the first differing event of each run and the
outputs directory with the expected and actual outputs. The first differing event reads
`runs[main].events[69]: actual #69 needs.changed at 240000` (index, type and simulation time). When the
expected output is on this machine it adds `expected #69 ...` (or `expected no event #69` when the
expected run is shorter). A run with blocks of more than one event names the first differing block,
`runs[main].events[64..127]`, unless the expected output is on this machine. The expected output exists only if this machine ran the scenario on the commit that wrote
the reference; otherwise the message says it is not on this machine, as on every CI runner. The actual
reference is written as `goldens/<scenario-name>.actual.json`. These files are git-ignored, never loaded
as references, and removed by the next run where that reference matches.

The scenario journeys and CLI scenario tests report mismatches the same way. The runtime's journal
parity names the scenario, run and failed check; it keeps the Journal run's output in the same directory
and names the differing parts, or says the difference is in what the database holds.

### Golden review workflow

1. Optionally, before the change, run `pnpm run goldens:regenerate` once on the base commit. It changes
   nothing there but keeps every scenario's expected output under `.scenario-outputs/`, so failures also
   print the expected event and `simulate diff` can compare whole outputs. `pnpm test` covers only some
   scenarios. When CI's tests fail, it uploads `.scenario-outputs/` and every `goldens/*.actual.json` as
   the run's `scenario-outputs` artifact (14 days); neither is ever committed. Only two outputs are kept per scenario, so the base output
   survives one regeneration; repeat this step to diff against the base again.
2. After the change, run `pnpm run goldens:regenerate` from the repository root. It runs
   `conformance.test.ts` over every scenario, moves each `*.actual.json` a `golden-match` failure names
   over its reference (a missing reference is accepted the same way), and runs the suite again. It exits
   0 only when that second run passes, or when nothing changed. If any other check fails, or a failure
   names no check, it exits 1, lists the failures and leaves every reference as it was. It writes only
   `worlds/**/goldens/*.json`; unchanged outcomes keep their files byte for byte.
3. Read which parts changed in the first run's failure lines or the reference diffs. A change meant to
   touch only decisions, for example, must not change `events` or `finalState`.
4. To look closer, diff the two outputs the failure names with `simulate diff <expected> <actual>`
   ([CLI](cli.md#simulate-diff-a-b)).

Each scenario has its own reference, so branches that change different scenarios merge cleanly
(`merge.journey.test.ts`); only branches that change the same scenario conflict. Resolve such a
conflict the same way: take either side and regenerate.
`goldens:regenerate` ignores `CLOCKGROVE_CONFORMANCE_WORLDS` (which points the suite at another worlds
root) and always uses `worlds/`, unless given `--worlds=<dir>`, which only its journey test passes.

## Authoring values from failures

A pack author who can only run `pnpm test` gets every value to commit from the failure output:

1. Run `pnpm test`.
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
