# Clockgrove

<img src="assets/brand/clockgrove/web/icon-192.png" width="96" height="96" alt="Clockgrove mark: tree rings with a twig and a leafy branch for clock hands">

Clockgrove is an open-source engine for persistent worlds: places that keep time, change while nobody watches, remember what happened, and can say why. It is a library and toolchain you embed and run in your own cloud account, not a hosted service. Each generated world lives in its own Git repository. Its package manifest and lockfile pin an exact release of the Clockgrove toolchain from npm.

## Choose a package

| Package | Start here to… |
| --- | --- |
| [create-clockgrove](https://www.npmjs.com/package/create-clockgrove) | Start a new world from a brief and play through its first quest. |
| [clockgrove](https://www.npmjs.com/package/clockgrove) | Make, test and run worlds locally with the Clockgrove command-line tool. |
| [@clockgrove/client](https://www.npmjs.com/package/@clockgrove/client) | Connect an app or game to a running world and follow its changes. |

Follow the [new world quick start](packages/create-clockgrove/README.md) for a working example. In a fresh clone of a generated world, run `npm ci --ignore-scripts` to restore its locked dependencies.

## How it works

- A world is born from a **world pack**: an immutable, versioned definition of its spaces, actors, rules and policies.
- A deterministic kernel computes physical facts: weather, food, movement, perception, decisions. It reads no wall clock and no unseeded randomness.
- Every change is a typed **command**. It is authorized and validated, then committed as **events** or refused with a reason.
- The PostgreSQL **journal** of events is the one durable truth. Everything else is rebuilt from it, and replay verifies it.
- Language models reason and propose through the model gateway. They never decide what is physically true.
- The runtime runs a world on Cloudflare Workers, or in workerd locally. Clients connect through the scene protocol with a client SDK.

## Quick start

To work on the engine itself, you need Linux, Git, and Node.js 24.21.0 with Corepack. `mise install` provides the Node.js and pnpm versions pinned in `mise.toml`.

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
- `--to` is an absolute simulation time in milliseconds. The fixture clock starts at `8640000000`.
- `advance` returns each inhabitant's decision trace: its candidates, and why any was excluded.
- `verify` replays the recorded steps and exits 0 with `"status":"ok"`.
- Each command also prints a Node.js `ExperimentalWarning` about loading TypeScript on stderr. It is harmless.

The [CLI reference](packages/simulator/docs/cli.md) covers every command, output field and exit code.

To run a local world that any client can connect to, you also need PostgreSQL 18 (any minor release) with pgvector 0.8.6 or later in 0.8 on `PATH`:

```bash
pnpm dev:world
```

When the world accepts connections, it prints one JSON line: the origin, the world's scope, and an owner and a player credential. Ctrl-C removes everything it made. Watch the world with the plain-text client:

```bash
CLOCKGROVE_CREDENTIAL=<player credential> pnpm text-client --tenant <id> --world <id> --timeline <id> --space <id>
```

## Where to go next

- [Documentation index](docs/clockgrove-documentation-index.md): authority order, fixed decisions, terms, and a map of every document.
- [Protocols](docs/protocols/): wire and cross-package contracts, such as the [scene protocol](docs/protocols/scene-protocol.md).
- [World inputs](docs/protocols/world-presentation.md): defining how a world looks and plays.
- [Development runbook](docs/runbooks/development.md): tools, checks, and the [local world](docs/runbooks/development.md#local-world) with its options.
- [Testing runbook](docs/runbooks/testing.md): test rules and the test budget.
- [Database](docs/runbooks/database.md), [journal and replay](docs/runbooks/journal-replay.md), [runtime](docs/runbooks/runtime.md) and [infrastructure](docs/runbooks/infrastructure.md) runbooks.
- [Client SDK](packages/client/README.md): connecting, following a scene and sending commands.
- [Simulator](packages/simulator/README.md) and [world-pack SDK](packages/world-pack-sdk/README.md): seeding, scenarios and writing packs.
- [AGENTS.md](AGENTS.md): repository rules and the per-package documentation map.
- [CONTRIBUTING.md](CONTRIBUTING.md): how changes are made. No outside pull requests before 1.0; issues are welcome.
- [SECURITY.md](SECURITY.md): report a vulnerability privately.
- [BRAND.md](BRAND.md) and [STYLE.md](STYLE.md): brand and visual style.
- [Wave plans](docs/waves/): planned work. [GitHub Issues](https://github.com/clockgrove/clockgrove/issues) hold live status.

## License

[MIT](LICENSE). The Clockgrove name and logo are trademarks, [not covered by it](assets/brand/clockgrove/README.md). [provenance.json](provenance.json) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) record content that is not original Clockgrove work.
