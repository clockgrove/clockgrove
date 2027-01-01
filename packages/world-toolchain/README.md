<img src="https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png" width="120" height="120" alt="Clockgrove: a smiling slice of tree as a clock, with a twig and a leafy branch for hands">

# clockgrove

[![npm](https://img.shields.io/npm/v/clockgrove)](https://www.npmjs.com/package/clockgrove)
[![Downloads](https://img.shields.io/npm/dm/clockgrove)](https://www.npmjs.com/package/clockgrove)
[![Quality](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml/badge.svg)](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml)
[![Node](https://img.shields.io/node/v/clockgrove)](https://www.npmjs.com/package/clockgrove)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/clockgrove/clockgrove/blob/main/LICENSE)

Use the Clockgrove command-line tool to make, test and run worlds locally.

## Quick start

In an empty directory, turn the [Lantern garden brief](https://github.com/clockgrove/clockgrove/blob/main/packages/create-clockgrove/plugin/skills/make-a-world/references/brief.yaml)
into a playable world:

```sh
curl -fsSLO https://raw.githubusercontent.com/clockgrove/clockgrove/main/packages/create-clockgrove/plugin/skills/make-a-world/references/brief.yaml
npm install --save-dev clockgrove
npx clockgrove brief check --brief brief.yaml
npx clockgrove pack from-brief --brief brief.yaml --out pack
npx clockgrove pack build --pack pack --out artifact.json
npx clockgrove-web --pack pack --artifact artifact.json --out web
```

Serve `web/` with a static server to play. Edit the [brief](https://github.com/clockgrove/clockgrove/blob/main/packages/simulator/docs/world-brief.md)
and choose fresh output paths to build your own world.

## What's in the box

- Validate a brief, generate editable source in `pack/` and compile it into a single artifact.
- Build a browser game with `clockgrove-web`. Add `--test` for the quest and feedback harness.
- Find a winning route for a living [game](https://github.com/clockgrove/clockgrove/blob/main/docs/world-and-play.md#game) with `npx clockgrove pack winnability --pack pack`.
  Declare a living game with a winning ending in the visitor policy. If it declares several games, select one with `--game <id>`. Read `result.walkthrough` or `refusal.code`.
  Run `npx clockgrove pack winnability-worst-case --pack pack` to require a forced win.
- List visible facts and possible values by thing and place with `npx clockgrove pack visible --pack pack`.
- Compare scenarios across Node and workerd against committed goldens with `npx clockgrove pack check --pack pack`.

### Run a local world

From the same directory, install the matching Wrangler peer and serve the pack on a free loopback port:

```sh
npm install --save-dev "wrangler@$(node -p "require('clockgrove/package.json').peerDependencies.wrangler")"
npx clockgrove world dev --pack pack --port 0
```

For local turn pictures, set `WORLD_MEDIA='{}'` when running `clockgrove world dev`
or [load a picture style with `--media-file`](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#pictures-in-the-worlds-style).
The first media launch downloads the matching factory with npm. If a local factory
comes from a different engine revision, run the exact install command in the error.

The `clockgrove.world.ready` JSON line contains the origin, scope and player credential
for your client. Keep it private. Press Ctrl-C to stop. Run the same command again
to resume from `saveDirectory`. Keep that folder private. To try pack changes without
touching the save, add `--ephemeral`. That session disappears when you stop.

To test a reminder, use the ready line as `ready` and jump the whole local runtime
ahead by 15 minutes. This runs due alarms and checks for away news. The offset
lasts until shutdown. Resume a paused game before testing its running deadlines.

```js
const response = await fetch(new URL("/v1/runtime/clock/advance-wall", ready.origin), {
  method: "POST", headers: { authorization: `Bearer ${ready.owner.credential}`, "content-type": "application/json" },
  body: JSON.stringify({ ...ready.scope, spanMs: 15 * 60_000 }),
});
if (!response.ok) throw new Error(await response.text());
```

To test object settlement, start the world as its owner with
`npx clockgrove world dev --pack pack --port 0 --grant-player-move-object`.
This grants `runtime:world-move-object` only to `player` for this run. Use
`player.credential` to send the settled pose against the observed scene revision.
Without the flag, the runtime refuses the settle with `runtime-grant-missing`.

For [owner inspection](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#owner-inspection),
connect an MCP client to `ready.mcpUrl` with `ready.owner.credential`. Start with
`world_journal` and pass an event ID to `event_why` to see what caused it.

### Preview your media

Run these from the folder containing `pack/` and `picture/look.json`. Substitute a place name or id
from your visitor policy. Use `--pack DIR` or `--media-file picture/style.json` for other paths.

```sh
npx clockgrove media draw "Chart gallery" --out gallery.png
npx clockgrove media sound "Chart gallery"
npx clockgrove media check gallery.png
npx clockgrove media check voice-memo.m4a
npx clockgrove media paint "Chart gallery" --limit-microusd 360000
npx clockgrove media scenes --limit-microusd 360000
npx clockgrove media line "Welcome home." --limit-microusd 35000
```

![A newcomer in Chart gallery, drawn in ink](https://raw.githubusercontent.com/clockgrove/clockgrove/main/packages/world-toolchain/lighthouse.png)

The lighthouse example prints “You are in Chart gallery, in daylight.” Sound saves `sound.mp3` with a printed transcript. Without a look you get a plain map. Without sounds or radio you hear wind. Pick fresh filenames with `--out`.

Scenes paints empty-handed newcomer views and playtest goldens under one limit. Use zero for an offline inventory, the world's `--media-file` or `WORLD_MEDIA` for its look and routes, and `--referee-script FILE` for recorded rulings. For ruled plays, commit the script as `playtest-rulings.json` at the pack root. Scenes, the deploy plan and deployment read it automatically. An explicit `--referee-script` overrides it for painting. Review pairs in `picture/scenes/`. Rerun to fill gaps or pass `--repaint "Chart gallery"` or `--repaint KEY` to replace one. Remove both files of an obsolete or damaged pair together.

Paid scenes, paint and line require `AI_GATEWAY_API_KEY` and a limit each time ($0.36 and $0.14 above, a painting usually bills about $0.12). Review [route prices](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/settings.md) first.
Keep the full limit reserved if spending is unknown. If the limit is too low, `paint` returns the same drawing shown above for `draw`.
Check prints the open-world refusal or accepted words using your pack’s filters.
It defaults to zero budget. To send M4A audio to providers, supply the same key and limit. Photos default to off. Also pass `--allow-unmatched-photos` and set `ANTHROPIC_API_KEY`, `AWS_REGION`,
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.

### Playtest a world

With Claude Code on PATH and `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` set, run
`npx clockgrove world playtest --pack pack --app claude-code --runs 2`.
Each attempt uses your Claude account and saves a JSON record in `playtests/`.
Add `--time-limit SECONDS` (default 600) to bound each agent session (world start-up has
ten minutes); each attempt prints
`won`, `played without winning`, `ran out of time` or `agent failed (<reason>)`.
The command succeeds if at least one attempt wins.
Run `npx clockgrove world playtest cost` to compare agent, world and judge costs
and tokens offline. Use `--set ID` with a saved [setId](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#agent-playtests)
to select one invocation.
Run `npx clockgrove world playtest compare <before> <after>` with two set IDs or
folders to see which measures improved, got worse or stayed within noise.
Run `npx clockgrove world playtest save --pack pack --record playtests/<runId>.json` to keep
a win as a [playtest golden](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#playtest-goldens),
then `npx clockgrove world playtest replay --pack pack` to replay every golden without a model key.

To watch several players at once, give a goals file and a player count, for example
`npx clockgrove world playtest --pack pack --app claude-code --goals goals.json --players 6 --shared`.
The players share one world (with `--shared`, its shared space) and the run saves
`playtests/<setId>/report.json` with each player's outcome and any
[perception violations](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#group-playtests).

### Test a client against the example worlds

With the same Wrangler peer installed, run the bundled reference world to test scenes,
talk to `fixture.keeper` and exercise client flows without an engine checkout.

```sh
npx clockgrove world dev --example reference --scenario showcase --port 0
```

Other starting states include `runs`, `grants` and `approvals`. To customize the world
for a test, copy the pack from your project root, edit the copy and run it locally.

```sh
cp -R node_modules/clockgrove/examples/reference my-world
npx clockgrove world dev --pack my-world --port 0
```

To test how a client presents a pack other than the reference one, run the bundled
Fixture World. It has no scenarios and starts at genesis. Copy
`node_modules/clockgrove/examples/fixture` the same way to customize it.

```sh
npx clockgrove world dev --example fixture --port 0
```

## Requirements

Node.js 24 or newer and curl for the example download. The CLI needs no Git, Git LFS
or Chromium installation. Both `pack check` and `world dev` need Wrangler and a workerd-compatible
machine. For `world dev`, put PostgreSQL 18 with pgvector 1.0.x or 0.8.6+ on `PATH`
(Debian or Ubuntu with PGDG's repository: `apt-get install postgresql-18 postgresql-18-pgvector`).
Saved worlds use password authentication on a free `127.0.0.1` PostgreSQL port.

## Stability

In 0.x, commands and pack formats can change between minor releases.
From 1.0.0 onward, breaking changes require a new major version.

## Subsystem contracts

[Contracts](https://github.com/clockgrove/clockgrove/tree/main/packages/world-toolchain/docs) ·
[create-clockgrove](https://www.npmjs.com/package/create-clockgrove) ·
[@clockgrove/client](https://www.npmjs.com/package/@clockgrove/client)
