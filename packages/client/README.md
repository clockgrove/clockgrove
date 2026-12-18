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

`changed(status, livingScene, projection)` sees only committed projections: a snapshot, or a patch starting at the last applied revision. Out-of-order patches are buffered until contiguous; a partial patch is never published. `status` is a `SceneStreamStatus`:

- `connecting`: a socket is opening; no scene yet.
- `ready`: the projection is committed and current.
- `recovering`: a gap or lost connection is being repaired; the last committed scene is kept.
- `unavailable`: reconnection gave up; call `connect()` to retry.
- `authorization_lost`: the runtime refused the credential or the observe grant.
- a `SceneCompatibilityCode` (for example `unsupported_protocol_version`): final; the projection is discarded and the client retired.

The pure reducer is `initialConvergence(scope)` and `reduceProjection(state, action)` (`src/convergence.ts`). It has no socket, clock or network; it returns recovery requests for the caller to send. `applyScenePatch`, `livingSceneOf` and `sameSceneScope` (`src/scene-patch.ts`) are exported for consumers that apply patches themselves.

## Recover after a dropped connection

- A close, back-pressure, a lost server ledger or a rejoin reconnects on a fresh socket with jittered exponential backoff (`SCENE_RECONNECT`: 1 s first delay, doubling over 5 attempts, each cut by up to half at random). The new socket resumes from the last applied revision. An applied projection resets the count; the sixth loss in a row is `unavailable`.
- A socket is replaced without backoff, using a fresh token, 5 s before its token's authentication expires (the ticket answer's `authenticationExpiresInMs`), and at once on `disconnect/authentication_expired`. The scene is kept, `recovering` until the new socket delivers.
- A patch gap is repaired on the current socket (`SCENE_RECOVERY`: at most 4 buffered patches and a 64-revision gap, 1 s to wait for reordered predecessors). The client requests a backfill; 30 s without progress escalates to a snapshot request, and a stalled snapshot request to a reconnect.
- A server older than the client (a deployment swap) is waited out: the scene is discarded and the client reconnects without an attempt cap, the delay capped at `SCENE_OLDER_SERVER_MAX_DELAY_MS` (16 s).
- A newer or unknown version is final at once, reported as its `SceneCompatibilityCode`.

## Local scene state

`reduceSceneState(state, event)` (`src/scene-state.ts`) retains one `SceneStateProjection` from `emptyScene` across sign-in, sign-out and scope changes. Replacements increment intent; dropping older-intent or foreign-scope events prevents slow sockets overwriting the current world.

## Telemetry

`ClientTelemetry` (`src/telemetry.ts`), `{ measure(name, category, value) }`, optionally receives reducer latency, scene recovery and socket errors; otherwise nothing is measured.

## Send a command

`WorldClient(origin, { fetch?, telemetry? })` (`src/world-client.ts`) holds the runtime's HTTP reads and commands. Every request is a `POST` with a fresh bearer token; the provider is called once per request. A command takes a `WorldAccess`: the credential provider, the observed scope and optional hooks:

- `unauthorized`: called on a 401, except 401 `issuer-unavailable` (an issuer outage).
- `worldModeRefused`: called when the world's mode (paused, read-only) refused the request.
- `live`: whether the access is still current.

- **Commands** (`influence`, `say`, the conversation calls) answer a typed receipt or `{ refused }`: the server's error code or one of `CLIENT_RESULT_CODES`, `not_signed_in` (nothing sent: no access, or no token), `runtime_unavailable` (no answer) or `invalid_answer` (undecodable answer). Only a transport failure or a 5xx counts as `failed` in the `interaction_outcome` measurement.
- **Change the viewed space** (`changeViewedSpace`) answers a `FollowDisposition`: `"changed"` when accepted, `"denied"` on a 401, a 403 or no token, or `"failed"` on a transport failure, 401 `issuer-unavailable` or any other answer. It never calls `unauthorized`.
- **Reads** (`readDirectory`, `readWorldStatus`, `readWorldReadiness`, `readEntity`, `readWhy`, `readFlashback`, `readMarks`, `readViewTrace`) take an `AbortSignal` and throw `ApiRefusal` with the HTTP status and the answer's `reason` (else its `error` code). A transport or decoding failure or a 401 `issuer-unavailable` is 503; no token is 401. An answer about another scope, entity, zone or journal entry than the one asked for is refused as 403.
- **Talk** (`ConversationTurns`, `src/turns.ts`) streams a turn as NDJSON. Deltas go to `onProvisional` for display only. A stream that ends without a receipt or refusal is resent under the same message id, at most 3 times, after reading the turn's durable status. A tool or approval wait polls that status once a second for up to 180 s. The turn in flight is kept in a `PendingTurnStore` (in memory by default; a browser host can pass `sessionStorage`), so `resumeTurn` settles it after a reload.

`tasks <applicationRunId>` reads existing authoring workflow state/deadline/evidence under `runtime:world-author`, without transitions. Quote opaque IDs containing whitespace/escapes with `JSON.stringify(runId)`; refusals allow subsequent commands. SDK exports: `decodeAuthoringWorkflowRequest`, `decodeAuthoringWorkflowView`, `decodeAuthoringWorkflowSnapshot`, `WorldClient.readAuthoringWorkflow`.

## Published package

The npm package ships ES modules and TypeScript declarations with no runtime dependencies. Before 1.0, minor releases may change the API. Check the protocol supported by your world before upgrading.

- [Scene protocol](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/scene-protocol.md) and [realtime projection](https://github.com/clockgrove/clockgrove/blob/main/docs/protocols/realtime-projection.md)
- [create-clockgrove](https://www.npmjs.com/package/create-clockgrove) starts a new world from a brief.
- [clockgrove](https://www.npmjs.com/package/clockgrove) builds, tests and runs worlds locally.
