# @clockgrove/client

[![npm](https://img.shields.io/npm/v/@clockgrove/client)](https://www.npmjs.com/package/@clockgrove/client)
[![Downloads](https://img.shields.io/npm/dm/@clockgrove/client)](https://www.npmjs.com/package/@clockgrove/client)
[![Quality](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml/badge.svg)](https://github.com/clockgrove/clockgrove/actions/workflows/quality.yml)
[![Node](https://img.shields.io/node/v/@clockgrove/client)](https://www.npmjs.com/package/@clockgrove/client)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/clockgrove/clockgrove/blob/main/LICENSE)

This SDK handles scene sockets, snapshot and patch convergence, recovery, HTTP commands and reads, private living worlds and Talk turns. It re-exports its sole package dependency, `@clockgrove/contracts/client`. Browser and Node clients use platform `WebSocket` and `fetch` without DOM or framework types. See [settings](../../docs/protocols/settings.md), the [scene wire contract](../../docs/protocols/scene-protocol.md) and [realtime projection design](../../docs/protocols/realtime-projection.md).

Requires Node.js 24 or newer.

[word-budget]: # (57)

## Connect

The SDK stores no token. Supply a `CredentialProvider` (`src/credentials.ts`) such as `() => game.token()`. It supplies fresh tokens on scene connections, reconnections, HTTP requests (including Talk resends) and ticket renewal within 5 s of expiry (`TICKET_RENEW_MARGIN_MS`). Measuring `expiresInMs` from exchange send avoids device clock skew.

Players use their own tokens. Game backends use service tokens from issuers marked `"callerKind": "service"` in the world's [`TRUSTED_ISSUERS`](../../docs/runbooks/runtime.md#trusted-token-issuers).

`sceneSocket(scope, credential, origin, { fetch?, signal? })` (`src/transport.ts`):

1. Exchanges a fresh token for a connection ticket (`connectionTicket`: `POST /v1/connection-tickets`, the token as bearer, the scope as body).
2. Opens `/v1/projection` on `origin`, with the scope (tenant, world, timeline, space) as query parameters. The ticket travels only as the `clockgrove.ticket.<ticket>` subprotocol beside `clockgrove.scene.v1`; the token never reaches the socket or URL.

Exchange retries:

| Answer | Retry |
| --- | --- |
| transport failure, 429, 5xx, 401 `issuer-unavailable` | twice, after 1 s and 2 s |
| 401 `membership-banned` | none; final |
| any other 401 | once, with a fresh token |

A refused exchange (401 after that retry, or 403) makes the scene `authorization_lost` with no reconnect; the thrown `ApiRefusal` carries the answer's `reason`. Other failures follow the reconnect schedule below. The 30 s open timeout (`SCENE_OPEN_TIMEOUT_MS`) starts with the exchange, so stalled exchanges are losses. `disconnect()` aborts an exchange in flight, even one waiting on the credential provider. `webSocketTransport(url, protocols)` wraps the platform `WebSocket`; tests or other runtimes can pass any `SceneSocketFactory`.

`SceneProjectionClient(scope, open, changed, telemetry?, cue?)` (`src/scene-stream.ts`) holds one current socket for the scope. `open(signal)` returns a socket or a promise of one; `signal` aborts when that connect is retired or times out. `connect()` first retires any previous socket; `disconnect()` retires it and stops every timer. A socket that arrives after `disconnect()` or a newer `connect()` is closed, and late messages from a retired socket are ignored. `cue` receives each transient cue, at most once per dedupe key for that cue's lifetime.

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

[word-budget]: # (381)

## In-page loopback

Pass `() => loopbackTransport(host, scope)` to `SceneProjectionClient` for one trusted in-memory player. Like `webSocketTransport`, it implements `ProjectionSocket` with snapshots, resume/ack, bounded pending delivery and close cleanup. The structural `LoopbackSceneSource` port requires no simulator import, network, credentials, persistence or runtime HTTP commands. See [construction, commands and limits](../simulator/docs/in-page-host.md#scene-loopback).

To switch worlds, disconnect and create a `SceneProjectionClient` with the hosted world's scope, the same callback and a world-credential `sceneSocket` factory; `connect()` exchanges a ticket and opens `webSocketTransport`. Local state stays local.

[word-budget]: # (81)

## Receive the feed

`changed(status, livingScene, projection)` sees only committed projections: a snapshot, or a patch starting at the last applied revision. Out-of-order patches wait until contiguous; partial patches are never published. `status` is a `SceneStreamStatus`:

- `connecting`: a socket is opening; no scene yet.
- `ready`: the projection is committed and current.
- `recovering`: a gap or lost connection is being repaired; the last committed scene is kept.
- `unavailable`: reconnection gave up; call `connect()` to retry.
- `authorization_lost`: the runtime refused the credential or the observe grant.
- a `SceneCompatibilityCode` (e.g. `unsupported_protocol_version`): final; the projection is discarded and the client retired.

The pure reducer (`initialConvergence(scope)`, `reduceProjection(state, action)` in `src/convergence.ts`) returns recovery requests without sockets, clocks or network access. For manual patching, use `applyScenePatch`, `livingSceneOf` and `sameSceneScope` (`src/scene-patch.ts`).

[word-budget]: # (129)

## Recover after a dropped connection

- A close, back-pressure, a lost server ledger or a rejoin reconnects on a fresh socket with jittered exponential backoff (`SCENE_RECONNECT`: 1 s first delay, doubling over 5 attempts, each randomly cut by up to half). The new socket resumes from the last applied revision. An applied projection resets the count; the sixth loss in a row is `unavailable`.
- A socket is replaced without backoff, using a fresh token, 5 s before its token's authentication expires (the ticket answer's `authenticationExpiresInMs`), and at once on `disconnect/authentication_expired`. The scene stays `recovering` until the new socket delivers.
- A patch gap is repaired on the current socket (`SCENE_RECOVERY`: at most 4 buffered patches and a 64-revision gap, 1 s to wait for reordered predecessors). The client requests a backfill; 30 s without progress escalates to a snapshot request, and a stalled one to a reconnect.
- A server older than the client (a deployment swap) is waited out: the scene is discarded and the client reconnects without an attempt cap, the delay capped at `SCENE_OLDER_SERVER_MAX_DELAY_MS` (16 s).
- A newer or unknown version is final at once, reported as its `SceneCompatibilityCode`.

[word-budget]: # (195)

## Local scene state

`reduceSceneState(state, event)` (`src/scene-state.ts`) retains one `SceneStateProjection` from `emptyScene` across sign-in, sign-out and scope changes. Replacements increment intent; dropping older-intent or foreign-scope events prevents slow sockets overwriting the current world.

[word-budget]: # (33)

## Telemetry

`ClientTelemetry` (`src/telemetry.ts`), `{ measure(name, category, value) }`, optionally receives reducer latency, scene recovery and socket errors; otherwise nothing is measured.

HTTP calls (including tickets) forward W3C `traceparent` unchanged or generate one. Try `const { value, traceId } = await world.say(access, actorId, "Hello", { traceparent }).withTrace()`. Object results and `ApiRefusal` expose `traceId` directly. Missing, invalid or inaccessible final `traceresponse` leaves the ID `undefined`.

[word-budget]: # (66)

## Send a command

`WorldClient(origin, { fetch?, telemetry? })` (`src/world-client.ts`) calls the credential provider once per HTTP `POST` for a fresh bearer token. Commands take `WorldAccess` (provider, observed scope and optional hooks).

- `unauthorized` handles 401 except `issuer-unavailable` (issuer outage).
- `worldModeRefused` handles paused or read-only refusals.
- `live` checks whether access remains current.

```ts
import { WorldClient } from "@clockgrove/client";

const world = new WorldClient("https://world.example");
const credential = () => game.token();
const access = { credential, scope, unauthorized: () => signOut() };
const receipt = await world.say(access, actorId, "Good morning");
if ("refused" in receipt) console.log(receipt.refused); // e.g. "world_mode_refused"
```

- **Commands** (`influence`, `say`, conversation calls) return typed receipts or `{ refused }` carrying server errors or `CLIENT_RESULT_CODES` values. These include `not_signed_in` (no access/token, nothing sent), `runtime_unavailable` (no answer) and `invalid_answer` (undecodable). Only transport failures and 5xx count as `failed` in `interaction_outcome`.
- [Shared visitor commands](../../docs/protocols/visitor-anchors.md)
- **`changeViewedSpace`** returns a `FollowDisposition` of `"changed"` on acceptance, `"denied"` for missing tokens or 401/403, otherwise `"failed"` (including transport failures and 401 `issuer-unavailable`). It never calls `unauthorized`.
- **Reads** (`readDirectory`, `readWorldStatus`, `readWorldReadiness`, `readEntity`, `readWhy`, `readFlashback`, `readMarks`, `readViewTrace`, `readVisitorLook`, `readNotebook`, `readGuestPerceptions`) take an `AbortSignal` and throw `ApiRefusal` with status and `reason` (fallback `error`). Transport/decoding failures and 401 `issuer-unavailable` map to 503, missing tokens to 401, mismatched scopes, entities, zones or entries to 403.
- **Talk** (`ConversationTurns`, `src/turns.ts`) streams a turn as NDJSON. Deltas go to `onProvisional` for display only. If the stream ends without a receipt or refusal, the client reads durable turn status and retries up to 3 times with the same message id. A tool or approval wait polls that status each second for up to 180 s. `PendingTurnStore` keeps the pending turn in memory by default. Browser hosts can pass `sessionStorage` so `resumeTurn` settles it after reload.

`tasks <applicationRunId>` reads existing authoring workflow state/deadline/evidence under `runtime:world-author`, without transitions. Quote opaque IDs containing whitespace/escapes with `JSON.stringify(runId)`; refusals allow subsequent commands. SDK exports: `decodeAuthoringWorkflowRequest`, `decodeAuthoringWorkflowView`, `decodeAuthoringWorkflowSnapshot`, `WorldClient.readAuthoringWorkflow`.

[word-budget]: # (323)

## Submit a settled pose

With `runtime:world-move-object`, submit a movable object’s settled pose against the observed scene revision.
Use signed decimal integer strings in frame units (`"200"` means 0.2 m at millimeter precision),
a fresh command ID, ISO timestamp and current partition epochs (decimal strings).
Retry unchanged for unknown outcomes.

```ts
const move = await world.moveObjectWithinSpace({ credential, scope }, {
  commandId, issuedAt, routingEpoch, authorityEpoch, objectId,
  expectedRevision: BigInt(scene.revision),
  pose: { frameId, frameVersion, coordinates },
});
if (move.status === "committed") console.log(move.revision);
else if (move.status === "denied") console.warn(move.reasonCode);
else if (move.status === "refused") console.warn(move.refusal);
else console.warn(move.refused, move.reason);
```

Scene poses remain authoritative.

[word-budget]: # (99)

## Run a local world

Client tests launch a world process and connect only through its protocol. From a checkout pinned to the client's supported commit, run `node <checkout>/scripts/dev-world.mjs --ephemeral --port 0 [--pack <dir>] [--seed <text>]`; programs launch Node directly instead of `pnpm dev:world`. The world prints one JSON ready line on stdout once accepting connections; SIGTERM removes everything it created and exits 0. Identical packs and seeds reproduce worlds. The [development runbook](../../docs/runbooks/development.md#local-world) lists every option and ready-line field.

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
// The ready-line token lasts as long as the world.
const credential = async () => player.credential;
const scene = new SceneProjectionClient(scope, () => sceneSocket(scope, credential, origin), changed);
await scene.connect();
await new WorldClient(origin).say({ credential, scope }, actorId, "Good morning");
// ...
scene.disconnect();
world.kill("SIGTERM"); // wait for its exit (code 0) before starting the next world
```

- **Owner controls.** With `owner.credential`, an owner tool manages MCP servers (`POST {origin}/v1/runtime/mcp/<action>`) and effect approvals (`POST {origin}/v1/runtime/effects/<action>`). Their request and answer shapes and decoders are exported (`McpBindRequest`, `decodeMcpInstallationsAnswer`, `EffectDecisionRequest`, `decodeEffectApprovalsAnswer`, etc., from `packages/contracts/src/owner-controls.ts`). The world reaches only its own deterministic MCP server, so tests need no network.
- **Scenarios.** `--scenario <name>` starts the world in a state the pack names (`runs`, `grants`, `conversations`, `approvals`, `research` in the fixture world). See [local world scenarios](../../docs/runbooks/runtime.md#local-world-scenarios).
- **[Clock](../../docs/world-and-play.md#time).** The world starts paused. The owner advances one space at a time with `POST {origin}/v1/runtime/clock/advance` and `{ ...scope, spanMs }`, or the repeat-safe `{ ...scope, throughMs }`; the watching `SceneProjectionClient` receives patches. See [local world clock](../../docs/runbooks/runtime.md#local-world-clock).

[word-budget]: # (306)

## Play a private living world

Connect the official MCP client to a [guest world](../../docs/protocols/mcp/guest-play.md).
Use each player's own token and show them only their answers.

```ts
import { LivingWorldClient } from "@clockgrove/client";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const connection = new Client({ name: "reader", version: "1.0.0" });
await connection.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)));
const play = new LivingWorldClient(connection);
const start = await play.start();
if (!start.ok) console.log(start.reason);
else {
  const { token, look, may } = start.value;
  console.log(look.place.name);
  const move = may?.act.find(action => action.kind === "go");
  if (move) {
    const turn = await play.act(token, { action: move });
    if (!turn.ok) console.log(turn.reason);
    else if (turn.value.outcome.status === "refused") console.log(turn.value.outcome.reason);
    else console.log(turn.value.look);
  }
}
await connection.close();
```

Share the invitation with a friend for `play.join({ invitation })`. Use `recap(token)` to catch up.
If the page includes `earlier`, read the previous page with `recap(token, { before: earlier })`. Use
`games(token)` for scores. To switch apps, show only the player the single-use words from
`pass(token)`. The next app calls `carryOn(pass)` and uses the returned token.

[word-budget]: # (158)

## Re-run a recorded model call

`ModelRerunClient.rerun` sends [`POST /v1/runtime/model-calls/rerun`](../../docs/protocols/model-costs.md#preview-a-recorded-model-call) once per variant; `setBudget` sends `/rerun-budget`.

[word-budget]: # (16)

## Conformance suite

Run [`clockgrove-conformance` from npm](release/README.md#test-a-client-in-any-language) or [from source](conformance/README.md) with `node packages/client/conformance/cli.mjs -- <adapter command>`. PRs test this SDK.

[word-budget]: # (20)

## Plain-text client

`pnpm text-client --tenant <id> --world <id> --timeline <id> --space <id> [--origin <url>]` (`text/`, launched by `bin/clockgrove-text.mjs`) connects to a world. `--origin` defaults to `pnpm dev:world`'s `http://127.0.0.1:8787`; the ids and a credential come from its ready line. It prints each committed scene (clock, spaces, occupants, events and actor activities) and reads `say`, `influence`, `go`, `home`, `journal`, [`residents <actorId> [beforeSequence]`](../../docs/protocols/resident-history.md), [`ecology`](../../docs/protocols/ecology-observation.md), `tasks`, `help` and `quit` from stdin. `home` prints the caller's world directory and the current scope's complete public world status as labeled JSON text; refusals print and the client keeps reading. `journal [afterEventId]` prints the complete permitted feed and one away-summary page, including its read-through and optional continuation cursor. It never marks the summary read; pass the continuation for the next page. The cursor may be a JSON string: enter `journal ` followed by `JSON.stringify(returnedCursor)` to preserve whitespace, quotes and backslashes exactly. The credential comes from `--credential` or `CLOCKGROVE_CREDENTIAL` and is never printed. It imports only this package's public entry, enforced by dependency-cruiser.

[word-budget]: # (165)

## Published package

Only `@clockgrove/client` has a public workspace manifest. Its exports target TypeScript sources. World tools share its workflow.

- `release/pack.mjs` packages compiled client and reachable contracts modules (`dist/` JavaScript and declarations), `release/README.md`, MIT licence and dependency-free manifest.
- It also ships the contracts' realtime-projection goldens at `golden/realtime-projection/`.
- `release/verify.mjs` verifies checksum and contents, installs in an empty project outside the workspace, runs `release/consumer/client.ts` and type-checks the npm README example.
- `release/check.mjs` refuses a version already on the registry and any other package.

CI publishes with provenance; see the [release runbook](../../docs/runbooks/release.md).

[word-budget]: # (92)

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

[word-budget]: # (132)

## Pictures and sound

Call `WorldClient.readTurnMedia(credential, scope, request, signal)` or
`PrivateGameClient.readTurnMedia(gameId, token, request)` on the same world.
Start with `{ turnMedia: "available" }` for the player's list. Choose
`pictures`, `painting`, `strip`, `sound`, `both` (drawing and sound) or `radio`.
Optional `presents` defaults to `both`. Read the current `answer` and ordered
`content` with descriptions, transcripts, notices and inline base64 files.
For pending radio, ask again with `{ turnMedia: "radio", clip }`.
`WorldClient.keepTurnMedia` keeps a shared visitor's `pictures` and `sound` switches,
which `{ turnMedia: "preferred" }` follows. `WorldClient.searchMedia` finds brought media by words.

[word-budget]: # (74)

For a shared visitor, `{ turnMedia: "board", gameId }` draws the notebook with
any account the game released. Pass `before` for an earlier page. Use
`memoryRequest(reply, sourceIndex)` or `reviewRequest(gameId, character, from, until)`
to select a hearing. Skip the read on `null`. The latter uses simulation milliseconds
and excludes `until`. `hearingWindow` also gives the timed transcript locally.

Call `SoundVisits.returning()` on one instance per player for each message to
choose a clip after a break. The default is 30 minutes. Pass `now` and
`returnAfterMs` to the constructor to change it. Bound a read with
`AbortSignal.timeout(ms)` as the shared signal or private `options.signal`.

[word-budget]: # (106)
