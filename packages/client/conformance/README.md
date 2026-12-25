# Client conformance suite

This suite checks a Clockgrove client in any language or engine. A client built from the [scene protocol specification](../../../docs/protocols/scene-protocol.md) passes it without reading the TypeScript SDK. It drives scenarios through a small adapter around the client, using fixture-world frames recorded from the runtime, and checks what the client sends and reports.

[word-budget]: # (55)

## What it proves

Each scenario in [`scenarios.json`](scenarios.json) states one rule in its `claim`:

- Connecting sends one `resume` with no applied revision once the socket opens, and the first snapshot makes the scene `ready` and is acknowledged.
- An in-order patch commits at once. An out-of-order patch is buffered and committed once it is contiguous.
- A gap that is still buffered waits 1 s, then asks for a backfill by resuming from the committed revision. A gap of more than 64 revisions asks for a snapshot at once.
- A socket the platform refuses to create is final `unavailable`. An error or close before a socket opens is a loss to reconnect from, and so is a socket not open 30 s after its creation.
- After every projection message, stale re-deliveries included, the client acknowledges the committed revision if it is among the last four delivered.
- A snapshot with a new audience replaces the scene directly; a patch with a new audience asks for a snapshot.
- A snapshot carrying empty `routes`, `movements` and `activities` is accepted as if they were absent.
- A cue is shown at most once per dedupe key while the key counts: for the cue's lifetime from its arrival.
- A dropped socket reports `recovering` and keeps the scene. The client reconnects within the first `SCENE_RECONNECT` window: no new socket before 500 ms, one by 1000 ms. It then resumes from the last applied revision.
- A server `disconnect` with reason `unauthorized` is `authorization_lost`, and a frame with a newer protocol version is `unsupported_protocol_version`. Both are final: the client never reconnects.
- Say and Influence send the exact routes and bodies. A receipt is returned as decoded, a Say audience with its typed values. A refusal passes the server's error code through, and a 401 also reports the lost credential. Without an answer, with an answer the client cannot decode, or without a credential, the result is `runtime_unavailable`, `invalid_answer` or `not_signed_in`.

Per PR, `packages/client/test/conformance.journey.contract.test.ts` runs every scenario against the TypeScript SDK in-process, and three through the CLI and a child process.

[word-budget]: # (350)

## Scenario format

`scenarios.json` holds:

- `origin` and `credential`: what the runner tells the client to use. The credential is a token string; an adapter whose client takes a credential provider (as this SDK does) wraps it in one.
- `frames`: named server text frames. They are the recorded frames verbatim, plus three derived ones that `source` describes.
- `scenarios`: each has a `name`, a `claim`, the `scope` (tenant, world, timeline and space) and ordered `steps`.

Each step is an object with one key. Every expected value is literal.

| Step | Meaning |
| --- | --- |
| `{"connect": {}}` | Start the client for the scope. |
| `{"open": {}}` | The current socket opened. |
| `{"deliver": "<frame name>"}` | The server sent that frame on the current socket. |
| `{"close": {}}` | The server closed the current socket. |
| `{"error": {}}` | The current socket reported an error. |
| `{"refuse": {}}` | From now on, the platform refuses to create the client's sockets: the attempt fails at once and opens no socket. |
| `{"advance": ms}` | The client's clock moves forward `ms`. |
| `{"command": {...}}` | Send `{"kind":"say","actorId","text"}` or `{"kind":"influence","objectId","resourceKind","expectedRevision"}`. |
| `{"respond": {"status", "body"}}` | Answer the outstanding HTTP request with that status and JSON body. |
| `{"unanswered": {}}` | The outstanding HTTP request gets no answer: it fails in transport. |
| `{"signOut": {}}` | The client no longer holds a credential. |
| `{"expectSent": [...]}` | Every frame sent since the previous `expectSent`, compared as parsed JSON. |
| `{"expectSockets": n}` | The number of sockets the client has opened. |
| `{"expectState": {"status", "revision", "entities"?}}` | The latest reported state. `revision` is a decimal string or null, and `entities` is the sorted entity ids. |
| `{"expectRequest": {"method", "path", "authorization"?, "body"}}` | The next request. In `body`, the string `"$uuid"` matches any UUID. |
| `{"expectResult": {...}}` | The next command result: `{"receipt": ...}` or `{"refused": "<code>"}`, plus `"unauthorized": true` when the client reported a lost credential. |
| `{"expectCues": [...]}` | The dedupe keys of every cue the client showed since the previous `expectCues`, in order. |

[word-budget]: # (363)

## Statuses

`expectState.status` is compared exactly. The [scene protocol's Client status section](../../../docs/protocols/scene-protocol.md#client-status) specifies the vocabulary; in short:

| Status | When |
| --- | --- |
| `connecting` | A socket is opening, or the current socket has not reached `ready` yet. A `recovery/snapshot_required` before the first snapshot stays `connecting`. |
| `ready` | A projection is committed and delivered on the current socket, with no buffered patch and no outstanding snapshot or backfill. |
| `recovering` | After `ready` on this socket: a patch is buffered (an out-of-order patch reports `recovering` at the committed revision), a backfill or snapshot is outstanding, or `recovery/snapshot_required` arrived. Also when a reconnect is scheduled, keeping the scene; the new socket reports `connecting` until it is `ready`. |
| `unavailable` | Final: reconnects ran out, the socket failed or the stream broke. |
| `authorization_lost` | Final: `disconnect/unauthorized`. |
| A compatibility code, such as `unsupported_protocol_version` | Final: a newer server's version, or a code with no older-server direction. |

[word-budget]: # (167)

## Adapter protocol

The runner sends an adapter actions and receives events (`adapter.ts`). Over a process, each is one JSON object per line (NDJSON): actions on the adapter's stdin, events on its stdout. Each scenario starts a fresh adapter process; closing stdin ends it. Use stderr for logs.

Actions, from the runner:

```
{"type":"connect","scope":{"tenantId":"…","worldId":"…","timelineId":"…","spaceId":"…"},"credential":"…","origin":"http://conformance.test"}
{"type":"open"}
{"type":"deliver","frame":"<the server text frame>"}
{"type":"close"}
{"type":"error"}
{"type":"refuse"}
{"type":"advance","ms":500}
{"type":"command","command":{"kind":"say","actorId":"…","text":"…"}}
{"type":"respond","status":200,"body":{…}}
{"type":"unanswered"}
{"type":"signOut"}
```

Events, from the adapter:

```
{"type":"socket"}
{"type":"send","frame":"<the client text frame>"}
{"type":"state","status":"ready","revision":"25","entities":["a","b"]}
{"type":"request","method":"POST","path":"/v1/runtime/say","authorization":"Bearer …","body":{…}}
{"type":"result","result":{"refused":"conversation_muted"}}
{"type":"cue","dedupeKey":"lamp-flicker"}
{"type":"done"}
{"type":"error","message":"…"}
```

After each action, the adapter writes `done` once the client has settled (nothing more happens without another action), or `error` if it cannot perform the action. A `command` settles once its request was made. A `respond` settles once the command has its result. An action not settled within 10 s fails its scenario.

[word-budget]: # (139)

## Run it against another language's client

1. Write an adapter program around your client. Give the client a socket it can drive itself. On `open`, `deliver`, `close` and `error`, call the client's socket handlers. After `refuse`, make the client's socket creation fail. Report each frame the client sends as `send`, each socket it opens as `socket`, and each cue it shows as `cue`.
2. Give the client an HTTP transport that reports each request as `request` and waits for the `respond` action before answering, or fails in transport on `unanswered`. On `signOut`, drop the client's credential.
3. Give the client a clock that only `advance` moves: timers, elapsed time, and the reconnect jitter, which may be fixed at its midpoint.
4. Report each status change as `state`, and each command's answer as `result`.
5. From the repository root, run `node packages/client/conformance/cli.mjs -- <your adapter command…>`, for example `-- python3 my_adapter.py`. `--only name,name` runs some scenarios. The CLI prints `pass`, or `FAIL` with the first mismatch, per scenario. It exits 1 if any failed and 2 on bad arguments or an unknown `--only` name.

Node 24 or later runs the CLI with no build step.

[word-budget]: # (195)

## The TypeScript SDK

`sdk-adapter.ts` adapts `@clockgrove/client`: `SceneProjectionClient` with an injected socket factory, and `WorldClient` with an injected `fetch`. The SDK uses the global `setTimeout`, `performance.now()` and `Math.random()`; the Vitest test fakes timers and fixes `Math.random` at 0.5. `sdk-stdio.mjs` serves the same adapter over stdio with a virtual timer queue:

```
node packages/client/conformance/cli.mjs -- node packages/client/conformance/sdk-stdio.mjs
```

`pnpm --filter @clockgrove/client test test/conformance.journey.contract.test.ts` runs the whole suite.

[word-budget]: # (201)
