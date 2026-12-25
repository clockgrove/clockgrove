# Web game target

This template plays a built pack through the in-page host and `@clockgrove/client` loopback.
Arrow keys submit validated movement commands. No server, model call, account or GitHub credential
is involved. A 3D map shows its first two axes as an overhead graybox. Overhead views zoom out
to keep the declared view and every place, object and actor on the canvas.

A brief with `view.camera: side-on` plays along its `y = 0` ground line. Left and right
arrows walk horizontally and set the player's facing; up and down do nothing. Enter or Space
interacts with the nearest prop or resident strictly ahead of the player. Props use the host's
interpreted inspection path, and residents use its model-free conversation path. Actors and
props stand above the ground line; the renderer preserves their authored world coordinates.
The horizontal extent is `view.size[0]`; movement outside it is refused.

From the repository root, install with `pnpm install --frozen-lockfile --ignore-scripts`, then:

```bash
node packages/simulator/cli/clockgrove.mjs pack from-brief --brief worlds/fixture/world-brief.yaml --out "$TMPDIR/play-pack"
node packages/simulator/cli/clockgrove.mjs pack build --pack "$TMPDIR/play-pack" --out "$TMPDIR/play-artifact.json"
pnpm --filter @clockgrove/game-target build --pack "$TMPDIR/play-pack" --artifact "$TMPDIR/play-artifact.json" --test
```

Serve `templates/game-target/dist` with any local static server. Without `--test` the build omits
feedback and the test harness API. Without a pack it produces the page bundle. Build with the pack
before serving it: that leaves out of `dist/pack/artifact.json` what a page can't
[keep secret](../../packages/simulator/docs/cli.md#published-copies).

In a test build press F, type a note and save. The game pauses while the dialog is open, downloads
a `world-feedback/1` file and resumes. Give the file to the harness; it alone may file an issue.
Escape cancels. The screenshot captures the game canvas.

Add `cues` to the authoring `presentation.json` sidecar to change event presentation:

```json
{"cues":{"movement.completed":{"highlight":"brief.player","soundCueId":"arrival","caption":"Arrived"}}}
```

A sound cue is an identifier for a later audio adapter; the graybox exposes it without playing audio.
Unmapped events produce no presentation. Static labels and shapes come from `map.json`.

```bash
pnpm --filter @clockgrove/game-target replay:quest
```

The command generates and builds the committed fixture brief, launches installed headless Chromium,
executes each authored quest step and saves one screenshot per step plus feedback/replay evidence
in a temporary directory printed on success. It exits nonzero on any assertion, command or browser
error. Pass `--out <directory>` for a harness-selected artifact location, or
`--pack <directory> --artifact <built-file>` for another pack. It never downloads a browser: it uses
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, then the newest installed Chromium headless shell under
`PLAYWRIGHT_BROWSERS_PATH` (default `~/.cache/ms-playwright`), then system Chrome/Chromium, then
full Chromium from that cache. Quest, side-on and scaffolded-world replays share this launcher and keep
browser configuration in their evidence directory. CI provisions Chromium separately.

See the [engine-neutral target contract](../../docs/protocols/game-target.md).

The short side-on browser journey runs in `pnpm test` at tier 0. To keep its evidence, run it directly:

```bash
pnpm --filter @clockgrove/game-target replay:side-on "$TMPDIR/side-on-proof"
```

The script generates a side-on variant of the committed fixture brief and plays it in installed
Chromium through the real browser host. It checks the session's literal positions, exact ground,
prop and moved-player pixels, vertical refusal and facing interaction, and saves evidence in the supplied directory. It uses
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, then an installed Playwright Chromium headless shell,
then system Chrome/Chromium, then full Chromium from the same cache;
it never downloads or skips the browser proof. The headless shell runs inside the stage sandbox;
per-PR CI can fall back to the runner's `/usr/bin/google-chrome`. The journey stays under the
30-second tier 0 file cap and needs no operator proof (issue #1027, maintainer decision
2026-12-13 11:02Z).

The fixture has a standoff at the lamp. Use **Meet resident**, then **Interact** to read the
keeper's tell. **Wait** for an opening, then **Act** to [win](../../docs/world-and-play.md#game); acting early or waiting twice loses.
The player and keeper move to the authored outcome places. Reload restores the confrontation and
its consequences from bounded local inputs against the exact built artifact. **Start a new world**
clears local progress. Invalid or mismatched saved inputs display an error. A tier 0 real Chromium
journey proves both outcomes and reload.
