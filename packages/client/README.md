![Clockgrove mark](https://raw.githubusercontent.com/clockgrove/clockgrove/main/assets/brand/clockgrove/web/icon-192.png)

# @clockgrove/client

Connect your app or game to a running Clockgrove world, follow its live scene and send commands.

## Quick start

Start a local world with [clockgrove](https://www.npmjs.com/package/clockgrove). In a second terminal, run the following commands. At the prompt, paste the single `clockgrove.world.ready` JSON line from the local server. Keep it private because it includes owner and player credentials.

```sh
npm install @clockgrove/client
node --input-type=module -e '
  import { createInterface } from "node:readline/promises";
  import { SceneProjectionClient, sceneSocket } from "@clockgrove/client";
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const { origin, scope, player } = JSON.parse(await input.question("Ready line: "));
  input.close();
  const client = new SceneProjectionClient(
    scope,
    () => sceneSocket(scope, async () => player.credential, origin),
    (status, scene) => console.log(status, scene?.revision),
  );
  await client.connect();
'
```

Look for `ready` and a revision number. Leave the process running to see new revisions as the world changes. Press Ctrl-C to disconnect.

## What's in the box

- `SceneProjectionClient` assembles snapshots and patches into a consistent scene and resumes after a dropped connection.
- `WorldClient` reads world state, sends commands and manages conversations.
- `PrivateGameClient` starts and resumes [private games](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/private-games.md).
- Protocol types and decoders cover the scene feed, commands and owner controls.

## Requirements

Use Node.js 24.21.0 or newer, or a browser with `WebSocket`, `fetch` and `AbortSignal`. TypeScript projects need the DOM library or Node types. The client itself requires no Git, Git LFS or Chromium installation.

## Connect

For a hosted world, pass your sign-in function as the credential provider. Give the player only their own token. The SDK calls the provider for each request and connection, including reconnects. It exchanges the token for a short-lived socket ticket.

```ts
import { decodeBrowserScope, SceneProjectionClient, sceneSocket } from "@clockgrove/client";

export async function watch(origin: string, rawScope: unknown, credential: () => Promise<string>) {
  const scope = decodeBrowserScope(rawScope);
  const client = new SceneProjectionClient(
    scope,
    (signal) => sceneSocket(scope, credential, origin, { signal }),
    (status, scene) => console.log(status, scene?.revision),
  );
  await client.connect();
  return () => client.disconnect();
}
```

Call the returned function when the player leaves. To switch worlds, disconnect first and create a new client with the new scope.

## Receive the feed

Use the callback's status to decide what to show. While `connecting`, wait for the first snapshot. When the status is `ready`, render the scene. Each revision includes all the changes through that point, even when updates arrive out of order.

## Recover after a dropped connection

While `recovering`, keep the last scene visible and show a reconnecting indicator. The SDK tries to resume automatically. If it reports `unavailable`, offer a retry button that calls `client.connect()`. For `authorization_lost`, check the player's credentials and access to the space before reconnecting.

## Local scene state

If players can switch spaces or accounts, use `reduceSceneState` with `emptyScene` to keep late updates from a previous connection out of the current view.

## Telemetry

To monitor scene latency, recovery and socket errors, pass a `ClientTelemetry` object with a `measure(name, category, value)` method as the fourth argument to `SceneProjectionClient`.

## Send a command

Use the same origin, decoded scope and credential provider as your scene connection. For example, to speak to an actor, pass its ID from the current scene.

```js
import { WorldClient } from "@clockgrove/client";

const world = new WorldClient(origin);
const receipt = await world.say({ scope, credential }, actorId, "Good morning");
if ("refused" in receipt) console.log(receipt.refused);
```

Check for a refusal before showing a command as successful. For reads such as `readWorldStatus`, catch `ApiRefusal` to handle HTTP errors. If you stream a conversation with `ConversationTurns`, display provisional text while waiting for the final receipt.

- **Commands** (`influence`, `say`, conversation calls) return typed receipts or `{ refused }` carrying server errors or `CLIENT_RESULT_CODES` values. These include `not_signed_in` (no access/token, nothing sent), `runtime_unavailable` (no answer) and `invalid_answer` (undecodable). Only transport failures and 5xx count as `failed` in `interaction_outcome`.
- **`changeViewedSpace`** returns a `FollowDisposition` of `"changed"` on acceptance, `"denied"` for missing tokens or 401/403, otherwise `"failed"` (including transport failures and 401 `issuer-unavailable`). It never calls `unauthorized`.
- **Reads** (`readDirectory`, `readWorldStatus`, `readWorldReadiness`, `readEntity`, `readWhy`, `readFlashback`, `readMarks`, `readViewTrace`) take an `AbortSignal` and throw `ApiRefusal` with HTTP status and `reason` (fallback `error`). Transport/decoding failures and 401 `issuer-unavailable` map to 503, missing tokens to 401, mismatched scopes, entities, zones or journal entries to 403.

## Submit a settled pose

After a movable object settles locally, use the same `world`, `credential` and `scope` as above. You need `runtime:world-move-object`. Replace the example object ID, frame, frame version and partition epochs (decimal strings) with current values from your world. Coordinates are signed decimal integer strings in frame units. At millimeter precision, `"200"` means 0.2 m.

```js
import { decodeLivingScene, decodeOpaqueId } from "@clockgrove/client";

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
```

Use a fresh command ID and ISO timestamp for each new move. If the outcome is unknown, retry with the same `settlement` unchanged, including the observed revision. The scene remains authoritative for object poses.

## Published package

The package includes TypeScript declarations and has no runtime dependencies. Use ES module imports or `require("@clockgrove/client")` in Node.js. For CommonJS projects using TypeScript, set `"module": "NodeNext"` in `tsconfig.json` so TypeScript follows Node's module resolution rules.

Before 1.0, minor releases may change the API. Check the protocol supported by your world before upgrading.

- [Scene protocol](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/scene-protocol.md) and [realtime projection](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/realtime-projection.md)
- [create-clockgrove](https://www.npmjs.com/package/create-clockgrove) starts a new world from a brief.
- [clockgrove](https://www.npmjs.com/package/clockgrove) builds, tests and runs worlds locally.
