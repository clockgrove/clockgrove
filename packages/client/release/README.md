<img src="https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png" width="80" height="80" alt="Clockgrove">

# @clockgrove/client

Connect apps and games to a running Clockgrove world.

## Quick start

Watch a local world's scene change in real time. In a new directory, run:

```sh
npm install @clockgrove/client
```

Save this as `watch.mts`:

```ts
import { decodeBrowserScope, SceneProjectionClient, sceneSocket } from "@clockgrove/client";

export async function watch(ready: {
  origin: string;
  scope: unknown;
  player: { credential: string };
}) {
  const scope = decodeBrowserScope(ready.scope);
  const scene = new SceneProjectionClient(
    scope,
    () => sceneSocket(scope, async () => ready.player.credential, ready.origin),
    (status, view) => console.log(status, view?.revision, view?.entities.length),
  );
  await scene.connect();
  return scene;
}
```

Start [a local world](https://github.com/clockgrove/clockgrove/blob/main/packages/world-toolchain/docs/distribution.md#local-play).
Run this command, paste its `clockgrove.world.ready` JSON line and press Enter:

```sh
node --input-type=module -e '
import { createInterface } from "node:readline";
import { watch } from "./watch.mts";
const input = createInterface({ input: process.stdin });
input.once("line", async line => {
  input.close();
  await watch(JSON.parse(line));
});'
```

Look for `ready`, a revision and an entity count. Press Ctrl-C to stop.
Keep the ready line private. In a deployed app, supply a fresh player token on each connection.

## Test a client in any language

After installation, run all scenarios or select names with `--only`:

```sh
npm exec -- clockgrove-conformance -- python3 adapter.py
npm exec -- clockgrove-conformance --only connect-resumes-and-snapshot-makes-ready,in-order-patch-commits -- python3 adapter.py
```

Each scenario starts a fresh [adapter process](https://github.com/clockgrove/clockgrove/blob/main/packages/client/conformance/README.md#adapter-protocol).
Read actions from stdin and write client events to stdout as NDJSON (one JSON object per line).
End each action with `{"type":"done"}` after settling or `{"type":"error","message":"…"}` on failure.
Log to stderr. Exit when stdin closes.

## What's in the box

- Scene snapshots, patches and automatic reconnection.
- HTTP commands, conversations, private games and owner APIs.
- Dependency-free ES modules with TypeScript declarations and protocol decoders.

## Requirements

The SDK requires Node.js 24 or newer when running on Node. Browser apps need WebSocket and fetch.
No Git, Git LFS or Chromium installation is required for the SDK.

## Stability

Before 1.0, APIs can change between minor releases.

[SDK documentation](https://github.com/clockgrove/clockgrove/tree/main/packages/client#readme) ·
[clockgrove](https://www.npmjs.com/package/clockgrove) ·
[create-clockgrove](https://www.npmjs.com/package/create-clockgrove)
