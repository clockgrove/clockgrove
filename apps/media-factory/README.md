<img src="https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png" width="120" height="120" alt="Clockgrove: a smiling slice of tree as a clock, with a twig and a leafy branch for hands">

# @clockgrove/media-factory

[![npm](https://img.shields.io/npm/v/@clockgrove/media-factory)](https://www.npmjs.com/package/@clockgrove/media-factory)
[![Downloads](https://img.shields.io/npm/dm/@clockgrove/media-factory)](https://www.npmjs.com/package/@clockgrove/media-factory)
[![Quality](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml/badge.svg)](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml)
[![Node](https://img.shields.io/node/v/@clockgrove/media-factory)](https://www.npmjs.com/package/@clockgrove/media-factory)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/clockgrove/clockgrove/blob/main/LICENSE)

Text adventures left the pictures to your imagination. This one paints them, then checks its own work.

<img src="https://raw.githubusercontent.com/clockgrove/clockgrove/main/apps/media-factory/docs/cave.webp" width="100%" alt="Four block prints of a cave game, each lettered with its place: The Gullet with a lit lantern and 7 minutes of light, Drover's Hut with Corrie Tarrow and an unlit lantern, The Rim, and The Shingle with a humming stone">

Four scenes in the look of Cave Crawl, a Clockgrove game, painted by `clockgrove-media paint`. Every sign, person and lantern comes from the world. Other players are lettered "visitor": no model is sent their names. A second model reads each painting back, and one that doesn't match the turn is never shown.

## Quick start

Making your own world? [`npx clockgrove media`](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/README.md#preview-your-media) draws it from your pack and installs this package for you.

To use the command by itself, install it:

```sh
npm install @clockgrove/media-factory
```

Save this as `draw.mjs` and run `node draw.mjs`. It needs no key and costs nothing.

```js
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

// What one player sees this turn. A Clockgrove world answers with this.
const answer = {
  gameId: "cave", guestId: "you", turn: 7, score: 0, outcome: "playing", light: "lantern",
  look: {
    ok: true, spaceId: "cave.gullet", name: "The Gullet", description: "Wet black rock.",
    exits: [
      { name: "up", to: "cave.rim", destination: "The Rim" },
      { name: "down", to: "cave.shingle", destination: "The Shingle" },
    ],
    entities: [{ id: "rope", name: "Rope", description: "Old, but sound." }],
  },
  inventory: [{ id: "lantern", name: "Lantern", description: "Dented tin.", lit: true }],
  people: [],
};

const { stdout } = spawnSync("npx", ["clockgrove-media", "draw"], {
  input: `${JSON.stringify({ answer, format: "png" })}\n`,
  maxBuffer: 32 * 1024 * 1024,
});
const end = stdout.indexOf("\n");
console.log(JSON.parse(stdout.subarray(0, end)).alt);
writeFileSync("gullet.png", stdout.subarray(end + 1));
```

It saves a map of the turn as `gullet.png` and prints its description:

```text
You are in The Gullet, by lantern light. Ways out: up to The Rim, down to The Shingle. Here: Rope. You carry: Lantern (lit). With you: no one.
```

Add your game's look, described below, to draw it in your own style.

## What it makes

| Command | You get | Cost |
| --- | --- | --- |
| `draw` | A picture of the turn from your own pieces, a comic strip of several turns or a notebook board | Free |
| `paint` | The same turn painted in your style and checked | About $0.12 |
| `sound` with `clip` | The place and what just happened, mixed from recordings to an MP3 | Free |
| `sound` with `line` | A spoken line, checked against its script | About $0.0004 for two words |
| `sound` with `play` | The whole turn as a radio play | Per line, plus any new sounds |
| `check` | A yes or no on a player's photo or recording, with location and other metadata removed | Provider rates |

For a play, ambience or memory, pass `kept` as a map of sound names to paths in `files`. The sound set takes priority. If the full shelf exceeds the command limit, send the same job with `listSounds: true` and omit `making` and `kept`. The free reply lists `wanted` shelf names. Include only matching recordings in the paid command. When the command makes sounds, the header gives the clip byte `length` (zero for an unsent play) and a `made` list of `name`, `type` and byte `length`. Save the recordings following the clip in list order and reuse them with the same sound model.

Costs are what we were billed in December 2026. Every picture comes with a description and every sound with a transcript.

## It can't surprise you

- **You set the limit.** Each paid job carries a hard cap. A job that can't fit is refused before any call. The answer states what was spent.
- **It falls back.** If a painting fails its check, runs out of time or doesn't fit the budget, you get the drawing and the reason.
- **It keeps nothing.** One job in, one answer out. No server, database or files. Your world keeps the results.
- **It spoils nothing.** A picture shows only what that player can see. In the dark, you get the dark.

## Give it your style

Pass a `look` with a style in words and your own SVG or PNG pieces. The four prints above use 19 small SVG files and one sentence that starts "A bold hand-cut block print". [Pictures in the world's style](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#pictures-in-the-worlds-style) shows how to make one.

Painting, speech and generated sounds need a [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) key in `AI_GATEWAY_API_KEY`. The gateway bills you directly. Review the [example prices](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/settings.md#turn-media) before you spend.

## Learn more

- [Every command and its input](https://github.com/clockgrove/clockgrove/blob/main/apps/media-factory/docs/commands.md)
- [Turn on media in a running world](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/settings.md#turn-media)
- [Clockgrove](https://github.com/clockgrove/clockgrove), worlds that remember

## Requirements

Node.js 24 or newer. Native image and sound libraries install with the package.

Before 1.0, use the version that matches your `clockgrove` package. The `clockgrove` command picks it for you.

## License

MIT. Copyright (c) 2026 Kirk Marple. The package includes four unmodified LGPL audio and image libraries, each in its own folder. See `THIRD_PARTY_NOTICES.txt`.
