# CLI

`clockgrove` is the headless simulator CLI. It adds no world semantics.

## Editing a pack

Edit a resource in place and build. Keep hashes out of `manifest.json`. The tools write sorted keys
and one entry per block in identity order, preserving command order and the required order of records.

For a new file, put its declaration beside it so independent additions merge without touching
the same list. For example, add `resources/traits/quiet.json` and
`resources/traits/quiet.json.entry.json` containing
`{"field":"traits","id":"example.quiet","version":1}`. The suffix is reserved for declarations.
The path comes from the filename. Use the same collection names as the manifest, including
`cognitiveSeeds` and `migrations`. Declare each file exactly once, either beside it or in the manifest.
Build and check expand these declarations into the same inventory and report missing or unused files.

## Invocation

The executable is `packages/simulator/cli/clockgrove.mjs`, the `clockgrove` bin of
`@clockgrove/simulator`. After `pnpm install --frozen-lockfile --ignore-scripts`, Node 24.21.0 runs it with
no build step:

```text
node packages/simulator/cli/clockgrove.mjs <group> <command> [--option value]...
```

The TypeScript module hook may trigger Node’s `ExperimentalWarning` on stderr.

Except for `capabilities --json`, every option takes exactly one value. Options in square brackets in a command's usage line may be left out, and the others are required. These are usage errors: an unknown group or
command; a missing, unknown or duplicate option; an option without a value or whose value starts with
`--`; an empty value; an `--out` path that already exists.

## Output envelope

stdout carries one JSON document in SDK `encodeResource` encoding, then a newline:

```text
{ kind: "clockgrove.cli-result", version: 1, command: "<group> <command>", status, exitCode,
  result, refusal, observations }
```

- `command`: the first two arguments joined by a space (fewer if fewer were given).
- `status`: `ok`, `failed`, `usage` or `unreadable`; `exitCode` is its code.
- `result`: the command's evidence, or `null`. It holds no runtime identifier, wall-clock value, file
  path or host measurement.
- `refusal`: `{ code, path, message }`, or `null`.
- `observations`: `{ runtime, durationMs, peakMemoryBytes, peakMemoryNullReason }`, measured by the host.
  `runtime` is `node/<version>`; `peakMemoryBytes` is the process peak resident set size.

For identical inputs, everything except `observations` is byte-identical, and so is every written file.

## Exit codes

| Code | `status` | Meaning |
| --- | --- | --- |
| 0 | `ok` | Success. |
| 1 | `failed` | A negative outcome: an SDK or library refusal (`code` and `path` unchanged) or a failed check. |
| 2 | `usage` | Bad command or options, or an `--out` path that exists or cannot be created. |
| 3 | `unreadable` | An input is missing, unreadable, or not the expected encoding or document kind. `refusal.path` is the option that named it. |
| 70 | none | Internal defect. A diagnostic goes to stderr and nothing to stdout. |

A command that does not exit 0 writes no file.

- Usage codes: `MISSING_COMMAND`, `UNKNOWN_COMMAND`, `UNKNOWN_OPTION`, `DUPLICATE_OPTION`, `MISSING_VALUE`,
  `MALFORMED_VALUE`, `MISSING_OPTION`, `MISSING_ARGUMENT`, `OUT_EXISTS`, `OUT_UNWRITABLE`,
  `PACK_UNWRITABLE`, `STATE_UNWRITABLE`. `refusal.path` is the option (or `command`).
- Unreadable codes: `INPUT_UNREADABLE`, `NOT_CANONICAL_BYTES`, `NOT_PACK_ARTIFACT`, `NOT_PACK_SOURCE`,
  `NOT_SIMULATION_STATE`, `NOT_WORLD_BRIEF_YAML`.

## Brief commands

- `brief check --brief <file>`: validates one YAML [world brief](world-brief.md) against
  `world-brief/1`, including ID references, duplicate IDs, coordinate dimensions and target
  compatibility. A valid brief exits 0 with `result: { brief }`, where `brief` contains all defaults.
  An invalid brief exits 1 with `result.errors` listing every failing field path and reason;
  `refusal` identifies the first error. A path can be `landmarks[2].roles` or
  `quest[0].wakes[0]`. Missing/unreadable input or malformed YAML exits 3 at `--brief`.
  The command never changes the file or generates a pack or media.

## Capabilities

`clockgrove capabilities --json` exits 0 with the usual envelope and
`result.views: ["auto", "overhead", "angled", "isometric", "side-on"]`. These are the accepted
`view.camera` choices in a world brief. Unknown camera choices fail `brief check`.
`result.confrontations`: `kinds:[duel,standoff,chase]`, `mode:turn-based`, `trigger:interact`,
`actions:[wait,act]`, `outcomes:[win,lose]`; see [local confrontations](in-page-host.md#local-confrontations).

## Pack artifact file

`pack build --out` writes, and `pack test --artifact` reads, kernel `canonicalBytes` of this closed
document:

```text
{ kind: "clockgrove.pack-artifact", version: 1,
  artifact: WorldPackArtifactRef, openingRunHash?: <sha256>,
  source: { manifest: <base64>, resources: { <manifest path>: <base64> } },
  scenarios: [{ name, bytes: <base64> }], goldens: [{ name, bytes: <base64> }],
  bundleHash }
```

`artifact` holds the eight artifact reference fields. `source` holds the canonical built manifest,
including resource and seed hashes, and exact resource bytes. Nothing in it is of the pack's `media/` files, not even a hash: the build checked them, and the artifact rebuilds without them only as the same `contentHash`. `scenarios` and `goldens` hold the pack's `scenarios/*.json` and `goldens/*.json` bytes as
committed, in name order; a golden is the scenario's reference file of hashes, not its bundle.
`bundleHash` is the SHA-256 of the canonical bytes without that field. Bytes that are not exactly the
canonical encoding, another `kind`, or an open document are unreadable.

### Recording an opening run

With an [opening duration](../../world-pack-sdk/docs/opening-run.md), `pack build` seeds the pinned
world and advances it on the live kernel without a model or visitor. The scenario advance limit
also bounds total kernel calls including rule firings and look-ahead. An incomplete advance or
replay disagreement fails the build.

The build replaces `opening-run.json` beside the manifest. Keep it private with the pack.
Its canonical bytes hold the genesis bundle hash, artifact reference, duration, full run,
restart data and actor cognitive events with sources. Directory installs detect corruption
using a checksum over all other canonical fields. The artifact stores only the file’s
SHA-256 as `openingRunHash`. Rebuild after pack changes. Before installing, run
`pack check`. It repeats the advance and rejects missing or byte-different records.
The artifact's
`pack test` repeats the advance and checks the digest under `seed-genesis`.

### Published copies

`clockgrove-web` and the game template publish the artifact to anyone. For each thing the pack
carries a [file](../../world-pack-sdk/docs/visitor-policy/found-media.md) for, their copy leaves out the
file's name, `assetId` and words, and the thing's `media` says `"withheld": true`. The copy passes `pack test` as its pack. Publishing refuses a pack that tells
one of the three anywhere else, naming the thing and place, and an output that overlaps its source.
Keep the full artifact private.

Publishing also refuses a pack that hides anything else, since its policy is in the copy. It writes
nothing and lists every field at once: a fastening's `word`; a game's `hints`, `walkthroughHints`,
`question` and `starts` with `beliefs` or a `holding`; the `pieces` of `holdings`; a thing's
`discoverBy` or `group`, its manner's `knew` or a promise's `kept` line, and the words of media
without a carried file; a resident's stance other than `tell`, and which claims are `true`; and
`secret` facts. Host such a world instead.

## Pack commands

A pack source directory has the [pack layout](conformance.md#pack-directory-layout) and is read
byte-exact. `goldens/*.actual.json` review copies are ignored.

- `pack from-brief --brief <file> --out <dir>`: generates deterministic, offline graybox pack
  source from a [world brief](world-brief.md#generate-a-playable-pack), including a pinned genesis,
  scripted quest scenario and its conformance reference. Validation and field paths match `brief check`.
  Existing directories remain unchanged (exit 2). No media generation or paid calls.
- [`pack from-text --brief <draft.json> --out <dir>`](../../world-toolchain/docs/distribution.md) plays a guest turn in a world without games or checks each game for a win before saving.
- [`pack winnability --pack <dir> [--game <id>] [--max-positions <n>]`](../../world-toolchain/docs/distribution.md#checking-a-living-game)
  checks a living [game](../../../docs/world-and-play.md#game). Use `pack winnability-worst-case` with the same options to require a forced win.
  Name the game when the pack declares more than one.
- [`pack make --pack <dir> (--seed <n> | --record <file>) --out <dir>`](made-worlds.md) makes a
  checked world from a generator pack and a seed, with no model, or replays a made world's record.
  Only the world toolchain's `clockgrove` has it.
- `pack validate --pack <dir>`: runs `validateWorldPack` and `lintWorldPack`. `result` is
  `{ packId, version, findings }`; lint `findings` are advisory and never change the exit code. An SDK
  refusal (for example `MISSING_RESOURCE` with the file name) exits 1. A directory without a readable
  `manifest.json`, or whose manifest is not SDK resource JSON, is unreadable (`--pack`).
- `pack build --pack <dir> --out <file>`: runs `buildWorldPack` and writes the pack artifact file
  exclusively. An existing `--out` exits 2, unchanged. `result` is
  `{ artifact, bundleHash, missingFacts?, unsortedMaterials? }`, those [unsorted](../../world-pack-sdk/docs/facts.md#element-classes).
  SDK or genesis refusal exits 1 without writes. Builds are path-independent. It writes the
  recorded `materialClasses` of free-text physics materials, `facts` and `elementClasses` into the pack's
  `manifest.json`, to commit; rebuilding then makes no decision call and an identical file. It renames a staged
  manifest into place; an unwritable, linked or meanwhile-edited manifest stays and exits 2
  (`PACK_UNWRITABLE`). With `FACT_PROPOSAL_URL` an http(s) endpoint before the
  author's model, each `FactProposalPort` request for missing plain facts is
  POSTed as JSON; a 2xx answer's `values` object is the proposal. `FACT_PROPOSAL_BUDGET` caps
  calls (default 100). Budget skips appear as `missingFacts` entries `{ subject, facts }`. Unset: none. `MATERIAL_SORT_URL` and
  `MATERIAL_SORT_BUDGET` sort new materials alike: `{ material, classes }`, answered `class`.
- `pack test --artifact <file>`: rebuilds the embedded source and runs the checks below. `result` is
  `{ artifact, bundleHash, checks }`; each check is `{ name, scenario, status, refusal, evidence }`, with
  `status` `passed`, `failed` or `skipped`. It exits 0 only when every check passed; otherwise 1, with
  `refusal` null.

| Check | Scope | Passes when |
| --- | --- | --- |
| `artifact-integrity` | pack | The file's `bundleHash` matches, the embedded source builds, and every `artifact` field equals the rebuilt reference (`BUNDLE_HASH_MISMATCH`, the SDK refusal, or `ARTIFACT_MISMATCH` at `artifact.<field>`). |
| `seed-genesis` | pack | `seedGenesis` succeeds and `verifyGenesisBundle` verifies its bundle. |
| `scenario-assertions` | each scenario | `runScenario` succeeds and every assertion passed (`ASSERTION_FAILED`). |
| `golden-match` | each scenario | The embedded reference is exactly the reference of the scenario bundle; a mismatch names the differing parts (`GOLDEN_MISMATCH`, `GOLDEN_MISSING`). |

Checks run in that order, the last two per scenario in name order. If the embedded source cannot be
rebuilt, every later check is `skipped`. A scenario that isn't SDK resource JSON, or that `runScenario`
refuses, fails `scenario-assertions` and skips `golden-match`.

## Simulation state file

`simulate seed --out` writes, and `simulate command`, `advance` and `verify` read, kernel `canonicalBytes`
of this closed document:

```text
{ kind: "clockgrove.simulation-state", version: 1,
  pack: <the pack artifact document>, genesis: <the genesis bundle>,
  scenarioName: "session", steps: [<step>...], run: <run record>, finalStateHash, bundleHash }
```

- `pack`: the seeded pack's `clockgrove.pack-artifact` document, in full. `genesis`: its `seedGenesis`
  bundle.
- `steps`: the applied steps in scenario step form, in order: `{ kind: "command", key, type, version,
  payload }` or `{ kind: "advance", key, to, mode: "fast-forward" }`. Step `n` (from 1) has key `step-<n>`.
  At most 256 steps; one more is refused `SCENARIO_BOUND_EXCEEDED`.
- `run`: the main run record of [`runScenario`](scenarios.md#bundle) for a scenario named `session` in
  `pack` whose steps are exactly `steps`. So `finalStateHash` and the run evidence do not depend on how
  many invocations produced the steps.
- `finalStateHash` is `run.finalStateHash`; `bundleHash` is the SHA-256 of the canonical bytes without it.

A missing file, non-canonical bytes, or a document that is not a closed state is unreadable
(`INPUT_UNREADABLE`, `NOT_CANONICAL_BYTES`, `NOT_SIMULATION_STATE`; `refusal.path` is `--state` or
`--bundle`). Issue times come from the pack clock policy. Command ids come from the pack identity and
`scenario:session:<step key>`. No file or result holds a host clock value.

## Scenario and diff

Both commands take positional arguments before options. A missing one is `MISSING_ARGUMENT`, with
`refusal.path` the argument name.

### `simulate scenario <name> --runtime node|workers`

`<name>` is the stem of `worlds/<dir>/scenarios/<name>.json`, resolved among the committed packs of the
checkout that holds the CLI. No option or environment variable changes that. A name in no pack exits 1
with `UNKNOWN_SCENARIO`; a name in several packs with `AMBIGUOUS_SCENARIO` (both at `<name>`). Another
`--runtime` is `MALFORMED_VALUE` at `--runtime`. Nothing under `worlds/` is written.

Both runtimes decode the committed bytes with the SDK, build the artifact and call `runScenario`.
`workers` runs real workerd: bundled with the pinned root Wrangler and run with Miniflare. Its temporary
directories are removed on success and failure. A workerd that cannot start exits 1 with
`WORKERS_UNAVAILABLE` at `--runtime`.

`result` is exactly `{ pack, scenario, bundleHash, bundle, assertions, golden: { status, difference } }`:

- `pack` is the pack's directory name; `scenario` is `<name>`.
- `bundle` is the decoded [scenario bundle](scenarios.md#bundle) and `bundleHash` its hash.
- `golden.status` is `match`, `mismatch` or `missing`. It matches when the committed reference file is
  exactly the reference of the bundle bytes.
- For a `mismatch`, `golden.difference` is `{ fields, paths }`: the sorted differing top-level bundle
  fields (`runs` when any run part differs) and the differing parts rooted at `bundle`, such as
  `bundle.runs[main].events`. Otherwise it is `null`.

A difference that names no single part appears unprefixed in `paths`:

| Entry | Meaning |
| --- | --- |
| `runs (<expected names> != <actual names>)` | The runs differ in name or order. |
| `<reference is not a reference file>` | The file is not a reference; `fields` holds the same value. |
| `<canonical encoding>` | The bundle SHA-256 differs although every part matches; `fields` is empty. |
| `<reference file contents>` | Only a copied value (a run's `finalStateHash`, `parity`, `eventBlocks`) or the layout differs; `fields` is empty. |

The runtime appears only in `observations.runtime`: `node/<version>`, or `Cloudflare-Workers (workerd)`
with `peakMemoryBytes` null and a stated `peakMemoryNullReason`. So `result` is byte-identical between
the two runtimes.

Exit 0 means every assertion passed and the golden matches. A golden `mismatch` or `missing`, or a
failing assertion, exits 1 with `refusal` null and `result` filled. A refusal of the scenario or pack
build exits 1 with its code and path and a null `result`.

### `simulate diff <a> <b>`

Compares two kernel `canonicalBytes` files, read strictly: state files, pack artifacts or scenario
bundles. `result` is `{ identical, fields, paths }`: the sorted differing top-level fields and at most the
first 8 differing paths, rooted at `document`. Identical files exit 0; different files exit 1. A missing,
unreadable or non-canonical file exits 3 with `refusal.path` `<a>` or `<b>`.

## Simulate commands

- `simulate seed --pack <pack> --out <bundle>`: `<pack>` is a pack artifact file or a pack source
  directory, which is built with `buildWorldPack`. The pack is seeded with `seedGenesis` and the state file
  is written exclusively. An artifact and the directory it was built from give byte-identical files.
  `result` carries the genesis bundle's `artifact`, `epoch`, `clock`, `cognitiveSeeds`,
  `genesisCommandId`, `seedCommands`, `schedules`, `events`, `decisionTraces`, `seedProjection`,
  `randomState`, `counters`, `initialStateHash`, `finalStateHash` and `bundleHash`, plus
  `stateBundleHash` (the written file's).
- `simulate command --state <bundle> --command '<json>'`: applies one command at the current simulated
  time and replaces the state file. `result` is `{ commandId, outcome, events, decisionTraces,
  scheduleMutations, randomState, counters, finalStateHash, stateBundleHash }`; the lists hold what this
  step added.
- `simulate advance --state <bundle> --to <sim-time>`: advances in fast-forward mode to `<sim-time>` and
  replaces the state file. `result` is `{ to, commandId, outcome, scheduledInputs, events, decisionTraces,
  scheduleMutations, ruleEvaluations, ruleIntents, ruleFirings, ruleDisposition, remainingSchedule,
  nextDueAt, randomState, counters, finalStateHash, stateBundleHash }`. The lists hold what this step
  added. `ruleFirings` are the firings it ran or suppressed, each with its
  [disposition](scenarios.md#rules). `ruleDisposition` is `executed`, or `recorded-not-executed` for a
  state whose run has rules off. `remainingSchedule` and `nextDueAt` describe the schedule after the step.
- `simulate verify --bundle <bundle>`: `result` is `{ bundleHash, finalStateHash, steps }`.

`counters` is `{ steps, commands, events, decisions, scheduleMutations, scheduledInputs, ruleEvaluations,
remainingSchedule }`, cumulative over the run.

`command` and `advance` first verify the state file as `verify` does and refuse one that does not
verify. The file is replaced only when the step is accepted; otherwise it is left byte-unchanged.

### Value forms

- `--command` is inline JSON `{ "type": <string>, "version": <integer>, "payload": <object> }` in SDK
  resource JSON conventions: a bigint is `{"$bigint":"<n>"}`, numbers are safe integers. Anything else is
  `MALFORMED_VALUE` at `--command`. An uncatalogued command (`UNCATALOGUED_COMMAND`) or a kernel refusal
  exits 1.
- `--to` is an absolute decimal integer of simulation milliseconds (`0`, or digits without a leading
  zero). Anything else is `MALFORMED_VALUE` at `--to`. A target not after the current time exits 1 with
  `TARGET_NOT_AFTER_CURRENT` at `--to`.

### Exit codes by command

| Command | 0 | 1 | 2 | 3 |
| --- | --- | --- | --- | --- |
| `seed` | state written | SDK or seed refusal | `--out` exists or cannot be created | `--pack` missing, not canonical bytes, not a pack artifact |
| `command` | step applied | library or kernel refusal; state does not verify | `--command` malformed | `--state` missing, not canonical bytes, not a state |
| `advance` | step applied | target not after current time; library or kernel refusal; state does not verify | `--to` malformed; `--state` cannot be replaced | as `command` |
| `verify` | state verifies | verification failure | none | `--bundle` missing, not canonical bytes, not a state |

### Verification

`verify` checks in order and stops at the first failure:

1. `bundleHash` against the file contents: `BUNDLE_HASH_MISMATCH` at `bundle.bundleHash`.
2. The embedded `pack` against its artifact reference (hash, rebuilt source, every field):
   `BUNDLE_FIELD_MISMATCH` at `bundle.pack`.
3. The embedded `genesis`, with `verifyGenesisBundle` against the embedded pack. `BUNDLE_HASH_MISMATCH`
   and `BUNDLE_FIELD_MISMATCH` are reported at `bundle.genesis.<field>`; other refusals pass through.
4. The recorded steps, re-run with `runScenario` (refusals pass through). A different `run` is
   `BUNDLE_FIELD_MISMATCH` at `bundle.run`; a different `finalStateHash` is the same code at
   `bundle.finalStateHash`.
