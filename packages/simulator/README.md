# @clockgrove/simulator

Deterministic world simulation. It seeds genesis bundles from built world-pack artifacts, runs
declarative scenarios against the kernel and checks committed packs. The `clockgrove` CLI runs these
headlessly.

## API

| Export | What it does |
| --- | --- |
| `createSimulatorPackPorts({ sha256 })` | The `WorldPackPorts` to build seedable artifacts with: kernel `canonicalBytes`, the given `sha256` and the `commandCatalog` of `worldRegistryIdentity().commands`. |
| `seedGenesis(input, { sha256 })` | Takes exactly `{ artifact, source }`. Resolves to `{ ok: true, value: { bundle, bytes } }` or `{ ok: false, error: { code, path, message } }`. Never throws, runs no pack code, uses no clock, randomness or I/O. `bundle` is deeply frozen; `bytes` is `canonicalBytes(bundle)`. See [Genesis](docs/genesis.md). |
| `previewSeedProjection(source, { sha256 })` | Resolves to `{ ok: true, value: { actual } }`, the seed projection hash the source produces, ignoring its `expectedSeedProjectionHash`. Pack authors use it to record that hash. Refusals match `seedGenesis`. |
| `verifyGenesisBundle(input, { sha256 })` | See [Verification](docs/verification.md). |
| `runScenario({ artifact, source, scenario }, { sha256 })` | Runs a scenario and returns a canonical scenario bundle. See [Scenarios](docs/scenarios.md). |
| `createInMemoryWorldHost(input, { sha256 })` | Builds a sequential local host from artifact, source and genesis. See [In-page host](docs/in-page-host.md). |

## Subsystem contracts

- [In-page host](docs/in-page-host.md): bounded command submission and detached snapshots.
- [Genesis](docs/genesis.md): the genesis bundle, seeding and the seed projection.
- [Verification](docs/verification.md): verifying a genesis bundle.
- [Scenarios](docs/scenarios.md): the scenario document, steps, rules, assertions and the scenario bundle.
- [Incremental execution](docs/incremental-execution.md): internal sessions.
- [Pack conformance](docs/conformance.md): the pack layout under `worlds/`, the shared suite, reference
  review and external worlds.
- [World brief](docs/world-brief.md): the `world-brief/1` schema, defaults and authoring check.
- [CLI](docs/cli.md): the `clockgrove` executable, its output, exit codes and commands.
- [Refusal codes](docs/refusal-codes.md): the stable refusal codes.

## Package boundary

- `src/` may depend only on `@clockgrove/contracts`, `@clockgrove/domain`, `@clockgrove/kernel` and
  `@clockgrove/world-pack-sdk` (dependency-cruiser rule `simulator-depends-only-inward`).
  `scripts/check-boundaries.mjs` forbids ambient nondeterminism in `src/`.
- The CLI lives in `cli/` and may do I/O. Rule `cli-depends-only-inward` lets it import only its own
  files, contracts, domain, kernel, the world-pack SDK, simulator sources, Node built-ins and the root
  `wrangler`, `yaml` and Ajv. A committed negative fixture proves `@clockgrove/testkit`, `@clockgrove/application`,
  `@clockgrove/persistence` and `apps/` are rejected.
