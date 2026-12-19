# World toolchain

`clockgrove` 0.6.0 targets Clockgrove scene protocol 1. Its packed
`package.json` records this as `"clockgroveProtocolVersion": 1`.

From a world repository with a `world-brief.yaml`, install the staged tarball and run the
local commands. Choose fresh output paths for the source pack and compiled artifact.

```sh
npm install /path/to/output/clockgrove-0.6.0.tgz
npx --no-install clockgrove brief check --brief world-brief.yaml
npx --no-install clockgrove pack from-brief --brief world-brief.yaml --out pack
npx --no-install clockgrove pack build --pack pack --out artifact.json
npx --no-install clockgrove-web --pack pack --artifact artifact.json --out web --test
```

For a private game, use a source pack with a visitor policy. Put `game.json` beside
`manifest.json` with the game's win condition. For example, to win by entering a space
named `beacon.gallery`, use `{"win":{"kind":"moved","spaceId":"beacon.gallery"}}`.
Substitute a space ID from your pack.

```sh
npx --no-install clockgrove pack winnability --pack pack
```

A successful check returns the shortest winning action sequence in `result.walkthrough`.
On failure, inspect `refusal.code` in the JSON output.

To check a source pack with scenarios and committed goldens, install the exact Wrangler peer
on a workerd-compatible machine. Both `pack check` and `world dev` require it.

```sh
npm install --save-dev --save-exact wrangler@4.171.0
npx --no-install clockgrove pack check --pack pack
```

The check compares scenario results across Node and workerd and against the pack's goldens.
Read `result.reports` on success. Fail CI on any nonzero exit. For a `golden-match` refusal,
review `goldens/*.actual.json` before changing a reference.

To play a local world, put PostgreSQL 18 with pgvector 0.8.6 or later in the 0.8 series
on `PATH`. Run `npx clockgrove world dev --pack pack --port 0` or start the installed
executable directly so it receives shutdown signals.

```sh
./node_modules/.bin/clockgrove world dev --pack pack --port 0
```

Read the single `clockgrove.world.ready` JSON line on stdout. Connect with
`@clockgrove/client` using `sceneSocket(ready.scope, async () => ready.player.credential, ready.origin)`.
Keep the credentials private. Ctrl-C or SIGTERM stops the loopback world and removes its shared data.

To [inspect the world](docs/distribution.md#owner-inspection), connect an MCP client to
`ready.mcpUrl` with `ready.owner.credential` as the bearer token. Start with `world_journal`
and pass an event ID to `event_why` to see what caused it.

For private games, run `clockgrove world dev` with a pack that declares a visitor policy.
Send `POST /v1/private-games` to the ready origin. Save the returned `answer.gameId` and
guest bearer `token` to resume play. Private games persist across server restarts in
`$XDG_STATE_HOME/clockgrove/private-games` (default `~/.local/state/clockgrove/private-games`).

Use `@clockgrove/client` to talk to the private-games HTTP API. For MCP play,
the `clockgrove/text` MCP server uses the same SDK and HTTP API.

All commands require Node.js 24.21.0 or newer.
Serve browser output with a static server. `--test` includes the template's quest and feedback
harness; omit it for normal output. No browser is downloaded or launched by this package.

To stage the tarball from the engine workspace, run
`pnpm --filter clockgrove release:pack -- /path/to/output`.

## Subsystem contracts

- [Distribution contract](docs/distribution.md)
