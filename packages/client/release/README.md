<img src="https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png" width="120" height="120" alt="Clockgrove: a smiling slice of tree as a clock, with a twig and a leafy branch for hands">

[word-budget]: # (5)

# @clockgrove/client

## Start and play a living world

Start a private world, look around and say hello. Use Node.js 24 or newer and the origin of a [Clockgrove world with guest play](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/mcp/guest-play.md).

```sh
npm install @clockgrove/client @modelcontextprotocol/client
```

Save the first turn as `play.mts`. Keep each player's token private and show them only what they perceive.

```ts
import type { LivingWorldClient } from "@clockgrove/client";

export async function firstTurn(play: LivingWorldClient) {
  const start = await play.start();
  if (!start.ok) throw new Error(start.reason);
  const { token } = start.value;
  const here = await play.look(token);
  if (!here.ok) throw new Error(here.reason);
  const turn = await play.act(token, { action: { kind: "say", text: "Hello." } });
  if (!turn.ok) throw new Error(turn.reason);
  return { place: here.value.look.place, outcome: turn.value.outcome };
}
```

Save the connection as `run.mjs` and run `node run.mjs https://your-world.example` with your world's origin.

```js
import { LivingWorldClient } from "@clockgrove/client";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { firstTurn } from "./play.mts";

const client = new Client({ name: "reader", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", process.argv[2])));
try {
  const { place, outcome } = await firstTurn(new LivingWorldClient(client));
  console.log(place.name, outcome.status === "refused" ? outcome.reason : outcome.status);
} finally {
  await client.close();
}
```

For another turn, keep the token and connection. Choose from `here.value.may?.act` or complete an offer in `may.inputs` with the player's choices. A waiting act runs once. Look for its result in `look.acts` instead of sending it again.

[word-budget]: # (255)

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
- HTTP commands, conversations, living worlds and owner APIs.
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
