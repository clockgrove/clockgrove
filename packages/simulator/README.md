# @clockgrove/simulator

Deterministic simulation: seed genesis from built world-pack artifacts, run declarative kernel
scenarios and check committed packs, headlessly through the `clockgrove` CLI.

[word-budget]: # (23)

## API

| Export | What it does |
| --- | --- |
| `createSimulatorPackPorts({ sha256 })` | `WorldPackPorts` for building seedable artifacts: kernel `canonicalBytes`, supplied `sha256` and the `commandCatalog` of `worldRegistryIdentity().commands`. |
| `seedGenesis(input, { sha256 })` | Takes exactly `{ artifact, source }`. Resolves to `{ ok: true, value: { bundle, bytes } }` or `{ ok: false, error: { code, path, message } }`. Never throws, runs no pack code, uses no clock, randomness or I/O. `bundle` is deeply frozen; `bytes` is `canonicalBytes(bundle)`. See `docs/genesis.md`. |
| `previewSeedProjection(source, { sha256 })` | Resolves to `{ ok: true, value: { actual } }`, the seed projection hash the source produces, ignoring its `expectedSeedProjectionHash`. Pack authors use it to record that hash. Refusals match `seedGenesis`. |
| `verifyGenesisBundle(input, { sha256 })` | See `docs/verification.md`. |
| `runScenario({ artifact, source, scenario }, { sha256 })` | Returns a canonical scenario bundle. See `docs/scenarios.md`. |
| `createInMemoryWorldHost(input, { sha256 })` | Builds a sequential local host from artifact, source and genesis. See `docs/in-page-host.md`. |

[word-budget]: # (174)

## Subsystem contracts

Each subsystem's contract is a file in [docs](docs/), named by subject.

[word-budget]: # (14)

## Package boundary

- `src/` may depend only on `@clockgrove/contracts`, `@clockgrove/domain`, `@clockgrove/kernel` and
  `@clockgrove/world-pack-sdk` (dependency-cruiser rule `simulator-depends-only-inward`).
  `scripts/check-boundaries.mjs` forbids ambient nondeterminism in `src/`.
- The CLI lives in `cli/` and may do I/O. Rule `cli-depends-only-inward` lets it import only its own
  files, contracts, domain, kernel, the world-pack SDK, simulator sources, Node built-ins and the root
  `wrangler`, `yaml` and Ajv. A committed negative fixture proves `@clockgrove/testkit`, `@clockgrove/application`,
  `@clockgrove/persistence` and `apps/` are rejected.

[word-budget]: # (71)
