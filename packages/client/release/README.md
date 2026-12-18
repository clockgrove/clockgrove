# @clockgrove/client

This dependency-free [Clockgrove](https://github.com/clockgrove/clockgrove) SDK handles committed scene updates, reconnection, commands, Talk, protocol decoding and owner APIs (runs, effect approvals, MCP grants, usage, world modes). Requires browser or Node 22+ `WebSocket` and `fetch`.

## Install

```sh
npm install @clockgrove/client
```

ES modules with TypeScript declarations. Include `DOM` or `@types/node` for `WebSocket`, `fetch` and `AbortSignal`.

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
const receipt = await world.say({ credential, scope }, "beacon.master" as ObjectId, "Good morning");
if ("refused" in receipt) console.log("refused:", receipt.refused);

scene.disconnect();
```

## Submit a settled pose

Participants with `runtime:world-move-object` can submit a movable object’s locally settled pose.
Use signed decimal integer strings scaled to the current frame (`"200"` means 0.2 m
at three fractional digits in meters). Supply a fresh command ID, ISO timestamp and current
partition epochs (decimal strings). Retry unchanged if the outcome is unknown.

```ts
const move = await world.moveObjectWithinSpace({ credential, scope }, {
  commandId, issuedAt, routingEpoch, authorityEpoch, objectId,
  pose: { frameId, frameVersion, coordinates },
});
if (move.status === "committed") console.log(move.revision);
else if (move.status === "denied") console.warn(move.reasonCode);
else if (move.status === "refused") console.warn(move.refusal);
else console.warn(move.refused);
```

Scene poses remain authoritative.

[Scene protocol, HTTP API and conformance suite](https://github.com/clockgrove/clockgrove/tree/main/packages/client#readme)

## Licence

MIT
