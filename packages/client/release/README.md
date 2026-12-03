# @clockgrove/client

The client SDK for [Clockgrove](https://github.com/clockgrove/clockgrove) worlds. One package gives a client everything it needs to talk to a world: opening the scene socket and converging its feed into a committed scene, recovering after a lost connection, sending commands and Talk turns, and the owner APIs (runs, effect approvals, MCP access grants, usage, world modes), with the protocol's types and decoders built in. It has no dependencies and runs unchanged in a browser and in Node 22 or later, on the platform `WebSocket` and `fetch`.

## Install

```sh
npm install @clockgrove/client
```

The package is ES modules with TypeScript declarations. Its declarations use the platform `WebSocket`, `fetch` and `AbortSignal` types, so a TypeScript project includes the `DOM` library (or `@types/node`).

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

The scene protocol, the HTTP API and the conformance suite are documented in the [repository](https://github.com/clockgrove/clockgrove/tree/main/packages/client#readme).

## Licence

MIT
