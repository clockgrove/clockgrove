# Scene protocol specification

- Server design: [realtime projection](realtime-projection.md).
- TypeScript client: [`@clockgrove/client`](../../packages/client/README.md), with the contracts'
  client entry (`packages/contracts/src/client.ts`) built in.
- Recorded frames: [`scene-messages.json`](../../packages/client/test/fixtures/scene-messages.json).
- [Resident histories](resident-history.md). Pinned sources prevail.

## Overview

A **scene** projects one timeline’s space through a snapshot and ordered patches. Only the world grants visibility. Say, Influence and viewed-space commands use HTTP. Frames must be UTF-8 JSON text. Diagnostic correlation IDs reject outer whitespace.

## Value conventions

- **ID:** non-empty string, no outer whitespace. Opaque: compare, never parse.
- **Revision:** string, canonical unsigned decimal (`"0"`, `"25"`), unbounded. Examples exceed
  2^53: use a 64-bit unsigned or big integer, never a double.
- **Simulation time:** revision form; simulated milliseconds since the timeline began, at the
  world clock's speed.
- **Signed decimal:** string, canonical decimal, optional `-`. Coordinates, origins, gravity,
  transforms.
- **Timestamp:** RFC 3339 UTC with `Z` and an optional 1 to 9 digit fraction
  (`2026-12-02T09:20:45.918Z`), on a real date.
- **Integer:** JSON integer within ±(2^53 − 1). **Basis points:** integer 0 to 10000 (100 %).
- **Colour:** `#rrggbb`, lowercase. **SHA-256:** 64 lowercase hex characters.

Fields default to required. Omit absent optional fields unless `null` is specified.
Decoders reject unknown fields, missing required fields, wrong types and empty strings.
Clients should too.

## Versions and compatibility

- **Protocol** `1`: `protocolVersion` of every envelope and control.
- **Projection** `2` only. Before applying frames, check snapshot `compatibility.projectionVersion`
  and patch `set_compatibility`.
- **Client** `1`: `compatibility.clientVersion`.

New optional fields or operations within a projection version break older decoders.
Decoders check versions before shape for stable errors; missing versions are missing fields.

- `unsupported_protocol_version`: `protocolVersion` is not 1.
- `unsupported_projection_version`: `projectionVersion` is not 2.
- `unsupported_client_version`: `clientVersion` is not 1.

See [Reconnect and recovery](#reconnect-and-recovery).

## Connecting

Every client first exchanges its token for a ticket. Browsers cannot set WebSocket headers.

```
POST /v1/connection-tickets
Authorization: Bearer <token>

{ "tenantId": "<id>", "worldId": "<id>", "timelineId": "<id>", "spaceId": "<id>" }
```

The body has exactly these keys and needs `runtime:world-observe` in that scope. The answer is 200
`{ "ticket", "expiresAt": <epoch ms>, "expiresInMs", "authenticationExpiresInMs" }`,
`cache-control: no-store`. A ticket lasts 30 s, never past the token's expiry, opens only its scope
and is not stored: exchange for each connection. `expiresInMs` is its life at issue; measure what
is left from sending the exchange on a monotonic clock, never against `expiresAt` on a device
clock. `authenticationExpiresInMs` is the token's remaining life; then the server ends the stream
with `disconnect/authentication_expired`. Refusals are in [Refusals and errors](#refusals-and-errors).

The TypeScript SDK takes a credential provider (`() => Promise<string>`) and calls it for every
exchange: each connect and reconnect, and again for a ticket with 5 s or less left. It reconnects
with a fresh token and ticket 5 s before `authenticationExpiresInMs` ends, and at once on
`disconnect/authentication_expired`, resuming from its last revision.

Then open the WebSocket (`wss` for an `https` origin):

```
GET /v1/projection?tenantId=<id>&worldId=<id>&timelineId=<id>&spaceId=<id>
Sec-WebSocket-Protocol: clockgrove.scene.v1, clockgrove.ticket.<ticket>
```

- `tenantId`, `worldId`, `timelineId`, `spaceId`: the scope, required. `spaceId` is the camera's.
- `selection`: optional object ID for detail beyond the space.
- `conversation=true`: optional, conversation-category detail.
- `operator=true`: optional, the operator lane.

Another parameter or value, or a repeat, is refused. To change interest, open a new socket.

`Sec-WebSocket-Protocol` lists exactly `clockgrove.scene.v1` and one `clockgrove.ticket.<ticket>`.
The ticket never goes in the URL; a token, `Authorization` header or cookie does not open the
route. If the server selects anything but `clockgrove.scene.v1`, close and treat the world as
unavailable. The upgrade needs `runtime:world-observe` in the exact scope and `public_scene`. The
server sends nothing until the client sends `resume`.

### A socket that fails before it opens

- **Cannot be created** (the constructor throws or connect errors, say for a bad URL): final.
  Report `unavailable`; do not reconnect.
- **Errors or closes before opening** (say, TCP refused): a loss. Reconnect with backoff.
- **Not open 30000 ms after the connect started** (`SCENE_OPEN_TIMEOUT_MS`, ticket exchange
  included): close it. It is a loss and counts toward reconnect attempts. Opening ends the timeout.

## Envelope

Projection, transient and operator messages are envelopes:

- `protocolVersion` (integer): `1`.
- `messageId` (string): identity. Equal frames sent to several sockets share it.
- `lane`: `projection`, `transient` or `operator`. `type`: `snapshot` or `patch`; `cue`;
  `connections`.
- `tenantId`, `worldId`, `timelineId`, `spaceId` (IDs): must equal the socket's scope.
- `projectionRevision` (revision, optional): on projection messages, the snapshot's `revision` or
  the patch's `toRevision`.
- `sentAt` (timestamp): when sent.
- `traceparent` (optional): W3C `traceparent`, lowercase hex, version not `ff`, non-zero IDs.
- `payload` (object): below.

The snapshot's scope and `revision`, or the patch's `toRevision`, must match the envelope. Identify server
controls by `type`. They lack `lane`.

## Snapshot

`lane: "projection"`, `type: "snapshot"`. The payload is the whole projection:

- `tenantId`, `worldId`, `timelineId`, `spaceId`: the scope. `privacyClass`: `public_scene`.
- `compatibility`: `{projectionVersion, clientVersion}`.
- `revision` (revision) and `simulationTime`: the world clock at this revision.
- `weather` (also in `set_weather`): `rainIntensity` in basis points. With a
  [pack environment](../../packages/kernel/docs/environment.md), `environment` adds `phase`,
  `lightBand`, `temperatureBand` and unsigned decimal millisecond strings `dayLengthMs` (positive) and `timeOfDayMs` (`simulationTime` modulo `dayLengthMs`).
- `hierarchy`, `frames`, `entities`, `interactions`: arrays, below.
- `feedCursor`: opaque material-feed position.
- `audienceHash`: opaque identity of the audience decision; grants nothing.
- `privateCognition` (optional): only for an audience allowed `private_cognition`.
- Optional: `pack`, `routes`, `movements`, `activities`, `surfaces`.

Frame and entity IDs are distinct. Poses reference supplied frame versions, with one coordinate per dimension. Only projected
entities may appear in interactions, movements, activities, private cognition actors, object
surface hosts and named mark actors. Interactions, movements and activities each name distinct entities.

### Hierarchy

Visible spaces `{spaceId, label, parentSpaceId?}` have display labels, use distinct IDs and
include the projected `spaceId`. Every parent chain reaches a root without cycles.
[Nested spaces](realtime-projection.md#viewed-spaces-and-follow-decisions) are regions within their parents.

### Frames and poses

A frame:

- `frameId`; `version`, positive; `dimensions`, `2` or `3`.
- `unit`: `{name, fractionalDigits}`. `name` is `metre`, `meter`, `centimetre`, `centimeter`,
  `millimetre` or `millimeter`; `fractionalDigits` 0 to 18.
- `axes`: `{axes: [{name, positiveDirection}]}`, one per dimension, distinct names;
  `positiveDirection` is a label such as `east`.
- `origin`: one signed decimal per dimension.
- `gravity`: `{kind: "constant-vector", vector}`, one signed decimal per dimension; zero means none.
- `parentFrameId` and `parentTransform`, optional, together. The parent is never the frame itself.
  `parentTransform` is `{version, translation, basis}`: positive version, one signed decimal per
  dimension, and a square basis of `dimensions` rows.

Coordinates are fixed-point: `c` with `fractionalDigits` `d` is `c × 10^-d` units, so `"200"` in a
`meter` frame with 3 digits is 0.2 m. A pose is `{frameId, frameVersion, coordinates}`, one signed
decimal per dimension.

### Entities

Entities carry `{objectId, archetypeId, pose, presentation}`. Archetypes name kinds. `{kind: "placeholder", label}` supplies fallback text.

Snapshots, `upsert_entity` and selections include `physics` exactly when `clockgrove.physics` exists.
It carries booleans `movable` and `breakable`, positive safe integer `mass` (grams), trimmed `material`
(1–512 UTF-16 code units) and `shape` (`box`, `sphere` or `capsule`). Clients can simulate motion locally.
Projected poses remain authoritative.

Clients render entities, movement and activity with pack assets. Snapshots and patches omit presentation bindings.

### Interactions

An interaction is `{entityId, mode, actions}`. Show the mode's disclosure:

- `inspectable`: "Inspection from world evidence"
- `reactive`: "Deterministic/reactive object"
- `cognitive`: "Actor's subjective perspective"
- `interpreted`: "Interpretation; object is not sentient"
- `canonical`: "Authorized explanation from world evidence"

An action is `{kind, availability: "enabled"}` or `{kind, availability: "disabled", reason}`.
`kind` is `talk`, `observe`, `inspect`, `remember`, `history`, `influence` or `why`, each at most
once. Unsupported capabilities are absent. `reason` is
`command_grant_required` ("Your world membership does not allow influencing the world.") or
`conversation_not_permitted` ("Your privacy ceiling does not allow conversation."). Talk is also
`conversation_not_permitted` when a world safety rule refuses the viewer's free text.
Cognitive and interpreted entities offer Talk until death. Actors and canonical entities offer Why.

### Private cognition

`{ref, kind, actorId, targetObjectId, value}` identifies a distinct `belief` or `memory`, its projected holder, target object and integer value.

`POST /v1/runtime/why` accepts `counterfactualPreviewTimelineId`. An authorized author gets
`privacyClass: "private_cognition"` and `counterfactual` with evaluator, selection, hashed `actual` and
`hypothetical` outcomes. Outcomes name entity-selection actions, `abstained`, `invalidated`, or
only when the receipt records its binding and both outcomes. Other reads return public Why. Neither creates an evaluation receipt.

`POST /v1/runtime/why/counterfactual` and MCP `decision_counterfactual` accept `commandId` and
`draftIndex` for `clockgrove.routine-utility`. Traces order decimal-string features by name. Why identifies the draft. Public traces omit personality match features.

### Pack

Installed `pack` is `{id, version}`. Clients choose art, effects, lighting and materials by `id`. Offline composition snapshots omit it.

### Routes

Each projected graph edge `{frameId, frameVersion, from, to}` gives both anchors' coordinates
as decimal strings. Routes follow graph then edge order. Clients may mark midpoints.

### Movements

Movements carry `objectId`, `status` and `startedAt`. Only `completed` and `interrupted`
require `endedAt`. Omit it for `active`.

Every movement in a snapshot or `set_movements` requires `waypoints` (1–66 points from start to finish),
`destination` (the final point) and `unitsPerSecond` (positive decimal string in fixed-point
units). Points use one signed decimal per axis in the mover's frame.

Start or replace the path at simulation time `startedAt`. Interpolate each leg linearly for
`ceil(floor(Euclidean distance) × 1000 / unitsPerSecond)` simulated milliseconds. Stop at
`endedAt` even mid-leg.

### Activities

Activities are `{objectId, action, atTarget?}`. Selected kinds: `stay`, `seek-food`, `seek-water`,
`seek-shelter`, `rest`, `groom`, `play`, `investigate`, `leave-den`, `return-den`. Inspector selected
actions use the same vocabulary. `atTarget: true` means standing on the target pose; targets remain unnamed.

Worlds omit empty `routes`, `movements` and `activities`. Clients treat empty arrays as absent.
Empty `set_routes`, `set_movements` or `set_activities` lists remove those fields.

### Surfaces

`surfaces` is `{hold?, zones}`, simulated facts only. `hold` is `{rainIntensity, until}`: rain
(basis points) the world holds against its schedule until simulation time `until`. A zone,
distinct by `zoneId` (trimmed, non-empty):

- `host`: `{kind: "object", objectId}`, or `{kind: "region", regionId, frameId, frameVersion, min,
  max}`, `min` and `max` being the rectangle's corners, two signed decimals each.
- `channels`: `{channel, value, max, bands}`: settled `value` 0 to `max` (`max` 1 to 1000000) and
  current band names.
- `markCapacity`: 0 to 256, the most marks kept.
- `marks`: oldest first, `{actorId, at, intensity, point}`. `actorId` is a projected entity or
  `null`; `at` is simulation time; `intensity` 1 to 10000; `point` `{u, v}`, each 0 to 10000.

Labels, band treatments, decal budgets and text descriptions are the client's to derive
([surface state in the scene](world-presentation.md#surface-state-in-the-scene)).

## Patch

`lane: "projection"`, `type: "patch"`. The payload:

- `fromRevision`: the revision it applies to.
- `toRevision`: greater; the gap may span several revisions.
- `operations`: applied in order.
- `sourceEventIds`: the causing journal events; may be empty.
- `audienceHash`: the audience it was built for.

An operation has `op` and exactly its listed field:

| `op` | Field | Effect |
| --- | --- | --- |
| `upsert_entity`, `upsert_frame`, `upsert_space` | `entity`, `frame`, `space` | Add or replace by ID. |
| `remove_entity`, `remove_frame`, `remove_space` | `objectId`, `frameId`, `spaceId` | Remove. |
| `upsert_interaction`, `remove_interaction` | `interaction`; `objectId` | Add or replace for `interaction.entityId`; remove. |
| `set_clock`, `set_weather`, `set_feed_cursor` | `simulationTime`, `weather`, `feedCursor` | Replace. |
| `set_compatibility` | `compatibility` | Replace, and declare the patch's versions. |
| `set_private_cognition` | `entries` | Replace the list. |
| `set_pack` | `pack` | Replace. |
| `set_routes`, `set_movements`, `set_activities` | `routes`, `movements`, `activities` | Replace the list. |
| `set_surfaces` | `surfaces`, or `null` | Replace; `null` removes. |

Another `op` is a decode error. Every `set_compatibility` is checked before the patch's shape.

Patch a copy. Set `revision` to `toRevision`. For removed entities, drop private cognition,
movements, activities and hosted zones. Null their mark actor references and omit emptied
movement and activity lists. Validate the complete snapshot before display. Discard invalid
copies and treat the stream as broken.

## Transient cue

`lane: "transient"`, `type: "cue"`: short-lived presentation. Losing every cue changes nothing.

- `kind`: `footstep`, `splash`, `particle`, `sound`, `emote`, `hover_hint` or
  `animation_transition`.
- `objectId` identifies the visible entity. Runtime cues use the public event type as `reference`.
- Optional `pose` records the event location in entity pose format (`frameId`, `frameVersion`,
  decimal-string `coordinates`).
- Optional `sourceEventId` identifies the originating public event.
- `expiresAt` must follow `sentAt`. Never compare it with local time.
- Runtime cues supply both optional fields, use `<sourceEventId>:<kind>` as `dedupeKey`
  and expire two seconds after commit.

From arrival, display for at most `expiresAt` minus `sentAt` on the client clock, regardless of skew.
For that full lifetime, ignore matching keys without extending it. Keep keys across reconnects.
Clear them on scene discard (final status or client disconnect).

The pack's [asset manifest](../../packages/world-pack-sdk/docs/source-and-compatibility.md) maps
`kind` through `cueBindings` to an effect asset, a sound asset or both. Clients handle rendering
and positioned playback.

## Operator lane

`lane: "operator"`, `type: "connections"`, only to a socket that asked `operator=true` and holds
`runtime:world-inspect`. The payload is `{connections}`: each `{principalId, acknowledgedRevision
(revision or null), connectionVersion (non-negative integer)}`. No projection. An observer-only
client may treat it as malformed.

## Server controls

### Perceptions and space descriptions

These controls use `protocolVersion: 1` and have no projection revision. The server determines
the persona and anchor from the authenticated connection. A visitor observes its current room
and a caretaker observes its authorized view.

- `perception` carries an opaque `cursor`, `resolverVersion`, inclusion `reasonCode`, `modality`,
  `detailLevel`, the observer's `spaceId`, unsigned decimal string `simulationTime` and a nonblank
  English `description`. The SDK decodes simulation time as a bigint. Only `full` detail can
  include `actorId` and `targetId`. A `reduced` description uses only the modality. The visitor
  policy caps captions at 4096 UTF-16 units.
- `perception_gap` precedes replay when records were lost beyond the reconnect bound.
  Replay delivers at most the latest 128 missed records in order, bounding the reconnect burst.
- `space_description` answers `describe_space` with `spaceId`, `name`, `description`,
  `exits` (each with `name` and destination `to`) and visible `entities` (each with `id`,
  `name`, `description` and a list of public `visibleState` strings).

The sixth argument to `SceneProjectionClient` receives these decoded controls synchronously.
The client acknowledges a perception after normal return. Its `describeSpace()` method returns
whether it sent the request. Native delivery follows in the next part of the perception feed.
Loopback has no persona and does not serve this read.

### Recovery and disconnect

A recovery or disconnect control is flat: `protocolVersion` (`1`), `type` (`recovery` or `disconnect`), `reason`.

`recovery` reasons:

- `snapshot_required`: a snapshot follows (first delivery, or a new audience). Keep the socket and
  scene; wait.
- `revision_unavailable`: the server cannot continue from its cursor. Reconnect with backoff,
  resuming from the last applied revision.
- `backpressure`: no `ack` for 30 s, or the server's mailbox refused a read; the socket closes with
  1013. Reconnect with backoff.
- `runtime_restarted`: the server forgot what it sent. Reconnect with backoff.

A `disconnect` precedes a close, code 1008 unless stated:

- `malformed_control`: a client control did not decode. Stop; client bug.
- `unsupported_protocol`: a client control has another protocol version. Stop; update.
- `unauthorized`: the observe grant or `public_scene` was lost. Stop; authorization lost.
- `stale_authority_epoch`: the space moved owner. Reconnect with backoff.
- `authentication_expired`: the token expired. Reconnect at once with a fresh token and ticket.
- `internal_error` (1011): server failure. Stop; offer a manual retry.

## Client controls

All carry `protocolVersion: 1`.

- `describe_space` takes no parameters. It reads the current anchor.
- `perception_ack` carries the accepted perception's `cursor`. It never advances the projection.
  On the first `resume` of a new socket the client may send `lastPerceptionCursor` to continue
  after that record. The server must check the cursor against the authorized persona and view.
  The SDK forgets the cursor on audience change or explicit disconnect.

- `resume` `{type, lastAppliedRevision}`: start or restart delivery. `lastAppliedRevision` is the
  last applied revision, or `null` for a snapshot. A hint: the server may answer with patches from
  its stored cursor or a snapshot.
- `ack` `{type, revision, connectionVersion}`: `revision` was committed and was the
  `projectionRevision` of a frame delivered in that connection version.

The **connection version** is 0 on a new socket; increment it before each `resume` (the first opens
version 1) and forget the previous version's deliveries. The **ledger** is the last four delivered
`projectionRevision` values of the current version. After every projection message, whether
applied, buffered, stale or duplicate, add its revision to the ledger. If the committed revision is
in the ledger and unacknowledged, `ack` it and forget entries up to it.

- Acknowledge only the committed revision. A stale re-delivery of the patch ending there is what
  acknowledges it: after a backfill delivers 0→25 while buffered 25→39 is applied, then 25→39
  again, send `ack` 39, never 25 (conformance scenario `gap-wait-then-backfill-resume`).
- An ack belongs to its audience: a new-audience snapshot at an already acknowledged revision is
  acknowledged again (`new-audience-snapshot-replaces-the-scene`).
- Sending a frame never acknowledges it. The server keeps at most four unacknowledged frames per
  socket; full for 30 s without an `ack`, it sends `recovery/backpressure` and closes.

## Ordering and convergence

The client holds one committed projection, a patch buffer and at most one outstanding request
(backfill or snapshot). `SCENE_RECOVERY` (`packages/client/src/scene-stream.ts`) sets the limits,
each matched to the runtime: 4 buffered patches, a 64-revision gap, a 1000 ms gap wait and a
30000 ms request lifetime.

For each projection message:

1. Decode strictly. Another scope is a broken stream.
2. A new `audienceHash` discards the projection and buffer; keep the new hash. A snapshot then
   applies as if nothing were committed, whatever its revision, with no request, and is
   acknowledged anew. A patch requests a snapshot.
3. Apply a snapshot when nothing is committed, when newer, or when equal while a snapshot request
   is outstanding. Else ignore it as stale.
4. A patch before any snapshot requests one. Ignore a patch with `toRevision` not above the
   committed revision (stale) or a buffered `messageId` (duplicate). One that straddles the
   committed revision requests a snapshot. Otherwise buffer it.
5. Sort the buffer by `fromRevision`, `toRevision`, `messageId`. Apply patches whose
   `fromRevision` is the committed revision until none matches.
6. Request a snapshot when over 4 patches are buffered (keep the first 4) or one starts more than
   64 revisions ahead.
7. If unconnected patches wait 1000 ms, request a backfill from the committed revision to the
   first buffered `fromRevision`.

A **backfill** sends `resume` with the committed revision; a **snapshot** request sends `null`. A
covering request is not resent; a snapshot request replaces a backfill. A request retires when the
committed revision reaches every revision seen and discarded. Without progress for 30000 ms it
escalates: backfill to snapshot, snapshot to reconnect. The first `resume` on a socket also waits
at most 30000 ms.

Cues and operator messages never change the projection. There is no heartbeat or head revision: a
dropped last patch shows up with a later patch or on reconnect.

## Reconnect and recovery

A reconnect retires the socket, opens one for the same scope and sends `resume` with the committed
revision (`null` with no projection or a snapshot outstanding). Keep the scene on screen meanwhile.
`SCENE_RECONNECT` (`packages/client/src/scene-stream.ts`) sets the schedule:

- `firstDelayMs` 1000, the runtime's retry hint; `attempts` 5. Delays double: 1, 2, 4, 8, 16 s.
- Each delay is `min(1000 × 2^n, 16000) × (1 − r/2)`: `n` counts reconnects since the last applied
  projection, `r` is uniform in [0, 1).
- The sixth loss in a row is final: show the world unavailable with a manual retry.

Reconnect after a socket close or error, before or after opening; a socket not open within
`SCENE_OPEN_TIMEOUT_MS`; `recovery/revision_unavailable`, `backpressure` or `runtime_restarted`;
`disconnect/stale_authority_epoch`; or an escalated snapshot request.

On a compatibility code:

- **Older server:** `unsupported_protocol_version` or `unsupported_projection_version` naming a
  version below the client's one version. Discard the projection and reconnect
  without an attempt limit, delays capped at `SCENE_OLDER_SERVER_MAX_DELAY_MS` (16000), until a
  compatible snapshot arrives.
- **Newer server or another code:** discard and stop; offer a refresh.

Never show a decoded but mismatched scene as live. Any other decode error is a broken stream:
discard and stop, with a manual retry.

## Client status

A client reports one status for its scene feed, which the
[conformance suite](../../packages/client/conformance/README.md) compares exactly. "Delivered"
means a frame committed since the socket's latest `resume` or `recovery/snapshot_required`.

- `connecting`: a socket is opening, or the current one has not reached `ready` (nothing delivered
  or committed, a patch buffered, or a request outstanding). `recovery/snapshot_required` keeps it.
- `ready`: a projection is committed and delivered on this socket; nothing is buffered or
  outstanding.
- `recovering`: the socket was `ready` once and now a patch is buffered (reported with the
  committed revision), a request is outstanding, or `recovery/snapshot_required` arrived. Also when
  a reconnect is scheduled, keeping the scene; the new socket is `connecting` until `ready`.
- `unavailable`, final: reconnects ran out, a socket
  [could not be created](#a-socket-that-fails-before-it-opens), another subprotocol was selected, a
  non-reconnecting `disconnect` arrived, or the stream broke.
- `authorization_lost`, final: `disconnect/unauthorized`, or the [ticket exchange](#connecting) was
  refused (401 after the fresh-token retry, 401 `membership-banned`, or 403). Nothing reconnects.
- A compatibility code, final: a newer server or a code without the older-server direction
  ([Versions](#versions-and-compatibility)).

Final statuses discard the scene. A new-audience snapshot is reported as the old scene discarded
(`recovering`, or `connecting` before the first `ready`), then as its own projection, so nothing
derived from the old audience, such as a selection, survives. Report a status on each change and
each newly committed projection; report every `recovering`, repeats included.

## HTTP commands

Each uncached `POST` to the world's origin sends `authorization: Bearer <token>` and
`content-type: application/json`. The SDK fetches fresh credentials for each attempt.
Errors return `{"error": "<code>", ...}`. Transport failures, 5xx or undecodable answers indicate no decision.

### Client result codes

Commands return a decoded result, the server's string `error`, or a client code:

- `not_signed_in`: no credential; nothing is sent.
- `runtime_unavailable`: no answer (transport failure, reset, timeout).
- `invalid_answer`: a `200` that is not the result, or an error status without a string `error`.

An Influence or gift `403` or `409` that decodes as a rejected receipt is a receipt, not a refusal.

### Change the viewed space

`POST /v1/runtime/viewed-space`, not version-wrapped: `type` (`change_viewed_space`), `requestId`
(fresh, echoed), `scope` (the current `{tenantId, worldId, timelineId, spaceId}`), `targetSpaceId`,
and optional `selectedEntityId` to keep selected and follow. Answers:

- `204`, no body: changed, no selection. If `targetSpaceId` is in the scene's `hierarchy`, keep the
  socket; else open one with `spaceId` = `targetSpaceId` and close the old one.
- `200` `{requestId, disposition, ...}`:
  - `followed` or `stayed_within_space` adds `scope` (to observe next), `selectedEntityId`,
    `authorized: true`, `projectable: true`. A nested region keeps the socket; another authority
    space needs a new one.
  - `permission_denied`, `target_hidden` or `unavailable`: `selectedEntityId: null`, no scope.
    Clear the selection.
- `400 invalid_inspection_request`, `401 authentication_refused`, `403 authorization_refused`,
  `503 inspector_unavailable`.

The decision order is in [viewed spaces](realtime-projection.md#viewed-spaces-and-follow-decisions).

### Influence and gifts

`POST /v1/runtime/influence` offers one unit. `POST /v1/runtime/gift` requires the replenishment principal and local uncontained holders.

- `version` `1`, four scope IDs, recipient `objectId`, observed `expectedRevision` (stale proposals fail).
- `intentId` and `resourceKind` each take 1–1024 UTF-8 bytes without outer whitespace.
- Gifts require donor `fromObjectId` and kind `food` or `water`.

Receipts carry `{intentId, commandId, objectId, attribution, audience, status}`. Server attribution
is `{principalId, personaId}` (nullable persona). Audience `{kind, objectId}` names the operation
(`influence` or `gift`) and recipient. Gifts include `fromObjectId`.

- `committed` (200) adds `revision` and `consequences` (`{eventId, type}` list).
- `rejected` (403 denied, 409 refused) adds `reason`. Show it without retrying.

Identical retries replay stored receipts.

### Say

`POST /v1/runtime/say` makes an actor speak a scripted public line; it is not private Talk. Body:
`version` `1`, the four scope IDs, `messageId` (1 to 1024 UTF-8 bytes, no outer whitespace, fresh),
`actorId` (must declare a conversation mode), `text` (not blank, at most 1024 UTF-8 bytes), and
optional `channel`, `threadId`, `ingress` (for channel adapters).

`200` answers `{type: "public_say", speech, attribution, audience?}`:

- `speech`: `{type: "public_speech", messageId, scope, speakerId, text, sentAt}`. `text` is the
  actor's scripted line, never the caller's words.
- `attribution`: the caller's `{principalId, personaId}`.
- `audience`: `{resolverVersion, observers}`, only observers that hear it. `resolverVersion` is
  opaque (such as `clockgrove-audience-resolver@3`). Each observer is `{observerId, reason,
  detailLevel}`: an actor or viewer; `direct-target`, `event-actor`, `containing-space`,
  `space-contents`, `nearby-peer`, `ancestor-space` or `explicit-subscriber`; `full` or `reduced`
  (by privacy policy). The list may be empty.

Nothing is stored and no other observer receives the speech. Other values are `invalid_answer`.

### Conversations and Talk (summary)

Specified in [private conversations](conversations.md). Bodies are
`{version: 1, tenantId, worldId, timelineId, spaceId, ...fields}`; a `200` decodes to the result,
anything else is an error code. Routes under `/v1/runtime/`:

- `talk` (`sessionId`, `messageId`, `text`): a talk receipt, or with
  `accept: application/x-ndjson` a stream of `delta`, `tool`, `receipt` and `refused` lines. A
  self-harm message carries a [crisis referral](conversations.md#crisis-referral); sessions and
  actor replies carry the [AI disclosure](conversations.md#ai-disclosure).
- `turns/status`, `turns/cancel` (`sessionId`, `messageId`): the turn's durable status.
- `conversations/list` (`actorId`): the caller's sessions with the actor.
- `conversations/create` (`actorId`, `title?`): a new session.
- `conversations/read` (`sessionId`, `afterSequence?`): a transcript page.
- `conversations/offers` (`sessionId`): the actor's offers, recorded as shown.
- `conversations/offers/choose` (`sessionId`, `offerId`): the recorded choice.
- `conversations/title` (`sessionId`, `title`), `conversations/archive` (`sessionId`,
  `archived`): the session.
- `conversations/delete` (`sessionId`): `{deleted: true}`.

### Reads (summary)

Bodies: `{version: 1, tenantId, worldId, timelineId, spaceId, ...}`. Validate the requested scope, entity and entry.
[living-yard observation](living-yard-observation.md) defines routes under `/v1/runtime/`:
`world-directory` (`{version: 1}`; per space), `world-readiness`, `world-status`,
`away-summary`, `away-summary/read`, `entity`, `why`, `flashback`, `flashback/marks`, `view-trace`.
Why/flashback accept journal identifiers without a shorter byte limit.

Recorded `why` decisions distinguish `selectionTier: "policy"` from `reflex` and `utility`. [Validated policy proposals](learning.md) cite private evaluation evidence without a model attempt.

`why` exclusions include `believed-unavailable`
([utility decisions](../../packages/kernel/docs/utility-decisions.md)).

## Refusals and errors

**Ticket exchange:**

- `400 invalid_scene_scope`: body not exactly the four scope keys. Client bug; do not retry.
- `401 authentication_refused`, reason `issuer-unavailable`: the issuer's keys could not be
  fetched. Retry with backoff, like a 503.
- `401 authentication_refused`, reason `membership-banned`: `authorization_lost` at once.
- `401 authentication_refused`, another reason (`token-expired`, `wrong-audience`,
  `unsigned-token`, `unknown-issuer`, `invalid-signature`…): exchange once more with a fresh token;
  a second 401 is `authorization_lost`.
- `403 authorization_refused`: no observe grant in that scope. `authorization_lost`.
- `429`, `5xx`, transport failure: retry (the SDK: after 1 s and 2 s), then reconnect like a closed
  socket.

**Upgrade:**

- `400 invalid_scene_scope`: bad or repeated query parameter. Fix the URL.
- `401 authentication_refused`, `invalid-ticket` (missing, invalid, another scope's) or
  `ticket-expired`: exchange a new ticket.
- `403 authorization_refused`: no observe grant or `public_scene`. Authorization lost.
- `403 conversation_interest_refused` or `operator_interest_refused`: `conversation=true` without
  the category, or `operator=true` without `runtime:world-inspect`. Reconnect without it.
- `404 space_not_found`: not an authority space (a nested region is not one). Stop; observe through
  its authority space.
- `409 stale_authority_epoch`: authority moved during admission. Reconnect with backoff.
- `426 websocket_upgrade_required` (not an upgrade), `unsupported_protocol` (not exactly the two
  subprotocols) or `incompatible_protocol` (the owner got no upgrade or another subprotocol):
  client bug or update. Stop.
- `500 scene_admission_failed`, `503 scene_connections_full` (256 sockets per space or 4 per
  principal), `503 owner_mailbox_full` and other mailbox codes: reconnect with backoff, after
  `retry-after` where given.
- `503 scene_unavailable`: this server serves no scene sockets. Stop as unavailable.

Socket refusals are the [server controls](#server-controls) and
[compatibility codes](#versions-and-compatibility). A disabled card action is not sent.

**Commands:**

- `400 invalid_world_command` (an Influence body) or `invalid_inspection_request` (Say, navigation,
  read): client bug.
- `401 authentication_refused`: invalid or expired token (`reason`). Get a fresh token from the
  game's sign-in. With reason `issuer-unavailable`: retry the same body later; the credential holds.
- `403 authorization_refused` (no grant; Say also needs a world persona) or
  `channel_identity_unverified` (a Say through an unverified channel identity): show it.
- `403 safety_claim_missing`: a world safety rule refuses this Say or Talk. Carries `rule` and
  `claim`, the fact the token lacks; `WorldClient` returns `{ refused, safety: { rule, claim } }`.
  Tell the player which verification the game needs; do not resend.
- `403` or `409` rejected receipt: show the receipt.
- `409 world_not_ready`: provisioning or failed. Wait; read readiness.
- `409 world_mode_refused`: the space is `read_only` or `paused` (`mode`, `reason`). Re-read
  world status.
- `409 talk_unavailable` (Say target has no conversation mode), `selection_unavailable`, `404
  space_not_found` (no route): show it.
- `409 command_id_reused`: the `intentId` carried another proposal. Use a new one.
- `409 world_command_conflict`, `world_continuation_pending`: retry later with a fresh read.
- `500 world_command_failed`, `durable_state_corrupt`, `inspection_failed`: outcome may be
  unknown. Retry the same body later.
- `503 world_catching_up` (`retry-after: 1`), `owner_mailbox_full`, `owner_mailbox_expired`,
  `owner_mailbox_timeout` (`retryAfterSeconds`), `owner_unavailable`, `database_unavailable`,
  `inspector_unavailable`: retry the same body after the hint.
- `503 safety_rules_invalid`: `SAFETY_RULES` names no applicable rule; Say and Talk fail closed.
  Show it; the deployment fixes it.
- Talk codes, such as `409 conversation_busy`: see [private conversations](conversations.md).

## Arrival milestones

A client reports arrival as a typed boot state `{requestId, progress, state, ...}`, the same
steps for every client. `progress` is `{completed, total, resumeToken}`, `total` 6,
`completed` as listed:

- 0 `route_resolving` (`route`); 1 `identity_resolved`, 2 `membership_authorized`,
  3 `joining_space` (`scope`).
- 4 `snapshot_ready`, 5 `critical_assets_ready` (`scope`, `projectionRevision`).
- 6 `scene_ready` (`scope`, `projectionRevision`, `terminal: true`).
- 6 `text_ready` (the same, plus `reason`, and `refusal` with `presentation_refused`).

`text_ready` means the scene is usable as text: `assets_unavailable`, `renderer_unavailable` or
`presentation_refused`. `refusal` names the refused field and why
(`surfaces.decals.medium: SURFACE_DECAL_BUDGET_EXCEEDED: holds 2 of 3 marks`). After arrival, only
the renderer moves a client between `scene_ready` and `text_ready`.

## Example

Recorded `connected` excerpt. Client sends:

```json
{"protocolVersion":1,"type":"resume","lastAppliedRevision":null}
```

Server notice and revision 0 snapshot (abridged):

```json
{"protocolVersion":1,"type":"recovery","reason":"snapshot_required"}
{"tenantId":"tenantid_ef523c7b1b6c76e7","worldId":"worldid_cfbf5baf6ec5dba3","timelineId":"timelineid_fc67e3c3c701016c","spaceId":"beacon.hall","protocolVersion":1,"messageId":"881ae9d8-d9b3-47f7-ae0a-ac4dec61314f","sentAt":"2026-12-02T09:20:45.918Z","projectionRevision":"0","lane":"projection","type":"snapshot","payload":{"...":"..."}}
```

Full frames, including patches and frames beyond 2^53, are in the fixture and in
[realtime projection](realtime-projection.md#executable-wire-examples).

## Pinned contracts

Validate against the [generated scene schema](scene-connection.schema.json) and apply the
[semantic rules and conformance examples](scene-semantic-validation.md). `$defs` entries work independently.

Regenerate with `node scripts/scene-connection-schema.mjs --generate` and refresh the
[contract inventory](../../scripts/contracts.generated.json) with
`node scripts/contract-drift.mjs . --generate`. `pnpm check` verifies both.
SDK decoders accept bigint feed times and Influence revisions; wire validators require decimal strings.


EntitySelection and RecordedWhy require [grounding](answer-grounding.md).

SDK [away summaries](living-yard-observation.md#away-summaries) expose `readAwaySummary(credential,scope,signal,afterEventId?)` and `markSummaryRead`.

[`readAuthoringWorkflow` decoders](authoring-workflow.md#client-workflow-read); [`startAuthoringWorkflow`](authoring-workflow.md#public-hand-authored-preview) creates applied previews, requiring existing scoped `runtime:world-author`, like `tasks <applicationRunId>`.

[Ecology](ecology-observation.md); [Settings](settings.md).
