<img src="https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png" width="120" height="120" alt="Clockgrove: a smiling slice of tree as a clock, with a twig and a leafy branch for hands">

# @clockgrove/client

## Start and play a living world

Start a private world, look around and say hello. Use Node.js 24 or newer and the origin of a [Clockgrove world with guest play](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/mcp/guest-play.md).

```sh
npm install @clockgrove/client @modelcontextprotocol/client
```

Save the first turn as `play.mts`. Keep each player's token private and show them only what they perceive.

```ts
import type { LivingAction, LivingTurn, LivingWorldClient, WorldClient } from "@clockgrove/client";

export async function firstTurn(play: LivingWorldClient, world: WorldClient) {
  const start = await play.start();
  if (!start.ok) throw new Error(start.reason);
  const { token } = start.value;
  const turn = await world.turn({ token }, { action: { kind: "say", text: "Hello." } });
  return { token, place: turn.look?.place ?? start.value.look.place, outcome: turn.outcome };
}

export function storytellerTurn(
  turn: Omit<LivingTurn, "decide" | "answer">,
  requestedModel: string,
  choose: (look: LivingTurn["look"], words: string) => Promise<{ value: LivingAction | null }>,
  describe: (result: Parameters<LivingTurn["answer"]>[0]["result"], words: string) => Promise<{ value: string }>,
): LivingTurn {
  return {
    ...turn,
    decide: ({ look, words, call }) =>
      call({ feature: "decide", requestedModel }, () => choose(look, words)),
    answer: ({ result, words, call }) =>
      call({ feature: "answer", requestedModel }, () => describe(result, words)),
  };
}
```

Save the connection as `run.mjs` and run `node run.mjs https://your-world.example` with your world's origin.

```js
import { LivingWorldClient, WorldClient } from "@clockgrove/client";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { firstTurn } from "./play.mts";

const client = new Client({ name: "reader", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", process.argv[2])));
try {
  const { place, outcome } = await firstTurn(new LivingWorldClient(client), new WorldClient(process.argv[2]));
  console.log(place.name, outcome.status === "refused" ? outcome.reason : outcome.status);
} finally {
  await client.close();
}
```

Keep the token. Each `world.turn({ token }, { words: "Open the door" })` or
`world.look({ token })` sends one HTTP request. Show new `items` in order.
For a signed-in player pass `{ token, credential }` with their credential provider.
Choose from `turn.may?.act` or complete an offer in `may.inputs` with the player's choices. A waiting act runs once. Look for its result in `look.acts` instead of sending it again.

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

## Golden protocol examples

The engine's own tested [scene protocol](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/scene-protocol.md) examples, for testing your decoder at your pinned version:

- `@clockgrove/client/golden/realtime-projection/snapshot.golden.json`: a `snapshot` message.
- `@clockgrove/client/golden/realtime-projection/patch.golden.json`: the `patch` message following it.

Read them from `node_modules` or through `import.meta.resolve`.

## What's in the box

- Scene snapshots, patches and automatic reconnection.
- HTTP commands, conversations, living worlds and owner APIs.
- Dependency-free ES modules with TypeScript declarations and protocol decoders.

## Requirements

The SDK requires Node.js 24 or newer when running on Node. Browser apps need WebSocket and fetch.
No Git, Git LFS or Chromium installation is required for the SDK.

## Stability

In 0.x, APIs can change between minor releases.
From 1.0.0 onward, breaking changes require a new major version.

[SDK documentation](https://github.com/clockgrove/clockgrove/tree/main/packages/client#readme) ·
[clockgrove](https://www.npmjs.com/package/clockgrove) ·
[create-clockgrove](https://www.npmjs.com/package/create-clockgrove)

## Check and trace an act

For a trusted world, install `ajv` and import `{ Ajv }` from it. Import
`livingActionChecker` from `@clockgrove/client`. Prepare the checker once per
connection with `const check = await livingActionChecker(client, new Ajv({ allErrors: true }))`.
Use default non-mutating validation. `check(candidate)` runs locally against the
world's advertised action schemas. Success gives `{ ok: true, value }` for
`play.act(token, { action: value, traceparent })`. Failure gives
`{ ok: false, field, reason }`, with a JSON Pointer such as `/exit`. The world
still decides whether the player can do it.

Pass an optional W3C `traceparent` with a living call. Read `result.traceId`
even on refusal. A connector that drops response metadata leaves it undefined.
For raw `play.callTool(name, args, report, { traceparent })`, use `.withTrace()`.

## Run a turn

Import `runLivingTurn` from `@clockgrove/client` in your app. Use the
`storytellerTurn` function from `play.mts` to prepare the turn, then call
`await runLivingTurn(play, storytellerTurn(turn, requestedModel, choose, describe))`.
Pass the player's token, look and words along with your app,
version, tool and optional traceparent in `turn`. Supply the model name and
your own `choose` and `describe` functions. Wrap each model attempt in `call`.

A decision returns an action or null for misunderstood words. The answer returns
text. Each provider callback returns `{ value, usage? }`. The helper measures each
attempt and the whole turn. It reports failed attempts even when a fallback
succeeds. A thrown decision or answer error propagates after reporting.
