![Clockgrove mark](https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png)

# clockgrove

Make, test and run worlds locally with the Clockgrove command-line tool.

## Quick start

Build a lighthouse world in an empty directory. The brief describes the keeper, the rooms and the rules that govern them.

```sh
curl -fsSLO https://raw.githubusercontent.com/clockgrove/clockgrove/main/worlds/fixture/world-brief.yaml
npm install clockgrove
npx clockgrove brief check --brief world-brief.yaml
npx clockgrove pack from-brief --brief world-brief.yaml --out pack
npx clockgrove pack build --pack pack --out artifact.json
```

Edit the source in `pack/`. Build to a fresh filename each time to keep your previous artifact. A failed command returns a nonzero exit code and explains the refusal in its JSON output.

## What's in the box

- **Authoring** — Validate a [world brief](https://github.com/clockgrove/clockgrove/blob/main/packages/simulator/docs/world-brief.md), generate editable source and compile it into a world pack.
- **Browser builds** — Run `npx clockgrove-web --pack pack --artifact artifact.json --out web` and serve `web/` with a static server. Add `--test` when you need the quest replay controls.
- **Game checks** — For a pack with a visitor policy and a win condition in `game.json`, run `npx clockgrove pack winnability --pack pack`. Look for the shortest winning sequence in `result.walkthrough`.
- **Runtime checks** — For packs with scenarios and saved expected results, `npx clockgrove pack check --pack pack` compares Node and workerd runs with those results.

## Run locally

For `world dev` and `pack check`, install the Wrangler version required by your installed toolchain. Local play also needs PostgreSQL and pgvector.

```sh
npm install --save-dev "wrangler@$(node -p "require('clockgrove/package.json').peerDependencies.wrangler")"
npx clockgrove world dev --pack pack --port 0
```

Wait for the `clockgrove.world.ready` line. It gives you the local origin, scope and credentials for the client. Keep the line private and give each player only their own credential. Press Ctrl-C to stop the server.

## Requirements

Use Node.js 24.21.0 or newer. Runtime checks need a workerd-compatible system. Put PostgreSQL 18 with pgvector 0.8.6 or later in the 0.8 series on `PATH` for local play. Building a pack needs no Git, Git LFS or Chromium.

## Stability and docs

Before 1.0, commands and output formats can change between minor releases. Commit your lockfile so everyone builds with the same toolchain.

- [Command and distribution guide](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md)
- [create-clockgrove](https://www.npmjs.com/package/create-clockgrove) starts a world in a new repository.
- [@clockgrove/client](https://www.npmjs.com/package/@clockgrove/client) connects your game to a running world.
