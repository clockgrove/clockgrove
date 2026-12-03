# @clockgrove/client

Every Clockgrove client talks to a world through this package: the web client today, and later the owner console and other engines' clients. It holds the scene protocol: opening the scene socket, converging snapshots and patches into a committed projection, and recovering after a lost connection. It depends only on `@clockgrove/contracts` and the platform `WebSocket` and `fetch`. It has no React, Three.js, zustand or DOM types, so it runs unchanged in a browser and in Node. The wire contract is the [realtime projection protocol](../../docs/protocols/realtime-projection.md).

## Connect

`sceneSocket(scope, credential, origin)` (`src/transport.ts`) opens `/v1/projection` on `origin` for one scope (tenant, world, timeline and space, sent as query parameters). The credential travels only as the `clockgrove.scene.v1` bearer subprotocol (`SCENE_CREDENTIAL_PREFIX`), never in the URL. `webSocketTransport(url, protocols)` wraps the platform `WebSocket`; a test or another runtime can pass any `SceneSocketFactory` instead.

`SceneProjectionClient(scope, open, changed, telemetry?)` (`src/scene-stream.ts`) holds one current socket for the scope. `connect()` retires any previous socket before opening the next one; `disconnect()` retires it and stops every timer. Late messages from a retired socket are ignored.

```ts
import { SceneProjectionClient, sceneSocket } from "@clockgrove/client";

const scope = { tenantId: "t1", worldId: "w1", timelineId: "main", spaceId: "yard" };
const client = new SceneProjectionClient(
  scope,
  () => sceneSocket(scope, credential, "https://world.example"),
  (status, scene) => console.log(status, scene?.revision),
);
await client.connect();
// ...
client.disconnect();
```

## Receive the feed

The client calls `changed(status, livingScene, projection)` only with a committed projection: a snapshot, or a patch whose starting revision is the last applied one. Out-of-order patches are buffered and applied once they become contiguous; a partial patch is never published. `status` is a `SceneStreamStatus`:

- `connecting`: a socket is opening; there is no scene yet.
- `ready`: the projection is committed and current.
- `recovering`: a gap or lost connection is being repaired; the last committed scene is kept.
- `unavailable`: reconnection gave up; call `connect()` to try again.
- `authorization_lost`: the runtime refused the credential or the observe grant.
- a `SceneCompatibilityCode` (for example `unsupported_protocol_version`): a final incompatibility; the projection is discarded and the client retired.

The pure reducer behind this is `initialConvergence(scope)` and `reduceProjection(state, action)` (`src/convergence.ts`). It has no socket, clock or network dependency; it returns recovery requests and leaves sending them to the caller. `applyScenePatch`, `livingSceneOf` and `sameSceneScope` (`src/scene-patch.ts`) are exported for consumers that apply patches themselves.

## Recover after a dropped connection

- A close, back-pressure, a lost server ledger or a rejoin reconnects on a fresh socket with jittered exponential backoff (`SCENE_RECONNECT`: 1 s first delay, doubling over 5 attempts, each delay cut by up to half at random). The new socket resumes from the last applied revision. An applied projection resets the count; the sixth loss in a row is `unavailable`.
- A detected patch gap is repaired on the current socket (`SCENE_RECOVERY`: at most 4 buffered patches and a 64-revision gap, a 1 s wait for reordered predecessors). The client first requests a backfill; a request with no progress for 30 s escalates to a snapshot request, and a stalled snapshot request to a reconnect.
- A server older than the client (a deployment swap) is waited out: the scene is discarded and the client reconnects with no attempt cap, the delay capped at `SCENE_OLDER_SERVER_MAX_DELAY_MS` (16 s), until a compatible snapshot arrives.
- A newer or unknown version is final at once and reported as its `SceneCompatibilityCode`; only a refreshed client can match it.

## Local scene state

`reduceSceneState(state, event)` (`src/scene-state.ts`) keeps one `SceneStateProjection` across sign-in, sign-out and scope changes, starting from `emptyScene`. Each replacement increments an intent, and events from an older intent or another scope are dropped, so a slow socket cannot overwrite the scene of the world now shown.

## Telemetry

The optional `ClientTelemetry` hook (`src/telemetry.ts`), `{ measure(name, category, value) }`, receives reducer latency, scene recovery and client socket error points. Without it nothing is measured.

## Send a command

Sending commands and the HTTP reads arrive in this package with the next part of issue 646; until then they stay in `apps/web/src/scene-api.ts`.

## Tests

The tests run in Node with no browser or server: `pnpm --filter @clockgrove/client test`. `test/recorded-scene.journey.contract.test.ts` replays scene socket frames recorded from the runtime (`test/fixtures/scene-messages.json`, written by `pnpm record:scene-messages`); the `convergence-*` and `stream-convergence` contracts cover the reducer and the reconnect schedule.
