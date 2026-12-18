# @clockgrove/client

The client SDK for [Clockgrove](https://github.com/clockgrove/clockgrove) worlds. It opens the scene socket and converges its feed into a committed scene, recovers after a lost connection, sends commands and Talk turns, and calls the owner APIs (runs, effect approvals, MCP access grants, usage, world modes). The protocol's types and decoders are built in. It has no dependencies and runs in a browser and in Node 22 or later, on the platform `WebSocket` and `fetch`.

## Install

```sh
npm install @clockgrove/client
```

The package is ES modules with TypeScript declarations. The declarations use the platform `WebSocket`, `fetch` and `AbortSignal` types, so include the `DOM` library (or `@types/node`).

## Example

```ts
import {
  decodeBrowserScope,
  type ObjectId,
  SceneProjectionClient,
  sceneSocket,
  WorldClient,
} from "@clockgrove/client";

const origin = "https://world.example";
declare const game: { token(): Promise<string> }; // your sign-in
// A function that returns a fresh token from your sign-in. The SDK calls it at each connect and
// reconnect, for each request, and for a fresh connection ticket whenever the one it holds is
// within 5 s of expiry; the ticket exchange and its retries are the SDK's.
const credential = () => game.token();
// IDs are branded types: decode the scope rather than casting strings.
const scope = decodeBrowserScope({
  tenantId: "t1",
  worldId: "w1",
  timelineId: "main",
  spaceId: "yard",
});

// Connect and follow the scene feed: the callback sees only committed scenes.
const scene = new SceneProjectionClient(
  scope,
  () => sceneSocket(scope, credential, origin),
  (status, living) => console.log(status, living?.revision, living?.entities.length),
);
await scene.connect();

// Send a command.
const world = new WorldClient(origin);
const receipt = await world.say({ credential, scope }, "beacon.master" as ObjectId, "Good morning");
if ("refused" in receipt) console.log("refused:", receipt.refused);

scene.disconnect();
```

The scene protocol, HTTP API and conformance suite are documented in the [repository](https://github.com/clockgrove/clockgrove/tree/main/packages/client#readme).

## Trace a request

Pass `{ traceparent }` as the final options argument to forward a W3C trace context, or omit it to generate one per HTTP call. Read `receipt.traceId` in the example above, or call `.withTrace()` before awaiting any HTTP call to get `{ value, traceId }`. The ID comes from the engine's `traceresponse` header and is `undefined` if the header is missing, invalid or inaccessible.

## Licence

MIT
