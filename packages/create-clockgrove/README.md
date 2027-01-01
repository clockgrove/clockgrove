<img src="https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png" width="120" height="120" alt="Clockgrove: a smiling slice of tree as a clock, with a twig and a leafy branch for hands">

# create-clockgrove

[![npm](https://img.shields.io/npm/v/create-clockgrove)](https://www.npmjs.com/package/create-clockgrove)
[![Downloads](https://img.shields.io/npm/dm/create-clockgrove)](https://www.npmjs.com/package/create-clockgrove)
[![Quality](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml/badge.svg)](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml)
[![Node](https://img.shields.io/node/v/create-clockgrove)](https://www.npmjs.com/package/create-clockgrove)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/clockgrove/clockgrove/blob/main/LICENSE)

Start a new Clockgrove world from a brief and play it in your browser.

## Quick start

Start in an empty directory with Node.js 24 or newer, Git and Git LFS.
Download a [lighthouse adventure](https://github.com/clockgrove/clockgrove/blob/main/worlds/fixture/world-brief.yaml)
as your starting point. The generator uses Chromium to play through the quest before committing your world.

```sh
curl -fsSLO https://raw.githubusercontent.com/clockgrove/clockgrove/main/worlds/fixture/world-brief.yaml
npx playwright-core install chromium
npm create clockgrove@latest -- --brief world-brief.yaml --dir my-world --author "World author"
cd my-world
npm run check
```

Edit `pack/` and run `npm run check` again to rebuild and replay. Run `node .clockgrove/replay-world.mjs --serve`
and open the printed local address to play. To tell a different story, change the [brief](https://github.com/clockgrove/clockgrove/blob/main/packages/simulator/docs/world-brief.md)
and create a world in a fresh directory.

## What's in the box

- A local Git repository with the brief, editable world pack and browser game.
- Assetgrove art direction based on your brief's preset. Add `--look file.json` to supply your own.
- A locked npm toolchain and a check that builds the game and replays the quest.

The generator preserves your Git identity. If none exists, `--author` sets a local name with
the placeholder address `world-author@users.invalid`. Your work stays local unless you opt into
[GitHub publishing](https://github.com/clockgrove/clockgrove/blob/main/packages/create-clockgrove/docs/scaffolding.md).

### Make a world with your agent

Install the tools globally, then install the skill from your workspace:

```sh
npm install --global create-clockgrove --ignore-scripts
make-a-world-install --harness codex
```

Start Codex and ask `$make-a-world` to turn your idea or picture into a world.
For Copilot, choose `--harness copilot-cli` and use `/make-a-world`. For Claude Code, choose
`--harness claude-code`, launch `claude --plugin-dir "$PWD/.clockgrove/make-a-world/plugin"`
and use `/make-a-world:make-a-world`. Keep the global installation in place so the skill can
find its tools. Installation refuses to overwrite an existing skill.

## Requirements

Node.js 24 or newer, Git, Git LFS and Chromium. To use your own Chromium,
set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. The example uses curl for the download.
Local generation needs no API key or GitHub account.

## Stability

In 0.x, generator options and the generated layout can change between minor releases.
From 1.0.0 onward, breaking changes require a new major version.

## Subsystem contracts

[Contracts](https://github.com/clockgrove/clockgrove/tree/main/packages/create-clockgrove/docs) ·
[clockgrove](https://www.npmjs.com/package/clockgrove) ·
[@clockgrove/client](https://www.npmjs.com/package/@clockgrove/client)
