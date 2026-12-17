# World toolchain

`@clockgrove/world-toolchain` 0.3.0 targets Clockgrove scene protocol 1. Its packed
`package.json` records this as `"clockgroveProtocolVersion": 1`.

From a world repository with a `world-brief.yaml`, install the staged tarball and run the
local commands. Choose fresh output paths for the source pack and compiled artifact.

```sh
npm install /path/to/output/clockgrove-world-toolchain-0.3.0.tgz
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
on a workerd-compatible machine. Only `pack check` requires it.

```sh
npm install --save-dev --save-exact wrangler@4.171.0
npx --no-install clockgrove pack check --pack pack
```

The check compares scenario results across Node and workerd and against the pack's goldens.
Read `result.reports` on success. Fail CI on any nonzero exit. For a `golden-match` refusal,
review `goldens/*.actual.json` before changing a reference.

All commands require Node.js 24.21.0 or newer.
Serve browser output with a static server. `--test` includes the template's quest and feedback
harness; omit it for normal output. No browser is downloaded or launched by this package.

To stage the tarball from the engine workspace, run
`pnpm --filter @clockgrove/world-toolchain release:pack -- /path/to/output`.

## Subsystem contracts

- [Distribution contract](docs/distribution.md)
