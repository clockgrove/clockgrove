# @clockgrove/client

The dependency-free [Clockgrove](https://github.com/clockgrove/clockgrove) SDK maintains a committed scene across reconnects, sends commands and Talk turns, and accesses owner APIs (runs, effect approvals, MCP grants, usage, world modes). It includes protocol types and decoders and requires native `WebSocket` and `fetch` in browsers or Node 22+.

## Install

```sh
npm install @clockgrove/client
```

ES modules with TypeScript declarations. Include `DOM` or `@types/node` for `WebSocket`, `fetch` and `AbortSignal`.

## Example

```ts
import {
  decodeBrowserScope,
  decodeLivingScene,
  decodeOpaqueId,
  SceneProjectionClient,
  sceneSocket,
  WorldClient,
} from "@clockgrove/client";

const origin = "https://world.example";
declare const game: { token(): Promise<string> }; // your sign-in
// The SDK requests fresh tokens on connect, reconnect, each request and ticket renewal
// (within 5 s of expiry). It handles ticket exchange and retries.
const credential = () => game.token();
// Decode branded scope IDs.
const scope = decodeBrowserScope({
  tenantId: "t1",
  worldId: "w1",
  timelineId: "main",
  spaceId: "yard",
});

// Only committed scenes reach the callback.
const scene = new SceneProjectionClient(
  scope,
  () => sceneSocket(scope, credential, origin),
  (status, living) => console.log(status, living?.revision, living?.entities.length),
);
await scene.connect();

const world = new WorldClient(origin);
const receipt = await world.say({ credential, scope }, decodeOpaqueId("beacon.master", "ObjectId"), "Good morning");
if ("refused" in receipt) console.log("refused:", receipt.refused);

// Submit once a movable object settles locally.
const answer = await world.interact({ credential, scope }, "/v1/runtime/scene", {});
if (answer.status !== 200) throw new Error(answer.refused);
const observed = decodeLivingScene(answer.body);
const settlement = {
  expectedRevision: BigInt(observed.revision),
  commandId: decodeOpaqueId(crypto.randomUUID(), "CommandId"),
  issuedAt: new Date().toISOString(),
  routingEpoch: "1",
  authorityEpoch: "1",
  objectId: decodeOpaqueId("crate", "ObjectId"),
  pose: {
    frameId: decodeOpaqueId("yard-frame", "SpatialFrameId"),
    frameVersion: 1,
    coordinates: ["200", "0", "0"],
  },
};
const move = await world.moveObjectWithinSpace({ credential, scope }, settlement);
if (move.status === "committed") console.log(move.revision);
else if (move.status === "denied") console.warn(move.reasonCode);
else if (move.status === "refused") console.warn(move.refusal);
else console.warn(move.refused, move.reason);

scene.disconnect();
```

Settlement requires `runtime:world-move-object`. Use current partition epochs (decimal strings)
and frame. Coordinates are signed decimal integer strings (`"200"` means 0.2 m at three
fractional digits in meters). Retry the same settlement unchanged if the outcome is unknown.
Scene poses remain authoritative.

[Scene protocol, HTTP API and conformance suite](https://github.com/clockgrove/clockgrove/tree/main/packages/client#readme)

## Trace a request

HTTP calls forward W3C `{ traceparent }` in final options or generate one. Read `receipt.traceId` or await `call.withTrace()` for `{ value, traceId }`. Missing, inaccessible or invalid `traceresponse` yields `undefined` for the ID.

## Licence

MIT
