# @clockgrove/client

The dependency-free [Clockgrove](https://github.com/clockgrove/clockgrove) SDK handles committed scenes, reconnection, commands, Talk, owner APIs and protocol decoding. Requires browser or Node 22+ `WebSocket` and `fetch`.

## Install

```sh
npm install @clockgrove/client
```

ESM with TypeScript declarations. Include `DOM` or `@types/node`.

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
// Return fresh tokens for connections, reconnects, requests and ticket renewals (within 5 s of expiry). The SDK handles exchange and retries.
const credential = () => game.token();
const scope = decodeBrowserScope({
  tenantId: "t1",
  worldId: "w1",
  timelineId: "main",
  spaceId: "yard",
});

const scene = new SceneProjectionClient(
  scope,
  () => sceneSocket(scope, credential, origin),
  (status, living) => console.log(status, living?.revision, living?.entities.length),
);
await scene.connect();

const world = new WorldClient(origin);
const receipt = await world.say({ credential, scope }, decodeOpaqueId("beacon.master", "ObjectId"), "Good morning");
if ("refused" in receipt) console.log("refused:", receipt.refused);

// Submit after local settlement.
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
fractional digits in meters). Retry uncertain settlements unchanged.
Scene poses remain authoritative.

[Scene protocol, HTTP API and conformance suite](https://github.com/clockgrove/clockgrove/tree/main/packages/client#readme)

## Visit a shared world

Call `await world.joinVisitor(access)` on a `WorldClient` with `access = { credential, scope }`.
Use `moveVisitor(access, "north")`, `sayVisitor(access, text)`, `emoteVisitor(access, text)`
or `whisperVisitor(access, recipientPersonaId, text)`. Each call reads the caller's
membership, persona and current epochs before sending a fresh command.
Moving the visitor changes the places in `readVisitorMap`. Changing the viewed space
only moves the camera.

A successful `VisitorCommandResult` has `ok: true` and `visitorSpaceId`. On failure
read `code` and `reason`. A missing `commandId` means the client received no matching
receipt. Use `decodeVisitorReceipt` and `decodeVisitorRefusal` for raw canonical responses.

## Trace a request

HTTP calls forward W3C `{ traceparent }` in final options or generate one. Read `receipt.traceId` or await `call.withTrace()` for `{ value, traceId }`. Missing, inaccessible or invalid `traceresponse` yields `undefined` for the ID.

## Licence

MIT
