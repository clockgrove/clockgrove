# @clockgrove/client

Every Clockgrove client talks to a world through this package. It holds the scene protocol (opening the scene socket, converging snapshots and patches into a committed projection, recovering after a lost connection), the runtime's HTTP reads and commands, and the Talk turn protocol. It depends only on `@clockgrove/contracts/client` and the platform `WebSocket` and `fetch`, and re-exports that whole entry, so a client imports the protocol's types and decoders from here alone. It has no UI-framework or DOM types and runs unchanged in a browser and in Node. Settings: [read commands](../../docs/protocols/settings.md). The wire contract is the [scene protocol specification](../../docs/protocols/scene-protocol.md); the runtime's design is the [realtime projection protocol](../../docs/protocols/realtime-projection.md).

## Connect

The client never holds a token. It takes a `CredentialProvider` (`src/credentials.ts`): a function that returns a fresh token from one of the world's trusted issuers, such as `() => game.token()`. The SDK calls it at each scene connect and reconnect, for each HTTP request (a resent Talk turn included), and for a fresh ticket when the current one expires within 5 s (`TICKET_RENEW_MARGIN_MS`). Expiry is measured from the answer's `expiresInMs` and the time the exchange was sent, so device clock skew does not matter.

The world's deployment lists the issuers it trusts (`TRUSTED_ISSUERS`; see the [runtime runbook](../../docs/runbooks/runtime.md#trusted-token-issuers)). A player's client passes the player's token. A game backend calling the world passes its own service token, from an issuer the world marks `"callerKind": "service"`.

`sceneSocket(scope, credential, origin, { fetch?, signal? })` (`src/transport.ts`):

1. Exchanges a fresh token for a connection ticket (`connectionTicket`: `POST /v1/connection-tickets`, the token as bearer, the scope as body).
2. Opens `/v1/projection` on `origin`, with the scope (tenant, world, timeline, space) as query parameters. The ticket travels only as the `clockgrove.ticket.<ticket>` subprotocol beside `clockgrove.scene.v1`; the token never reaches the socket or URL.

Exchange retries:

| Answer | Retry |
| --- | --- |
| transport failure, 429, 5xx, 401 `issuer-unavailable` | twice, after 1 s and 2 s |
| 401 `membership-banned` | none; final |
| any other 401 | once, with a fresh token |

A refused exchange (401 after that retry, or 403) makes the scene `authorization_lost` with no reconnect; the thrown `ApiRefusal` carries the answer's `reason`. Other failures follow the reconnect schedule below. The 30 s open timeout (`SCENE_OPEN_TIMEOUT_MS`) starts with the exchange, so a stalled exchange is a loss. `disconnect()` aborts an exchange in flight, even one waiting on the credential provider. `webSocketTransport(url, protocols)` wraps the platform `WebSocket`; tests or other runtimes can pass any `SceneSocketFactory`.

`SceneProjectionClient(scope, open, changed, telemetry?, cue?)` (`src/scene-stream.ts`) holds one current socket for the scope. `open(signal)` returns a socket or a promise of one; `signal` aborts when that connect is retired or times out. `connect()` retires any previous socket first. `disconnect()` retires it and stops every timer. A socket that arrives after `disconnect()` or a newer `connect()` is closed, and late messages from a retired socket are ignored. `cue` receives each transient cue, at most once per dedupe key for that cue's lifetime.

```ts
import { SceneProjectionClient, sceneSocket } from "@clockgrove/client";

const credential = () => game.token(); // your sign-in's fresh token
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

## In-page loopback

`loopbackTransport(source, scope)` implements `ProjectionSocket`, like `webSocketTransport`.
For an in-memory host, pass `() => loopbackTransport(host, scope)` to `SceneProjectionClient`.
The client imports no simulator; it uses the structural `LoopbackSceneSource` port.
Full snapshots, resume/ack, bounded pending delivery and close cleanup follow the scene protocol.
The [in-page host contract](../simulator/docs/in-page-host.md#scene-loopback) covers construction,
commands and single-player limits. Loopback serves one trusted local player without network,
credentials, persistence or runtime HTTP commands.

To switch worlds, disconnect and construct a new `SceneProjectionClient` with hosted scope and
a `sceneSocket` factory using the world's credentials; reuse the projection callback and call `connect()`.
`sceneSocket` opens `webSocketTransport` after a ticket exchange. Local state is not uploaded.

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

```ts
import { WorldClient } from "@clockgrove/client";

const world = new WorldClient("https://world.example");
const credential = () => game.token();
const access = { credential, scope, unauthorized: () => signOut() };
const receipt = await world.say(access, actorId, "Good morning");
if ("refused" in receipt) console.log(receipt.refused); // e.g. "world_mode_refused"
```

- **Commands** (`influence`, `say`, the conversation calls) answer a typed receipt or `{ refused }`: the server's error code or one of `CLIENT_RESULT_CODES`, `not_signed_in` (nothing sent: no access, or no token), `runtime_unavailable` (no answer) or `invalid_answer` (undecodable answer). Only a transport failure or a 5xx counts as `failed` in the `interaction_outcome` measurement.
- **Change the viewed space** (`changeViewedSpace`) answers a `FollowDisposition`: `"changed"` when accepted, `"denied"` on a 401, a 403 or no token, or `"failed"` on a transport failure, 401 `issuer-unavailable` or any other answer. It never calls `unauthorized`.
- **Reads** (`readDirectory`, `readWorldStatus`, `readWorldReadiness`, `readEntity`, `readWhy`, `readFlashback`, `readMarks`, `readViewTrace`) take an `AbortSignal` and throw `ApiRefusal` with the HTTP status and the answer's `reason` (else its `error` code). A transport or decoding failure or a 401 `issuer-unavailable` is 503; no token is 401. An answer about another scope, entity, zone or journal entry than the one asked for is refused as 403.
- **Talk** (`ConversationTurns`, `src/turns.ts`) streams a turn as NDJSON. Deltas go to `onProvisional` for display only. A stream that ends without a receipt or refusal is resent under the same message id, at most 3 times, after reading the turn's durable status. A tool or approval wait polls that status once a second for up to 180 s. The turn in flight is kept in a `PendingTurnStore` (in memory by default; a browser host can pass `sessionStorage`), so `resumeTurn` settles it after a reload.

`tasks <applicationRunId>` reads existing authoring workflow state/deadline/evidence under `runtime:world-author`, without transitions. Quote opaque IDs containing whitespace/escapes with `JSON.stringify(runId)`; refusals allow subsequent commands. SDK exports: `decodeAuthoringWorkflowRequest`, `decodeAuthoringWorkflowView`, `decodeAuthoringWorkflowSnapshot`, `WorldClient.readAuthoringWorkflow`.

## Run a local world

Client tests launch a world process and connect only through its protocol. From a checkout pinned to the client's supported commit, run `node <checkout>/scripts/dev-world.mjs --port 0 [--pack <dir>] [--seed <text>]`; programs launch Node directly instead of `pnpm dev:world`. The world prints one JSON ready line on stdout when accepting connections; SIGTERM removes everything it created and exits 0. Identical packs and seeds reproduce worlds. The [development runbook](../../docs/runbooks/development.md#local-world) lists every option and ready-line field.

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
// The ready line's token lasts as long as the world, so the provider returns it each time.
const credential = async () => player.credential;
const scene = new SceneProjectionClient(scope, () => sceneSocket(scope, credential, origin), changed);
await scene.connect();
await new WorldClient(origin).say({ credential, scope }, actorId, "Good morning");
// ...
scene.disconnect();
world.kill("SIGTERM"); // wait for its exit (code 0) before starting the next world
```

- **Owner controls.** With `owner.credential`, an owner tool manages MCP servers (`POST {origin}/v1/runtime/mcp/<action>`) and effect approvals (`POST {origin}/v1/runtime/effects/<action>`). This package exports their request and answer shapes and decoders (`McpBindRequest`, `decodeMcpInstallationsAnswer`, `EffectDecisionRequest`, `decodeEffectApprovalsAnswer` and the rest, from `packages/contracts/src/owner-controls.ts`). The world reaches only its own deterministic MCP server, so tests need no network.
- **Scenarios.** `--scenario <name>` starts the world in a state the pack names (`runs`, `grants`, `conversations`, `approvals`, `research` in the fixture world). See [local world scenarios](../../docs/runbooks/runtime.md#local-world-scenarios).
- **Clock.** The world starts paused. The owner advances one space at a time with `POST {origin}/v1/runtime/clock/advance` and `{ ...scope, spanMs }`, or the repeat-safe `{ ...scope, throughMs }`; the watching `SceneProjectionClient` receives the patches. See [local world clock](../../docs/runbooks/runtime.md#local-world-clock).

## Play a private game

```ts
import { PrivateGameClient } from "@clockgrove/client";

const games = new PrivateGameClient(origin);
const { answer, token } = await games.start();
if (!token) throw new Error("Missing guest token");
const next = await games.act(answer.gameId, token, { kind: "move", exit: "north" });
if (next.refusal) console.log(await games.why(answer.gameId, token));
```

Keep the guest token secret and save it with the game id to resume. With a trusted visitor token, call `start(token)` and keep using your own credential. Call `current`, `score`, `whyScore`, `journal`, `undo`, `startOver` or `restart` with the same id and token. HTTP errors throw `ApiRefusal`. A refused action returns a `PrivateGameAnswer` with a refusal code and reason.

## Conformance suite

[`conformance/`](conformance/README.md) checks any client, in any language, against fixture-world scenarios through a small adapter: `node packages/client/conformance/cli.mjs -- <adapter command>`. This SDK passes all of it per PR.

## Plain-text client

`pnpm text-client --tenant <id> --world <id> --timeline <id> --space <id> [--origin <url>]` (`text/`, launched by `bin/clockgrove-text.mjs`) connects to a world. `--origin` defaults to `pnpm dev:world`'s `http://127.0.0.1:8787`; the ids and a credential come from its ready line. It prints each committed scene (the clock, the spaces and who is in each, what is happening, what each actor is doing) and reads `say`, `influence`, `go`, `home`, `journal`, [`residents <actorId> [beforeSequence]`](../../docs/protocols/resident-history.md), [`ecology`](../../docs/protocols/ecology-observation.md), `tasks`, `help` and `quit` from stdin. `home` prints the caller's world directory and the current scope's complete public world status as labeled JSON text; refusals print and leave the client ready for another command. `journal [afterEventId]` prints the complete permitted feed and one away-summary page, including its read-through and optional continuation cursor. It never marks the summary read; pass the returned continuation to read the next page. The cursor may be a JSON string: enter `journal ` followed by `JSON.stringify(returnedCursor)` to preserve whitespace, quotes and backslashes exactly (for example, `journal "rain  storm:event:0"`). The credential comes from `--credential` or `CLOCKGROVE_CREDENTIAL` and is never printed. It imports only this package's public entry, enforced by dependency-cruiser.

## Published package

`@clockgrove/client` is the one Clockgrove package on npm; every other workspace package is private. In the workspace its `exports` point at the TypeScript sources.

- `release/pack.mjs` builds the tarball: `src/` and the contracts modules the client entry reaches, compiled to `dist/` (JavaScript and declarations), plus `release/README.md` (the npm README), the MIT licence and a manifest with no dependencies.
- `release/verify.mjs` checks the tarball's checksum and contents, installs it into an empty project outside the workspace and runs `release/consumer/client.ts` there. It also type-checks the npm README's one TypeScript example.
- `release/check.mjs` refuses a version already on the registry and any other package.

CI publishes with provenance; see the [release runbook](../../docs/runbooks/release.md).

## Tests

Node tests: `pnpm --filter @clockgrove/client test`. Text parity: `pnpm test:a11y` against `dev:world`.

| Test | Covers |
| --- | --- |
| `test/recorded-scene.journey.contract.test.ts` | Replays scene frames recorded from the runtime (`test/fixtures/scene-messages.json`, written by `pnpm record:scene-messages`); the ticket exchange at connect and reconnect, refused-token retry, ticket renewal, clock skew, and an exchange timeout aborted by disconnect. |
| `test/convergence-*`, `test/stream-convergence.*` | The reducer and the reconnect schedule. |
| `test/world-client.journey.contract.test.ts` | Request bodies, refusal mapping and Talk resend against a stub `fetch`. |
| `test/conformance.journey.contract.test.ts` | The conformance suite. |
| `test/text-client.journey.contract.test.ts` | Prints the recorded fixture-world scene and round-trips one Say. |
| `test/package.journey.contract.test.ts` | The release's pack, verify and check commands. |

The local-world journeys in `apps/runtime/test/` exercise this SDK against a running world ([development runbook](../../docs/runbooks/development.md#local-world)).
