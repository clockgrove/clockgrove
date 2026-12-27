<img src="https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png" width="120" height="120" alt="Clockgrove: a smiling slice of tree as a clock, with a twig and a leafy branch for hands">

[word-budget]: # (5)

# @clockgrove/client

Connect apps and games to a running Clockgrove world.

[word-budget]: # (11)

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

[word-budget]: # (161)

## Test a client in any language

Run all scenarios or select by name with `--only`:

```sh
npm exec -- clockgrove-conformance -- python3 adapter.py
npm exec -- clockgrove-conformance --only connect-resumes-and-snapshot-makes-ready,in-order-patch-commits -- python3 adapter.py
```

Each scenario starts a fresh [adapter process](https://github.com/clockgrove/clockgrove/blob/main/packages/client/conformance/README.md#adapter-protocol).
Use NDJSON (one JSON object per line) for stdin actions and stdout events.
End each action with `{"type":"done"}` after settling or `{"type":"error","message":"…"}` on failure.
Log to stderr. Exit when stdin closes.

[word-budget]: # (72)

## Golden protocol examples

The engine's own tested [scene protocol](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/scene-protocol.md) examples, for testing your decoder at your pinned version:

- `@clockgrove/client/golden/realtime-projection/snapshot.golden.json`: a `snapshot` message.
- `@clockgrove/client/golden/realtime-projection/patch.golden.json`: the `patch` message following it.

Read them from `node_modules` or through `import.meta.resolve`.

[word-budget]: # (38)

## What's in the box

- Scene snapshots, patches and automatic reconnection.
- HTTP commands, conversations, private games and owner APIs.
- Dependency-free ES modules with TypeScript declarations and protocol decoders.

[word-budget]: # (31)

## Requirements

The SDK requires Node.js 24 or newer when running on Node. Browser apps need WebSocket and fetch.
No Git, Git LFS or Chromium installation is required for the SDK.

[word-budget]: # (31)

## Stability

Before 1.0, APIs can change between minor releases.

[SDK documentation](https://github.com/clockgrove/clockgrove/tree/main/packages/client#readme) ·
[clockgrove](https://www.npmjs.com/package/clockgrove) ·
[create-clockgrove](https://www.npmjs.com/package/create-clockgrove)

[word-budget]: # (21)
