# @clockgrove/simulator

Deterministic simulation: seed genesis from built world-pack artifacts, run declarative kernel
scenarios and check committed packs, headlessly through the `clockgrove` CLI.

## API

| Export | What it does |
| --- | --- |
| `createSimulatorPackPorts({ sha256 })` | `WorldPackPorts` for building seedable artifacts: kernel `canonicalBytes`, supplied `sha256` and the `commandCatalog` of `worldRegistryIdentity().commands`. |
| `seedGenesis(input, { sha256 })` | Takes exactly `{ artifact, source }`. Resolves to `{ ok: true, value: { bundle, bytes } }` or `{ ok: false, error: { code, path, message } }`. Never throws, runs no pack code, uses no clock, randomness or I/O. `bundle` is deeply frozen; `bytes` is `canonicalBytes(bundle)`. See [Genesis](docs/genesis.md). |
| `previewSeedProjection(source, { sha256 })` | Resolves to `{ ok: true, value: { actual } }`, the seed projection hash the source produces, ignoring its `expectedSeedProjectionHash`. Pack authors use it to record that hash. Refusals match `seedGenesis`. |
| `verifyGenesisBundle(input, { sha256 })` | See [Verification](docs/verification.md). |
| `runScenario({ artifact, source, scenario }, { sha256 })` | Returns a canonical scenario bundle. See [Scenarios](docs/scenarios.md). |
| `createInMemoryWorldHost(input, { sha256 })` | Builds a sequential local host from artifact, source and genesis. See [In-page host](docs/in-page-host.md). |

## Subsystem contracts

- [Private games](docs/private-game.md) via `createPrivateGameWorld`.
- [Rounds](docs/rounds.md) via `createRoundTable`.
- [Breakage](docs/breakage.md): things crack, break and are mended.
- [Structures](docs/structures.md): parts hold each other up, or fall.
- [In-page host](docs/in-page-host.md): bounded command submission, detached snapshots, loopback scene setup and single-player limits.
- [Genesis](docs/genesis.md): genesis bundles, seeding and seed projection.
- [Verification](docs/verification.md): genesis bundle checks.
- [Scenarios](docs/scenarios.md): scenario documents, steps, rules, assertions and bundles.
- [Incremental execution](docs/incremental-execution.md): internal sessions.
- [Pack conformance](docs/conformance.md): pack layout under `worlds/`, shared suite, reference review
  and external worlds.
- [Made worlds](docs/made-worlds.md): `pack make`, worlds made from a generator and a seed.
- [World brief](docs/world-brief.md): the `world-brief/1` schema, defaults and authoring check.
- [CLI](docs/cli.md): `clockgrove` output, exit codes and commands.
- [Refusal codes](docs/refusal-codes.md).
- [Away report](docs/away-report.md).

## Package boundary

- `src/` may depend only on `@clockgrove/contracts`, `@clockgrove/domain`, `@clockgrove/kernel` and
  `@clockgrove/world-pack-sdk` (dependency-cruiser rule `simulator-depends-only-inward`).
  `scripts/check-boundaries.mjs` forbids ambient nondeterminism in `src/`.
- The CLI lives in `cli/` and may do I/O. Rule `cli-depends-only-inward` lets it import only its own
  files, contracts, domain, kernel, the world-pack SDK, simulator sources, Node built-ins and the root
  `wrangler`, `yaml` and Ajv. A committed negative fixture proves `@clockgrove/testkit`, `@clockgrove/application`,
  `@clockgrove/persistence` and `apps/` are rejected.

[word-budget]: # (394)
