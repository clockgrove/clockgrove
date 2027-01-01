<img src="assets/brand/clockgrove/web/icon-192.png" width="120" height="120" alt="A smiling slice of tree as a clock: a bare twig and a leafy branch are its hands">

# Clockgrove

[![npm](https://img.shields.io/npm/v/clockgrove)](https://www.npmjs.com/package/clockgrove)
[![Downloads](https://img.shields.io/npm/dm/clockgrove)](https://www.npmjs.com/package/clockgrove)
[![Quality](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml/badge.svg)](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml)
[![Node](https://img.shields.io/node/v/clockgrove)](https://www.npmjs.com/package/clockgrove)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Worlds that remember.**

Clockgrove is an open-source engine for persistent worlds: places that keep time, change while nobody watches, remember what happened, and can say why. Everyone who lives there is an agent, who perceives, remembers and decides from what they know. Agents choose, and the world decides what happens. It is a library and toolchain you embed and run in your own cloud account, not a service run for you. Each world lives in its own repository. The generator pins the Clockgrove toolchain from npm in the world's package manifest and lockfile. On a fresh clone, run `npm ci --ignore-scripts` to install it.

## Clockgrove on npm

- [create-clockgrove](https://www.npmjs.com/package/create-clockgrove) starts a new world from a brief and gives you a playable browser game.
- [clockgrove](https://www.npmjs.com/package/clockgrove) is the command-line tool for making, testing and running worlds locally.
- [@clockgrove/client](https://www.npmjs.com/package/@clockgrove/client) connects apps and games to a running world.
- [@clockgrove/media-factory](https://www.npmjs.com/package/@clockgrove/media-factory) makes a world's pictures, narration and sound, and checks them.

## How it works

- A world is born from a **world pack**: an immutable, versioned definition of its spaces, actors, rules and policies.
- A deterministic kernel computes physical facts: weather, food, movement, perception, decisions. It reads no wall clock and no unseeded randomness.
- Every change is a typed **command**. It is authorized and validated, then committed as **events** or refused with a reason.
- The PostgreSQL **journal** of events is the one durable truth. Everything else is rebuilt from it, and replay verifies it.
- Language models reason and propose through the model gateway. They never decide what is physically true.
- The runtime runs a world on Cloudflare Workers, or in workerd locally. Clients connect through the scene protocol with a client SDK.
- Every world is also a [remote MCP server](docs/protocols/mcp/guest-play.md). Connect an assistant such as Claude, alone or with friends, and say what you do in your own words.

## Quick start

To run the engine from source, set up a local checkout.

You need Linux, Git, and Node.js 26.15.0 with Corepack. `mise install` provides the Node.js and pnpm versions pinned in `mise.toml`.

```bash
git clone https://github.com/clockgrove/clockgrove.git
cd clockgrove
corepack enable
pnpm install --frozen-lockfile --ignore-scripts
```

Run the fixture world headlessly: seed it, make it rain, advance one hour, then verify it by replay.

```bash
cg() { node packages/simulator/cli/clockgrove.mjs "$@"; }
STATE="$(mktemp -d)/fixture.state"
cg simulate seed --pack worlds/fixture/reference --out "$STATE"
cg simulate command --state "$STATE" \
  --command '{"type":"world.weather.set","version":2,"payload":{"rainIntensity":9000}}'
cg simulate advance --state "$STATE" --to 8643600000
cg simulate verify --bundle "$STATE"
```

- Each command prints one JSON document on stdout.
- `--to` is an absolute [simulation time](docs/world-and-play.md#time) in milliseconds. The fixture clock starts at `8640000000`.
- `advance` returns each inhabitant's decision trace: its candidates, and why any was excluded.
- `verify` replays the recorded steps and exits 0 with `"status":"ok"`.
- Each command also prints a Node.js `ExperimentalWarning` about loading TypeScript on stderr. It is harmless.

The [CLI reference](packages/simulator/docs/cli.md) covers every command, output field and exit code.

To run a local world that any client can connect to, you also need PostgreSQL 18 (any minor release) with pgvector 1.0.x or 0.8.6+ on `PATH`:

```bash
pnpm dev:world
```

When the world accepts connections, it prints one JSON line: the origin, the world's scope, and an owner and a player credential. Ctrl-C keeps the world in `saveDirectory`. Use `--ephemeral` for a disposable run. Watch the world with the plain-text client:

```bash
CLOCKGROVE_CREDENTIAL=<player credential> pnpm text-client --tenant <id> --world <id> --timeline <id> --space <id>
```

## Where to go next

- [Documentation index](docs/clockgrove-documentation-index.md): authority order, fixed decisions, terms, and a map of every document.
- [Protocols](docs/protocols/): wire and cross-package contracts, such as the [scene protocol](docs/protocols/scene-protocol.md).
- [World inputs](docs/protocols/world-presentation.md): world files, art and asset identifiers.
- [Development runbook](docs/runbooks/development.md): tools, checks, and the [local world](docs/runbooks/development.md#local-world) with its options.
- [Testing runbook](docs/runbooks/testing.md): test rules and the test budget.
- [Database](docs/runbooks/database.md), [journal and replay](docs/runbooks/journal-replay.md), [runtime](docs/runbooks/runtime.md) and [infrastructure](docs/runbooks/infrastructure.md) runbooks.
- [Client SDK](packages/client/README.md): connecting, the plain-text client and the conformance suite.
- [Simulator](packages/simulator/README.md) and [world-pack SDK](packages/world-pack-sdk/README.md): seeding, scenarios and writing packs.
- [AGENTS.md](AGENTS.md): repository rules and the per-package documentation map.
- [CONTRIBUTING.md](CONTRIBUTING.md): how changes are made. No outside pull requests before 1.0; issues are welcome.
- [SECURITY.md](SECURITY.md): report a vulnerability privately.
- [BRAND.md](BRAND.md) and [STYLE.md](STYLE.md): brand and visual style.
- [Clockgrove 1.0 release bar](docs/release-bar.md) lists the required evidence. [GitHub Issues](https://github.com/clockgrove/clockgrove/issues) hold live status.

## License

[MIT](LICENSE). The Clockgrove name and logo are trademarks, [not covered by it](assets/brand/clockgrove/README.md). [provenance.json](provenance.json) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) record content that is not original Clockgrove work.
