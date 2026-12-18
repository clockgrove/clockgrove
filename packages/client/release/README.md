# @clockgrove/client

The dependency-free [Clockgrove](https://github.com/clockgrove/clockgrove) SDK maintains a committed scene across reconnects, sends commands and Talk turns, and accesses owner APIs (runs, effect approvals, MCP grants, usage, world modes). It includes protocol types and decoders and uses native `WebSocket` and `fetch` in browsers and Node 22+.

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

HTTP calls forward W3C `{ traceparent }` in final options or generate one. Read `receipt.traceId` or await `call.withTrace()` for `{ value, traceId }`. Missing, inaccessible or invalid `traceresponse` yields `undefined` for the ID.

## Licence

MIT
