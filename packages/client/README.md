# @clockgrove/client

Every Clockgrove client talks to a world through this package: the web client today, and later the owner console and other engines' clients. It holds the scene protocol: opening the scene socket, converging snapshots and patches into a committed projection, and recovering after a lost connection. It also holds the runtime's HTTP reads and commands, and the Talk turn protocol. It depends only on the client entry of `@clockgrove/contracts` (`@clockgrove/contracts/client`) and the platform `WebSocket` and `fetch`, and re-exports that whole entry, so a client host imports the protocol's types and decoders from this package alone. It has no React, Three.js, zustand or DOM types, so it runs unchanged in a browser and in Node. The wire contract is the [scene protocol specification](../../docs/protocols/scene-protocol.md); the runtime's design record is the [realtime projection protocol](../../docs/protocols/realtime-projection.md).

## Connect

`sceneSocket(scope, credential, origin)` (`src/transport.ts`) opens `/v1/projection` on `origin` for one scope (tenant, world, timeline and space, sent as query parameters). The credential travels only as the `clockgrove.scene.v1` bearer subprotocol (`SCENE_CREDENTIAL_PREFIX`), never in the URL. `webSocketTransport(url, protocols)` wraps the platform `WebSocket`; a test or another runtime can pass any `SceneSocketFactory` instead.

`SceneProjectionClient(scope, open, changed, telemetry?, cue?)` (`src/scene-stream.ts`) holds one current socket for the scope. `connect()` retires any previous socket before opening the next one; `disconnect()` retires it and stops every timer. Late messages from a retired socket are ignored. A socket not open within `SCENE_OPEN_TIMEOUT_MS` (30 s) is a loss to reconnect from. `cue` receives each transient cue to show, at most one per dedupe key for that cue's lifetime.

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

`WorldClient(origin, { fetch?, telemetry? })` (`src/world-client.ts`) holds the runtime's HTTP reads and commands. Every request is a `POST` with the credential as a bearer token, never cached. A command takes a `WorldAccess`: the credential, the observed scope, and optional hooks. `unauthorized` is called on a 401. `worldModeRefused` is called when the world's mode (paused, read-only) refused the request, so the shown world status is stale. `live` says whether the access is still current.

```ts
import { WorldClient } from "@clockgrove/client";

const world = new WorldClient("https://world.example");
const access = { credential, scope, unauthorized: () => signOut() };
const receipt = await world.say(access, actorId, "Good morning");
if ("refused" in receipt) console.log(receipt.refused); // e.g. "world_mode_refused"
```

- **Change the viewed space** (`changeViewedSpace`) answers the server's `FollowDisposition`, `"changed"` when the server accepted it with no body, `"denied"` on a 401 or 403, or `"failed"` on a transport failure or any other answer. It never answers `{ refused }` and never calls `unauthorized`, so a client handles `"denied"` itself.
- **Commands** (`influence`, `say`, the conversation calls) answer a typed receipt or `{ refused }`. That is the server's error code or one of the client's `CLIENT_RESULT_CODES`: `not_signed_in` (nothing sent), `runtime_unavailable` (no answer) or `invalid_answer` (an answer it cannot decode). A refused Influence or Say is still the server's answer. Only a transport failure or a 5xx counts as `failed` in the `interaction_outcome` measurement.
- **Reads** (`readDirectory`, `readWorldStatus`, `readWorldReadiness`, `readEntity`, `readWhy`, `readFlashback`, `readMarks`, `readViewTrace`) take an `AbortSignal` and throw `ApiRefusal` with the HTTP status, or 503 for a transport or decoding failure. An answer about another scope, entity, zone or journal entry than the one asked for is refused as 403.
- **Talk** (`ConversationTurns`, `src/turns.ts`) streams a turn as NDJSON. Deltas are passed to `onProvisional` for display only and never kept. A stream that ends without a receipt or refusal is resent under the same message ID, at most 3 times, after reading the turn's durable status. A tool or approval wait is followed by reading that status once a second, for up to 180 s. The turn in flight is remembered in a `PendingTurnStore` (the web passes `sessionStorage`; the default store keeps it in memory), so `resumeTurn` settles it after a reload.

## Run a local world

A client's tests start a world as a process and connect through the protocol alone; they import nothing from the engine's tests. From a Clockgrove checkout (pinned to the commit the client supports) with its PostgreSQL toolchain, `node <checkout>/scripts/dev-world.mjs --port 0 [--pack <dir>] [--seed <text>]` (`pnpm dev:world` in a terminal; from a program run Node directly, since `pnpm` prints its own header on stdout and may not pass on SIGTERM) provisions the world, prints one JSON line on stdout once it accepts connections, and on SIGTERM, Ctrl-C or a closed terminal removes everything it made and exits 0. The same pack and seed start the same world. The [development runbook](../../docs/runbooks/development.md#local-world) lists every option and field.

```ts
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { SceneProjectionClient, sceneSocket, WorldClient } from "@clockgrove/client";

const world = spawn("node", [`${engine}/scripts/dev-world.mjs`, "--port", "0", "--seed", "my-tests"], {
  stdio: ["ignore", "pipe", "inherit"],
});
const [line] = await once(createInterface({ input: world.stdout }), "line");
const { origin, scope, owner, player } = JSON.parse(line);
const scene = new SceneProjectionClient(scope, () => sceneSocket(scope, player.credential, origin), changed);
await scene.connect();
await new WorldClient(origin).say({ credential: player.credential, scope }, actorId, "Good morning");
// ...
scene.disconnect();
world.kill("SIGTERM"); // wait for its exit (code 0) before starting the next world
```

`origin` is what `sceneSocket` and `WorldClient` take, and `scene` is the scene socket's URL on it. `scope` is the world and its first space, and `spaces` lists every space. `owner.credential` holds the owner's grants (observe, inspect, command, clock, operate, repair, purchase, MCP installation). `player.credential` may observe and command. Both are new every run.

An owner tool installs remote MCP servers on that world with the owner credential through `POST {origin}/v1/runtime/mcp/<action>` (`list`, `connect`, `connect-static`, `oauth-begin`, `oauth-callback`, `review`, `bind`, `refresh`, `revoke`), each body the `scope`, a fresh `commandId` and the action's fields, as `apps/runtime/test/dev-world.journey.postgres.test.ts` does. The request and answer shapes of these routes and of the effect approvals (`POST {origin}/v1/runtime/effects/<action>`: `approvals`, `approval`, `decide`, `revoke`, `uncertain`, `retry`, `resolve`) come from this package's root with their decoders (`McpBindRequest`, `decodeMcpInstallationsAnswer`, `EffectDecisionRequest`, `decodeEffectApprovalsAnswer` and the rest), from `packages/contracts/src/owner-controls.ts`. The world reaches only its own deterministic MCP server, whose endpoints are the ready line's `mcp` (`anonymous`, `static.url` with `static.token`, `oauth`), so these tests need no network and no outside account. The [development runbook](../../docs/runbooks/development.md#local-world) describes it.

**Start in a scenario.** `--scenario <name>` starts the world in a state the pack names, reached through ordinary protocol requests and the world's scripted model route, and prints the ready line, with `scenario` set to the name, only once that state is reached. The fixture world's scenarios, each with the owner's conversation with `fixture.keeper`:

- `runs`: a run with recorded steps, for a run drawer (`/v1/runtime/runs/search`, `/v1/runtime/runs/inspect`).
- `grants`: the internal grant `perception.list`, used once, which the owner can revoke (`/v1/runtime/activations/inspect` and `/configure`).
- `conversations`: a deferred activation turn and an offer refused as stale (`revision_conflict`), which a client offers to retry (`/v1/runtime/activations/inspect`, `readConversation`).
- `approvals`: an external write to the world's MCP server waiting for the owner to approve it (the call runs and the turn answers) or deny it (the call is refused and the turn answers), and an approved one whose outcome is uncertain, for the owner to mark done or failed (`/v1/runtime/effects/approvals`, `/uncertain`, `/decide`, `/resolve`). The world is at rest: each turn makes one call, and a waiting turn adds no runs until it is decided.
- `research`: a read of the world's MCP server, called by the keeper's proactive turn and held queued, so the turn waits for it (`/v1/runtime/activations/inspect`, `/v1/runtime/turns/status`, `/v1/runtime/runs/inspect`). This world runs no tool call for its whole session, a client's own included; use `approvals` to watch one complete.

A pack defines its own in `<pack>/local-scenarios/<name>.json`: a list of requests made as the owner or the player, a step polled until the world has finished its work, and whether the world runs or holds its actors' tool calls. The [runtime runbook](../../docs/runbooks/runtime.md#local-world-scenarios) gives the format and each scenario's state; `apps/runtime/test/dev-world-scenarios.journey.postgres.test.ts` reads each through `WorldClient`.

**Advance the clock.** The world is born with its clock paused (the ready line's `clock.running` is `false`), so it changes only when a test acts. The owner moves one space forward, the one its `scope` names, by a span of simulated milliseconds, and the `SceneProjectionClient` watching that space receives its patches as the steps commit. Each space keeps its own simulation time, so advance each entry of the ready line's `spaces` your test watches:

```ts
await fetch(new URL("/v1/runtime/clock/advance", origin), {
  method: "POST",
  headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
  body: JSON.stringify({ ...scope, spanMs: 86_400_000 }), // one simulated day
}); // { simulationTime, revision, commands, complete }; advance again while complete is false
```

A 503 may still have advanced the space, so do not repeat a `spanMs` blindly: send `{ ...scope, throughMs }`, the absolute simulation time to reach, which is safe to repeat.

The same pack, seed, scenario and advances give the same revisions and simulation times. A deployed world refuses it (`404 local_clock_unavailable`). The [runtime runbook](../../docs/runbooks/runtime.md#local-world-clock) gives the contract.

## Conformance suite

[`conformance/`](conformance/README.md) checks any client, in any language, against fixture-world scenarios through a small adapter. It runs one adapter in-process or any adapter program over NDJSON on stdio: `node packages/client/conformance/cli.mjs -- <adapter command>`. This SDK passes all of it per PR.

## Plain-text client

`pnpm text-client --tenant <id> --world <id> --timeline <id> --space <id> [--origin <url>]` (`text/`, launched by `bin/clockgrove-text.mjs`) connects to a world, such as one `pnpm dev:world` runs (`--origin` defaults to its `http://127.0.0.1:8787`; the ids and a credential come from its ready line). It prints each committed scene: the clock, the spaces and who is in each, what is happening, and what each actor is doing. It reads `say`, `influence`, `go`, `help` and `quit` from stdin. The credential comes from `--credential` or `CLOCKGROVE_CREDENTIAL` and is never printed. It imports only this package's public entry, which dependency-cruiser enforces.

## Published package

`@clockgrove/client` is the one Clockgrove package on npm; every other workspace package stays private. In the workspace its `exports` point at these TypeScript sources. `release/pack.mjs` builds the published tarball: it compiles `src/` and the contracts modules the client entry reaches into `dist/` (JavaScript and declarations), with `release/README.md`, the MIT licence and a manifest that has no dependencies. `release/verify.mjs` checks the tarball's checksum and contents, installs it into an empty project outside the workspace and runs `release/consumer/client.ts` there; `release/check.mjs` refuses a version already on the registry and any other package. CI publishes it with provenance; see the [release runbook](../../docs/runbooks/release.md).

## Tests

The tests run in Node with no browser or server: `pnpm --filter @clockgrove/client test`. `test/recorded-scene.journey.contract.test.ts` replays scene socket frames recorded from the runtime (`test/fixtures/scene-messages.json`, written by `pnpm record:scene-messages`); the `convergence-*` and `stream-convergence` contracts cover the reducer and the reconnect schedule. `test/world-client.journey.contract.test.ts` covers the request bodies, refusal mapping and Talk resend against a stub `fetch`. `test/conformance.journey.contract.test.ts` runs the conformance suite, `test/text-client.journey.contract.test.ts` prints the recorded fixture-world scene and round-trips one Say, and `test/package.journey.contract.test.ts` runs the release's pack, verify and check commands. Against a live world, `apps/runtime/test/dev-world.journey.postgres.test.ts` (per PR, in `test:db`) starts `pnpm dev:world`, connects the plain-text client with the ready line's player credential and round-trips a Say, then installs, reviews and revokes the local MCP server with the owner credential; started twice with one seed, it advances the clock one simulated day and receives the same patch revisions in both runs.
