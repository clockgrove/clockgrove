# Scene protocol specification

- Server design: [realtime projection](realtime-projection.md).
- TypeScript client: [`@clockgrove/client`](../../packages/client/README.md), includes `packages/contracts/src/client.ts`. HTTP refusals use `ApiRefusal` with status and reason. They carry no turn sequence.
- Recorded frames: [`scene-messages.json`](../../packages/client/test/fixtures/scene-messages.json).
- [Resident histories](resident-history.md). Pinned sources prevail.

## Overview

A **scene** projects one timeline’s space via snapshot and ordered patches. Only the world grants visibility. Say, Influence and viewed-space commands use HTTP. Send UTF-8 JSON text frames. Diagnostic correlation IDs reject outer whitespace.

Use `WorldClient.copyPoint` with the live scope and your own `commandId` to get its
first public journal position. This also works for private starters without inspection rights.
To view a [historical fork](timelines.md#opening-an-earlier-point), pass the scope
returned by `WorldClient.forkAt` to a new connection. The live socket keeps its original scope.
Use the live scope and the returned `timelineId` as `branchTimelineId` in
`WorldClient.closeCopy` to archive the copy and release its slot.

## Value conventions

- **ID:** non-empty string, no outer whitespace. Opaque: compare, never parse.
- **Revision:** unbounded canonical unsigned decimal string (`"0"`, `"25"`). Examples exceed
  2^53. Use uint64 or bigint, never double.
- **Simulation [time](../world-and-play.md#time):** milliseconds since timeline start at world speed, revision format.
- **Signed decimal:** string, canonical decimal, optional `-`. Coordinates, origins, gravity,
  transforms.
- **Timestamp:** RFC 3339 UTC ending in `Z`, optionally 1–9 fractional digits
  (`2026-12-02T09:20:45.918Z`).
- **Integer:** JSON integer within ±(2^53 − 1). **Basis points:** integer 0–10000 (100%).
- **Colour:** `#rrggbb`, lowercase. **SHA-256:** 64 lowercase hex characters.

Fields default to required. Omit absent options unless explicitly nullable.
Like decoders, clients should reject unknown fields, missing required fields, wrong types and empty strings.

## Versions and compatibility

- **Protocol** `1`: `protocolVersion` of every envelope and control.
- **Projection** `2` only. Before applying frames, check snapshot `compatibility.projectionVersion`
  and patch `set_compatibility`.
- **Client** `1`: `compatibility.clientVersion`.

Adding optional fields or operations within versions breaks older decoders.
For stable errors, validate versions before shape. Absent versions are missing fields.

- `unsupported_protocol_version`: `protocolVersion` is not 1.
- `unsupported_projection_version`: `projectionVersion` is not 2.
- `unsupported_client_version`: `clientVersion` is not 1.

[Recovery](#reconnect-and-recovery)

## Connecting

SDK HTTP calls forward or generate W3C `traceparent`.
`(await call.withTrace()).traceId` and `ApiRefusal.traceId` expose the latest
`traceresponse` ID (`undefined` if unavailable or invalid), including decoding and validation refusals.
`sceneSocket` traces ticket exchange separately from messages.

Exchange tokens for per-connection tickets. Browsers cannot set WebSocket headers.

```
POST /v1/connection-tickets
Authorization: Bearer <token>

{ "tenantId": "<id>", "worldId": "<id>", "timelineId": "<id>", "spaceId": "<id>" }
```

Exact keys above. Requires scoped `runtime:world-observe`. Response 200,
`{ "ticket", "expiresAt": <epoch ms>, "expiresInMs", "authenticationExpiresInMs" }`,
`cache-control: no-store`. Unstored, scope-bound tickets expire after 30 s or at token expiry,
whichever comes first. Subtract monotonic elapsed
time since exchange initiation from `expiresInMs`, never compare `expiresAt` with device time.
At token expiry (`authenticationExpiresInMs`), the server sends
`disconnect/authentication_expired`. See [Refusals and errors](#refusals-and-errors).

The SDK calls its credential provider (`() => Promise<string>`) each exchange, including
reconnects and replacements for tickets with ≤5 s remaining. Resume from the latest revision
with fresh credentials and ticket 5 s before token expiry or immediately upon
`disconnect/authentication_expired`.

Open WebSocket (`wss` over `https`):

```
GET /v1/projection?tenantId=<id>&worldId=<id>&timelineId=<id>&spaceId=<id>
Sec-WebSocket-Protocol: clockgrove.scene.v1, clockgrove.ticket.<ticket>
```

- `tenantId`, `worldId`, `timelineId`, `spaceId`: required scope including camera space.
- `selection`: optional object ID for additional detail.
- `conversation=true`: optional, conversation-category detail.
- `operator=true`: optional operator lane.

Reject unknown or repeated parameters and invalid values. Changing interest requires reconnection.

`Sec-WebSocket-Protocol` requires exactly `clockgrove.scene.v1` and one `clockgrove.ticket.<ticket>`.
Never put tickets in URLs. Tokens, `Authorization` and cookies cannot authorize upgrades.
Unless the server selects `clockgrove.scene.v1`, close as unavailable. Require exact-scope
`runtime:world-observe` and `public_scene`. Server waits for `resume` before sending.

The server stores the joining caller’s `callerKind` and `authentication` in each socket
attachment. Restoring a socket requires both fields.

### A socket that fails before it opens

- **Creation failure** (constructor throws or connect errors, e.g. bad URL): final `unavailable`.
- **Pre-open error or close** (e.g. TCP refused): loss. Reconnect with backoff.
- **Opening timeout** (`SCENE_OPEN_TIMEOUT_MS`, 30000 ms from connect including ticket exchange):
  close and count a loss toward retries. Opening cancels timeout.

## Envelope

Projection, transient and operator messages are envelopes:

- `protocolVersion` (integer): `1`.
- `messageId` (string): shared across sockets receiving identical frames.
- `lane`: `projection`, `transient` or `operator`. `type`: `snapshot` or `patch`; `cue`;
  `connections`.
- `tenantId`, `worldId`, `timelineId`, `spaceId` (IDs): must equal the socket's scope.
- `projectionRevision` (revision, optional): on projections, snapshot `revision` or patch `toRevision`.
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

Visible spaces `{spaceId, label, parentSpaceId?}` require display labels, distinct IDs,
the projected space and acyclic parent chains reaching roots.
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

Poses carry `{frameId, frameVersion, coordinates}`, one signed decimal per dimension.
Fixed-point coordinates represent `c × 10^-fractionalDigits` units (`"200"` at three digits in meters means 0.2 m).

### Entities

Entities carry `{objectId, archetypeId, pose, presentation}`. Archetypes name kinds. `{kind: "placeholder", label}` supplies fallback text.

Snapshots, `upsert_entity` and selections include `physics` exactly when `clockgrove.physics` exists.
It carries booleans `movable` and `breakable`, positive safe integer `mass` (grams), trimmed `material`
(1–512 UTF-16 code units), `shape` (`box`, `sphere` or `capsule`), and numbers `friction` (0–2) and
`restitution` (0–1). Those two are resolved from the pack's declared surface, else a `material` that
names a class, else the default class ([physics surface](../../packages/domain/docs/component-catalog.md#physics-surface)).
With `runtime:world-move-object`, submit movable objects’ settled current-frame poses via
`WorldClient.moveObjectWithinSpace` ([`object.move_within_space`](runtime-world-commands.md), `POST /v1/runtime/commands`).
Supply `expectedRevision` (observed partition revision). `world_mode_refused` preserves mode and reason.
Projected poses remain authoritative.

Render entities, movement and activity with pack assets. Snapshots and patches omit presentation bindings.

### Interactions

For `{entityId, mode, actions}`, disclose:

- `inspectable`: "Inspection from world evidence"
- `reactive`: "Deterministic/reactive object"
- `cognitive`: "Actor's subjective perspective"
- `interpreted`: "Interpretation; object is not sentient"
- `canonical`: "Authorized explanation from world evidence"

An action is `{kind, availability: "enabled"}` or `{kind, availability: "disabled", reason}`.
`kind` is `talk`, `observe`, `inspect`, `remember`, `history`, `influence` or `why`, each at most
once. Unsupported capabilities are absent. `reason` is
`command_grant_required` ("Your world membership does not allow influencing the world.") or
`conversation_not_permitted` ("Your privacy ceiling does not allow conversation."). Safety-blocked free text also yields `conversation_not_permitted`.
Cognitive and interpreted entities offer Talk until death. Actors and canonical entities offer Why.

Why’s optional `perceivedCause` names the event a character's own rule answered, and its command, one of `links.parents`.

Why’s optional [`visitorUse`](visitor-anchors.md#visitor-use-and-physical-condition), `visitorReferee` and [`orderSteps`](../../packages/kernel/docs/orders.md) require matching
`public_scene` `eventId` in `grounding.citations`. Irreversible acts carry `confirmed:true`.
`visitorReferee` includes `eventId`, engine `reason`, boolean `changed` and
`disclosure` (`voiceMode:"interpreted"`, `text:"AI decision"`).
Refusals allow known `code` values. Only successful strikes carry `mark` (1–3)/`lost:{kind,quantity}` or confirmation.
Discovery returns `changed:true` and “You discovered something.”
Visitor text, identities and receipts remain private.

### Opening history

For a [private world](private-worlds.md#before-arrival), Why accepts the birth command or
a world-scoped opening event ID. With observation and inspection grants and both
`public_scene` and `operator_evidence` access, the answer carries
`privacyClass: "operator_evidence"` and an `opening` array. The receipt belongs to the birth.

Each record gives `eventId`, `type`, decimal-string `simulationTime` and kernel `call` index.
Optional `actor`, `target` and `root` identify participants and causal root. A `rule` gives
`id`, `commandId`, `trigger`, `key` and, for event or perception triggers, the source event
ID in `source`. Opening history never accompanies a counterfactual, public Why or flashback.

### Private cognition

`{ref, kind, actorId, targetObjectId, value}` identifies a distinct `belief` or `memory`, its projected holder, target object and integer value.

`POST /v1/runtime/why` accepts `counterfactualPreviewTimelineId`. An authorized author gets
`privacyClass: "private_cognition"` and `counterfactual` with evaluator, selection, hashed `actual` and
`hypothetical` outcomes. Outcomes name entity-selection actions, `abstained`, `invalidated`, or
only when the receipt records its binding and both outcomes. Unauthorized comparisons are omitted. Neither creates an evaluation receipt.
Either says `takenBack: true` of an act that an [undo](undo.md) put out of play.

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

Activities are `{objectId, action, words?, atTarget?}`. For [work](../../packages/domain/docs/work.md)
and idle habits, `action` is the pack's name and `words` is its public description. Omit these
activities while the actor walks or the target is outside the projection. Intrinsic actions
such as `stay` and `seek-food` have no pack description. Inspector actions share this vocabulary.
`atTarget: true` means standing at the target; targets remain unnamed.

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

Reject unknown `op` values. Check every `set_compatibility` before patch shape.

Patch a copy, setting `revision` to `toRevision`. Drop removed entities’ private cognition,
movements, activities and attached zones. Null their mark actor references. Omit emptied
movement and activity lists. Validate the complete snapshot before display. Discard invalid copies and treat the stream as broken.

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

The persona feed resolves `visitor.use` sounds from the recorded event, live or replayed, from
target to listener anchor regardless of projection visibility, omitting participant IDs. Public
`visitor.referee` events qualify only for changed marks.

Display at most `expiresAt` minus `sentAt` from client arrival, ignoring skew.
Ignore duplicates throughout without extending it. Retain keys across reconnects
until scene discard (final status or client disconnect).

Pack [manifest](../../packages/world-pack-sdk/docs/source-and-compatibility.md)
`cueBindings` map `kind` to effects, sounds or both. Clients render and position playback.

## Operator lane

`lane: "operator"`, `type: "connections"` requires both `operator=true` and `runtime:world-inspect`.
`{connections}` lists `{principalId, acknowledgedRevision, connectionVersion}` (revision or null,
non-negative version integer). No projection. Observer-only clients may consider this malformed.

## Server controls

### Perceptions and space descriptions

Authenticated connections determine persona and anchor. Visitors observe their room, caretakers
their authorized view. Controls lack projection revisions.

- `perception`: opaque `cursor`, `resolverVersion`, inclusion `reasonCode`, `modality`,
  `detailLevel`, observer’s `spaceId`, `simulationTime` (SDK bigint), nonblank English
  `description` (4096 UTF-16 units maximum). Only `full` permits `actorId`, `targetId`,
  `hearingCause` ({`act`, `commandId`} for the listener’s own sound change),
  `waterLevels` (one `{level, description}` per fully sensed moving body, zero for dry),
  [`speech`](perception-feed.md) or [`media`](perception-feed.md#found-media). `reduced` describes modality alone.
  Supplementary characters count as two UTF-16 units.
- `perception_gap` signals truncation before ordered replay from the latest 128 journal events.
- `space_description`: `spaceId`, `name`, `description`, `exits` and visible `entities` (`id`, `name`, `description`, `visibleState`).
  Room and entity names retain `proper` or `article`. Exits carry local `name`, [known](visitor-anchors.md) `to`
  and, for authored readings, `destination` with `destinationProper` or `destinationArticle`.
- [Live presence](perception-feed.md#live-presence) delivers `who_is_here_result` and `presence`.

`SceneProjectionClient` argument six synchronously receives perceptions, gaps and descriptions.
Returning acknowledges a perception. Any exception (including `SceneCompatibilityError`) resumes
replay after the previous acknowledgement on reconnect. `describeSpace()` reports request
transmission. Native delivery uses the [persona feed](perception-feed.md). Loopback lacks personas.
Over HTTP, use [`readVisitorState`](visitor-anchors.md) for the visitor's view.
[`readNotebook`](notebook.md#damage-and-the-history-of-a-thing) accepts `{thing: idOrName}` for
handling entries, ordered `changes` and the last known condition (`shows`, when known).
Pass `{damage: true}` alone for all damage the visitor may read. Only handling entries paginate.

### Turn pictures and sound

`WorldClient.readTurnMedia(credential, scope, request, signal)` posts the versioned scope
and request to `/v1/runtime/visitors/turn` with the visitor's bearer token.
Discover forms with `{turnMedia: "available"}`. Choose `pictures`, `sound`, `both`,
`painting`, `strip` or `radio`. The SDK defaults `presents` to `both`. Turns return
`answer` and ordered `content` (descriptions, transcripts, inline files or notices).
Use the description block’s `_meta.alt` for picture alt text and the notice block’s
`_meta.reason` for the [player-facing failure code](player-media.md).
The SDK decodes `answer` as a `TurnAnswer`. Use `decodeTurnAnswer` to read the same
visitor view from a recorded response.
Collect pending radio with `{turnMedia: "radio", clip}` for content alone.
`keepTurnMedia` saves the visitor's `pictures` and `sound` switches. Request
`{turnMedia: "preferred"}` to follow them. `searchMedia` posts words to
`/v1/runtime/visitors/media-search` for the brought media the visitor can see.
Living looks may carry the pack's `narrator`.

Shared visitors can also request content alone for a notebook `board` (optional
`before` and `gameId`), `memory` (`sessionId`, reply `sequence`, zero-based `source`)
or `review` (ended `gameId`, `actor`, simulation milliseconds `from` to exclusive
`until`). Only the participant's released records supply words and sounds.
Silent windows return empty content.

[`WorldClient.readWhyComic(access, thing, { draw: true })`](notebook.md#firsthand-comic)
returns firsthand steps and captions immediately. Await `strip` for the AI image
or a refusal with `reason` and `reasonCode`. Omit `draw` for words alone.

### Recovery and disconnect

`{protocolVersion:1, type, reason}`. For `recovery` reconnect with backoff except for
`snapshot_required`.

- `snapshot_required`: await first or new-audience snapshot. Keep socket and scene.
- `revision_unavailable`: cursor unavailable. Resume from last applied revision.
- `backpressure`: 30 s without `ack` or mailbox read refused. Close 1013.
- `runtime_restarted`: delivery history lost.

`disconnect` precedes close 1008 unless indicated.

- `malformed_control`: a client control did not decode. Stop.
- `unsupported_protocol`: incorrect protocol version on a client control. Stop and update.
- `unauthorized`: lost observe grant or `public_scene`. Stop.
- `stale_authority_epoch`: ownership changed. Reconnect with backoff.
- `authentication_expired`: immediately reconnect with fresh token and ticket.
- `internal_error` (1011): server failure. Stop and offer manual retry.

## Client controls

All carry `protocolVersion: 1`.

- `who_is_here`: request roster and subscribe through hibernation.
- `describe_space`: request the anchor’s `space_description`. No parameters.
- `perception_ack`: accepted `cursor`, independent of projection. Acknowledging a page cut at
  the limit continues the [feed](perception-feed.md). A socket's first `resume` may
  resume after `lastPerceptionCursor`. Validate against authorized persona and view.
  The SDK clears the cursor on audience change (for a patch, before its replacement snapshot arrives),
  lost authority, wire incompatibility or explicit disconnect.
- `resume` `{type, lastAppliedRevision}`: start or restart delivery from this revision (`null` requests
  snapshot). Server may substitute its stored cursor or a snapshot.

- `ack` `{type, revision, connectionVersion}`: `revision` was committed and was the
  `projectionRevision` of a frame delivered in that connection version.

Start **connection version** at 0 per socket. Before every `resume`, increment it and clear
the **ledger**. Append each delivered `projectionRevision`, including buffered, stale and
duplicate frames, retaining the last four. If the committed revision appears unacknowledged,
`ack` only that revision and remove entries through it.

- Backfill 0→25 applies buffered 25→39. When 25→39 arrives again, acknowledge 39, never 25
  (`gap-wait-then-backfill-resume`).
- Acknowledge new-audience snapshots again even at previously acknowledged revisions
  (`new-audience-snapshot-replaces-the-scene`).
- Sending never acknowledges. After 30 s with four outstanding frames (the per-socket maximum)
  and no `ack`, send `recovery/backpressure` and close.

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

### Preview a visitor action

`WorldClient.previewVisitor(access, action)` requests the stored revision from
`POST /v1/runtime/visitors/state` with `remember: false`, then [checks the action](runtime-world-commands.md#preview-a-visitor-act)
at `POST /v1/runtime/visitors/preview` without advancing time. For a skill test,
`accepted` means the player can attempt the act even if the attempt misses.

Both `confirm` and `refused` include `refusal.code` and `refusal.reason`.
The SDK returns `failed` with a `refused` code when it cannot obtain a decision.
A 403 without a string `error`, including an empty or HTML response, gives
`failed` with `refused: "invalid_answer"`. An unfamiliar error code on a 403
still gives `refused` with `unknownCode: true` and a null reason when none was sent.
A preview gives no confirmation ticket. Submission checks the action again.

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
- Gifts require donor `fromObjectId` and a built-in or pack-declared kind (up to 64 lowercase letters, digits and separating hyphens, starting with a letter). The authorized replenishment route must match both holders and the kind.

Entity inspection (`physical.resource`), ecology (`resources`) and public Why (`resourceCauses`) show the kind by name in `kind`. For declared goods, `quantity` is a count in words and `unit` is the pack’s singular or plural label. Food and water keep their numeric quantities.

Receipts carry `{intentId, commandId, objectId, attribution, audience, status}`. Server attribution
is `{principalId, personaId}` (nullable persona). Audience `{kind, objectId}` names the operation
(`influence` or `gift`) and recipient. Gifts include `fromObjectId`.

- `committed` (200) adds `revision` and `consequences` (`{eventId, type}` list).
- `rejected` (403 denied, 409 refused) adds `reason`. Show it without retrying.

Identical retries replay stored receipts.

### Say

`POST /v1/runtime/say` makes an actor speak a scripted public line; it is not private Talk. Body:
`version` `1`, the four scope IDs, `messageId` (fresh, trimmed, 1–1024 UTF-8 bytes per `MAX_ID_OCTETS`),
`actorId` (declares a conversation mode), `text` (not blank, at most 1024 UTF-8 bytes), and
optional `channel` (opaque), `threadId`, `ingress` (channel adapters).

`200` answers `{type: "public_say", speech, attribution, audience?, referral?}`:

- `speech`: `{type: "public_speech", messageId, scope, speakerId, text, sentAt}`. `text` is the
  actor's scripted line, never the caller's words.
- `attribution`: the caller's `{principalId, personaId}`.
- `audience`: `{resolverVersion, observers}`, only observers that hear it. `resolverVersion` is
  opaque (such as `clockgrove-audience-resolver@3`). Each observer is `{observerId, reason,
  detailLevel}`: an actor or viewer; `direct-target`, `event-actor`, `containing-space`,
  `space-contents`, `nearby-peer`, `ancestor-space` or `explicit-subscriber`; `full` or `reduced`
  (by privacy policy). The list may be empty.

Nothing is stored and no other observer receives the speech. Other values are `invalid_answer`.

Say, Talk and visitor speech await the [personal-details check](personal-details.md#the-doors);
tickets resend as `personalDetailsTicket`. A sender-only `abuse` refusal includes a reason
and a correction in the same challenge shape. Sending that correction requests moderator
review without delivery. It never offers a confirmation.

Say receipts, held Talk responses and visitor command results can include
`referral: {text, resource}` for the sender, including when the words were held.
Display this [crisis help](decision-shadow.md#live-crisis-referral) privately, outside the scene.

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

Bodies: `{version: 1, tenantId, worldId, timelineId, spaceId, ...}`. Validate scope, entity and entry.
`world-status` gives a [slowed place's](runtime-world-commands.md#a-place-that-cant-keep-up) speed.
[Observation routes](living-yard-observation.md) under `/v1/runtime/`:
`world-directory` (`{version: 1}`; per space), `world-readiness`, `world-status`, `world-day-feed`,
`away-summary`, `away-summary/read`, `entity`, `why`, `flashback`, `flashback/marks`, `view-trace`.
Why/flashback accept journal identifiers without a shorter byte limit.

`WorldClient.readVisitorMap` (`POST /v1/runtime/visitors/map`) lists [entered places and perceived exits](visitor-anchors.md#visitor-map).
[Visitor commands](visitor-anchors.md) bind identity from `POST /v1/runtime/visitors/state` with `remember: false`.

Recorded `why` decisions distinguish `selectionTier: "policy"` from `reflex` and `utility`. [Validated policy proposals](learning.md) cite private evaluation evidence without a model attempt.

`why` exclusions include `believed-unavailable`, `anothers`
([utility decisions](../../packages/kernel/docs/utility-decisions.md)).

### Resident beliefs

`WorldClient.inspectResidentBeliefs(credential, request, signal)` posts version 1, the four scope
IDs and `actorId` to `/v1/runtime/residents/beliefs`. This [audited owner read](resident-history.md#owner-inspection)
requires `runtime:world-inspect` and `private_cognition`. It returns current beliefs, evidence and
regard for recognized players. These details stay out of scene frames.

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

All clients report `{requestId, progress, state, ...}` with
`progress` set to `{completed, total: 6, resumeToken}`. Milestones by `completed` value

- 0 `route_resolving` (`route`); 1 `identity_resolved`, 2 `membership_authorized`,
  3 `joining_space` (`scope`).
- 4 `snapshot_ready`, 5 `critical_assets_ready` (`scope`, `projectionRevision`).
- 6 `scene_ready` (`scope`, `projectionRevision`, `terminal: true`).
- 6 `text_ready` (the same, plus `reason`, and `refusal` with `presentation_refused`).

`text_ready` means the scene is usable as text: `assets_unavailable`, `renderer_unavailable` or
`presentation_refused`. `refusal` names the refused field and why
(`surfaces.decals.medium: SURFACE_DECAL_BUDGET_EXCEEDED: holds 2 of 3 marks`). After arrival, only
the renderer switches between `scene_ready` and `text_ready`.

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
[semantic rules and conformance examples](scene-semantic-validation.md). `$defs` stand alone.

Regenerate with `node scripts/scene-connection-schema.mjs --generate`. `pnpm check` verifies it and
refuses a changed [pinned source](../../scripts/contract-drift.mjs) without a change here.
SDK decoders accept bigint feed times and Influence revisions; wire validators require decimal strings.


EntitySelection and RecordedWhy require [grounding](answer-grounding.md).

SDK [away summaries](living-yard-observation.md#away-summaries) expose `readAwaySummary(credential,scope,signal,afterEventId?)` and `markSummaryRead`.

[`readAuthoringWorkflow` decoders](authoring-workflow.md#client-workflow-read); [`startAuthoringWorkflow`](authoring-workflow.md#public-hand-authored-preview) creates applied previews, requiring existing scoped `runtime:world-author`, like `tasks <applicationRunId>`.

[Ecology](ecology-observation.md); [Settings](settings.md) (`presents`/`forms`).
