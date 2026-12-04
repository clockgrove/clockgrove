# Scene protocol specification

This document specifies the wire protocol between a Clockgrove world and a client. A client in any
engine (Godot, Unity, a native app) can be built from it without reading TypeScript. It covers the
scene socket, every message a world sends on it, every command a client sends on it, the HTTP
commands a scene client uses, and every refusal.

The design record behind these rules is [realtime projection](realtime-projection.md). The
TypeScript client that implements this document is [`@clockgrove/client`](../../packages/client/README.md),
published on npm with this protocol's types and decoders built in (the contracts' client entry,
`packages/contracts/src/client.ts`).
Real recorded frames are in
[`scene-messages.json`](../../packages/client/test/fixtures/scene-messages.json). When this document
and the pinned sources disagree, the sources win and this document is a bug.

## Overview

A world projects one space of one timeline to a client as a **scene**. The scene is a JSON
document, the projection. The world sends it whole (a snapshot), then sends ordered changes to it
(patches). The client applies them in revision order and draws the result. The world decides what
the client may see; nothing the client sends grants it more.

A client does four things:

1. Open a WebSocket to `/v1/projection` for one scope.
2. Send `resume` and receive a snapshot.
3. Apply patches in order, and send `ack` for each applied revision.
4. Send commands (Say, Influence, change of viewed space) over HTTP.

All messages are UTF-8 JSON text frames. A binary frame is an error.

## Value conventions

These rules hold for every field below.

| Kind | Wire form | Rule |
| --- | --- | --- |
| ID | string | Non-empty, no leading or trailing whitespace. Opaque: compare, never parse. |
| Revision | string | Canonical unsigned decimal: digits only, no sign, no leading zeros (`"0"`, `"25"`). The decoder sets no upper bound; the published examples exceed 2^53, so never parse it into a double. Use an unsigned 64-bit or big integer. |
| Simulation time | string | Canonical unsigned decimal of simulated milliseconds since the timeline began. Simulated time runs at the world clock's speed, not wall time. |
| Signed decimal | string | Canonical decimal, optionally `-`, no leading zeros. Used for coordinates, origins, gravity and transforms. |
| Timestamp | string | RFC 3339 UTC wall time with a `Z` suffix and an optional fraction of 1 to 9 digits, for example `2026-12-02T09:20:45.918Z`. The date must be real. |
| Integer | number | A JSON integer within ±(2^53 − 1). |
| Colour | string | `#rrggbb`, lowercase hex. |
| Basis points | integer | 0 to 10000, where 10000 is 100 %. |
| SHA-256 | string | 64 lowercase hex characters. |

Unless a field is marked optional, it is required. An optional field is **absent** when it has no
value; it is never sent as `null` unless the table says so. Every object is closed: a decoder
refuses an unknown field, a missing field, a wrong type and an empty string. A client should refuse
the same way, because an unknown field may carry meaning the client cannot honour.

## Versions and compatibility

| Version | Value | Where it travels |
| --- | --- | --- |
| Protocol version | `1` | Every envelope and every control, as `protocolVersion`. |
| Projection version | `2` (current), `1` (prior) | A snapshot's `compatibility.projectionVersion`; a patch's `set_compatibility` operation. |
| Client version | `1` | `compatibility.clientVersion`. |

A decoder accepts projection version 2 and the one prior version 1. A version-1 projection carries
none of `pack`, `routes`, `movements`, `activities` and `surfaces`, and a version-1 patch carries
none of their `set_*` operations. Optional fields and operations may be added within a projection
version; a client built before such an addition sees an unknown field and treats it as a decode
error.

A decoder checks a present version field before it checks the object's shape. So a peer that
changes the version and the shape still gets a stable code. An absent version field is an ordinary
missing-field error. The compatibility codes are:

| Code | Raised when |
| --- | --- |
| `unsupported_protocol_version` | An envelope or control has a `protocolVersion` other than 1. |
| `unsupported_projection_version` | A `projectionVersion` is neither 1 nor 2. |
| `unsupported_client_version` | A `clientVersion` is not 1. |

What a client does with each code is in [Reconnect and recovery](#reconnect-and-recovery).

## Connecting

A browser cannot set headers on a WebSocket, so a client first exchanges its token for a
connection ticket to one scope. Native clients use the same path.

```
POST /v1/connection-tickets
Authorization: Bearer <token>

{ "tenantId": "<id>", "worldId": "<id>", "timelineId": "<id>", "spaceId": "<id>" }
```

The body has exactly those four keys. The answer is 200 `{ "ticket": "<ticket>", "expiresAt":
<epoch ms>, "expiresInMs": <ms>, "authenticationExpiresInMs": <ms> }` with `cache-control: no-store`;
`authenticationExpiresInMs` is the life the token itself had left, after which the server closes a
stream it opened with `disconnect/authentication_expired`; `expiresInMs` is the life the
ticket had when issued, so a client measures what is left from when it sent the exchange on its own
monotonic clock, never by comparing `expiresAt` with a device clock that may be skewed. The exchange needs the `runtime:world-observe` grant
in that scope: a refused token is 401 `authentication_refused` with its `reason`, a missing grant
403 `authorization_refused`, another body 400 `invalid_scene_scope`. A ticket lasts 30 s, never
past the token's own expiry, opens only its own scope and is not stored by the server; exchange
again for each connection. The TypeScript SDK (`@clockgrove/client`) does this itself: it takes a
credential provider (`() => Promise<string>`), calls it for each exchange (every connect and
reconnect, and again for a ticket with 5 s or less left), retries a transport failure, 429, 5xx or
401 `issuer-unavailable` twice (after 1 s and 2 s) and another 401 once with a fresh token. A 401
after that retry, a 401 `membership-banned`, or a 403, is reported as `authorization_lost` with no
reconnect; an exchange that still fails after its retries is a lost connection, reconnected like a
closed socket. Once a stream is open, the SDK reconnects with a fresh token and ticket 5 s before
`authenticationExpiresInMs` runs out (measured on its monotonic clock from when it sent the
exchange), and at once on `disconnect/authentication_expired`, resuming from its last revision. See
[Refusals and errors](#refusals-and-errors) for each answer.

Then open a WebSocket (use `wss` for an `https` origin):

```
GET /v1/projection?tenantId=<id>&worldId=<id>&timelineId=<id>&spaceId=<id>
Sec-WebSocket-Protocol: clockgrove.scene.v1, clockgrove.ticket.<ticket>
```

| Query parameter | Meaning |
| --- | --- |
| `tenantId`, `worldId`, `timelineId`, `spaceId` | The scope, all four required. `spaceId` is the camera's space. |
| `selection` | Optional. An object ID the client wants detail on beyond the space. |
| `conversation` | Optional, only the value `true`. Asks for conversation-category detail. |
| `operator` | Optional, only the value `true`. Asks for the operator lane. |

Any other parameter, any other value or a repeated parameter is refused. To change interest, open a
new socket.

The `Sec-WebSocket-Protocol` header lists exactly two entries: `clockgrove.scene.v1` and one
`clockgrove.ticket.<ticket>`. The ticket never goes in the URL, and the token itself, an
`Authorization` header or a cookie does not open this route. The server
selects `clockgrove.scene.v1`. If the selected subprotocol is anything else, close the socket and
treat the world as unavailable.

The upgrade needs the `runtime:world-observe` grant in the exact scope and a `public_scene` privacy
allowance. The refusals of the upgrade are listed in [Refusals and errors](#refusals-and-errors).

After the socket opens, the server sends nothing until the client sends `resume`.

### A socket that fails before it opens

- **It cannot be created.** When the platform refuses to start the connection at once (the
  WebSocket constructor throws, or the engine's connect call returns an error, for example for an
  invalid URL), no socket exists. That is final: report `unavailable` and do not reconnect.
- **It fails after it was created.** A socket that reports an error or closes before it opens, for
  example because the TCP connect was refused, is a loss. Reconnect with backoff
  ([Reconnect and recovery](#reconnect-and-recovery)).
- **It does not open in time.** A socket may take at most 30000 ms (`SCENE_OPEN_TIMEOUT_MS`, the
  runtime owner mailbox's request deadline) from its creation to open. If it has not opened by then,
  close it and treat it as a loss: reconnect with backoff. Opening ends the timeout; an opened
socket is never closed by it. The timeout counts toward the reconnect
  attempts like any other loss.

## Envelope

Every projection, transient and operator message is an envelope:

| Field | Type | Meaning |
| --- | --- | --- |
| `protocolVersion` | integer | Always `1`. |
| `messageId` | string | The message's identity. Equal frames sent to several sockets share it. |
| `lane` | string | `projection`, `transient` or `operator`. |
| `type` | string | `snapshot` or `patch` on `projection`; `cue` on `transient`; `connections` on `operator`. |
| `tenantId`, `worldId`, `timelineId`, `spaceId` | ID | The scope. Must equal the socket's scope. |
| `projectionRevision` | revision | Optional. Present on projection messages: a snapshot's `revision`, or a patch's `toRevision`. |
| `sentAt` | timestamp | When the server sent the message. |
| `traceparent` | string | Optional. A W3C trace-context `traceparent`: lowercase hex, version not `ff`, non-zero trace and parent IDs. |
| `payload` | object | The lane's payload, below. |

A snapshot whose payload scope or `revision` differs from the envelope is malformed. So is a patch
whose `toRevision` differs from `projectionRevision`.

Server controls (`recovery`, `disconnect`) are not envelopes. They have no `lane`. A client tells
them apart by `type`.

## Snapshot

`lane: "projection"`, `type: "snapshot"`. The payload is the whole projection:

| Field | Type | Meaning |
| --- | --- | --- |
| `tenantId`, `worldId`, `timelineId`, `spaceId` | ID | The scope. |
| `privacyClass` | string | Always `public_scene`. |
| `compatibility` | object | `{projectionVersion, clientVersion}`, see [Versions](#versions-and-compatibility). |
| `revision` | revision | The projection revision. |
| `simulationTime` | simulation time | The world clock at this revision. |
| `weather` | object | `{rainIntensity}`: rain in basis points, 0 to 10000. |
| `hierarchy` | array | Visible spaces, below. |
| `frames` | array | Spatial frames, below. |
| `entities` | array | Projected entities, below. |
| `interactions` | array | Each entity's interaction card, below. |
| `feedCursor` | string | The material-feed position this projection reflects. Opaque. |
| `audienceHash` | string | Identifies the server's audience decision. Opaque; it grants nothing. |
| `privateCognition` | array | Optional. Present only when the audience allows `private_cognition`. |
| `pack` | object | Optional, version 2. The installed pack, below. |
| `routes` | array | Optional, version 2. Paths through the projected frames, below. |
| `movements` | array | Optional, version 2. Movement records. |
| `activities` | array | Optional, version 2. Each actor's selected action, below. |
| `surfaces` | object | Optional, version 2. Graded surface zones. |

A snapshot is consistent. Frame IDs are distinct, entity IDs are distinct, and each entity's pose
names a supplied frame at its version with one coordinate per dimension. Each interaction,
movement, activity, private cognition actor, object-hosted surface zone and named mark actor refers
to a projected entity, never a hidden one, and each interaction, movement and activity names a
distinct entity.

### Hierarchy

Each visible space is `{spaceId, label, parentSpaceId?}`. `label` is display text. The list holds
distinct spaces, includes the projected `spaceId`, and every parent chain reaches a root without a
cycle. A nested space is a region of its parent. See
[viewed spaces](realtime-projection.md#viewed-spaces-and-follow-decisions).

### Frames and poses

A spatial frame:

| Field | Type | Meaning |
| --- | --- | --- |
| `frameId` | ID | The frame's identity. |
| `version` | integer | Positive. A pose names the version it was taken in. |
| `dimensions` | integer | `2` or `3`. |
| `unit` | object | `{name, fractionalDigits}`. `name` is one of `metre`, `meter`, `centimetre`, `centimeter`, `millimetre`, `millimeter`. `fractionalDigits` is 0 to 18. |
| `axes` | object | `{axes: [{name, positiveDirection}]}`: one entry per dimension, distinct names. `positiveDirection` is a label such as `east`. |
| `origin` | array of signed decimals | One per dimension. |
| `gravity` | object | `{kind: "constant-vector", vector}`; `vector` has one signed decimal per dimension. A zero vector means no gravity. |
| `parentFrameId` | ID | Optional, paired with `parentTransform`. Never the frame itself. |
| `parentTransform` | object | Optional. `{version, translation, basis}`: positive integer version, one signed decimal per dimension, and a square basis of `dimensions` rows. |

Coordinates are fixed-point integers. A coordinate string `c` in a frame with `fractionalDigits`
`d` is `c × 10^-d` of the unit. For example, `"200"` in a `meter` frame with 3 fractional digits is
0.2 m.

A pose is `{frameId, frameVersion, coordinates}`: the frame, its positive version, and one signed
decimal per dimension in that frame's fixed-point unit.

### Entities

An entity is `{objectId, archetypeId, pose, presentation}`. `archetypeId` is a non-empty string
naming the entity's kind. `presentation` is `{kind: "placeholder", label}`; `label` is fallback
display text.

The feed carries no presentation bindings and no sound cues. A client derives what to draw for each
entity (asset, animation family, label) and which sounds each actor makes from the entity, its
movement and activity, and its own data for the scene's `pack`. The engine has no asset contract:
what an entity looks and sounds like belongs to the client.

### Interactions

An interaction is `{entityId, mode, actions}`. `mode` is one of `inspectable`, `reactive`,
`cognitive`, `interpreted` and `canonical`. Show its disclosure text:

| Mode | Disclosure |
| --- | --- |
| `inspectable` | Inspection from world evidence |
| `reactive` | Deterministic/reactive object |
| `cognitive` | Actor's subjective perspective |
| `interpreted` | Interpretation; object is not sentient |
| `canonical` | Authorized explanation from world evidence |

Each action is `{kind, availability: "enabled"}` or `{kind, availability: "disabled", reason}`.
`kind` is one of `talk`, `observe`, `inspect`, `remember`, `history`, `influence` and `why`, each at
most once. A capability the entity lacks is absent, not disabled. `reason` is
`command_grant_required` ("Your world membership does not allow influencing the world.") or
`conversation_not_permitted` ("Your privacy ceiling does not allow conversation."). Talk is also
disabled with `conversation_not_permitted` when a world safety rule refuses the viewer's free text
(its token lacks the claim the rule needs; Talk itself answers `403 safety_claim_missing`).

### Private cognition

Each entry is `{ref, kind, actorId, targetObjectId, value}`: a distinct reference string, `belief`
or `memory`, the projected actor that holds it, the object it is about, and an integer value. It
is present only for an audience allowed `private_cognition`.

### Pack

`pack` is `{id, version}`: the world's installed pack. The feed carries facts, not a look: a client
picks its own art, placed effects, lighting and materials by the pack's `id`. It is absent from an offline composition's snapshot, which names no installed pack.

### Routes

Each route is `{frameId, frameVersion, from, to}`: one edge of the world's anchor graph in a frame
the scene projects at that version, `from` and `to` being its two anchors' frame-local coordinates
as decimal strings, one per dimension. Routes are listed in graph then edge order; the field is
absent when no projected frame has one. A client may place things along them, such as a marker at
each route's midpoint.

### Movements

Each record is `{objectId, status, startedAt, endedAt?}`. `status` is `active`, `completed` or
`interrupted`. `startedAt` is the simulation time the entity's current route segment started;
`endedAt`, the simulation time it ended, is present exactly when `status` is not `active`. Draw a pose change as a walk when the entity's movement is active or changed between
two projections; draw any other pose change as a cut.

### Activities

Each record is `{objectId, action, atTarget?}`: the kind of the action the projected actor selected
(a string, for example `seek-food`) and, present only as `true`, `atTarget` when the actor stands
on that action's target's pose. The target itself is not named. The field is absent when no
projected actor has selected an action.

A world sends `routes`, `movements` and `activities` absent rather than empty. A client accepts a
snapshot that carries any of them as an empty array and treats it exactly as absent; it is not a
decode error. A patch's `set_routes`, `set_movements` or `set_activities` with an empty list removes
the field.

### Surfaces

`surfaces` is `{hold?, zones}`: simulated facts only. `hold`, when present, is `{rainIntensity,
until}`: the rain intensity (0 to 10000 basis points) the world holds against its weather schedule
until simulation time `until` (a decimal), under which the channels settled. Each zone, distinct by
`zoneId`:

| Field | Type | Meaning |
| --- | --- | --- |
| `zoneId` | string | Identity, trimmed and non-empty. |
| `host` | object | `{kind: "object", objectId}`, or `{kind: "region", regionId, frameId, frameVersion, min, max}` where `min` and `max` are two signed decimals each, the rectangle's corners in that frame. |
| `channels` | array | `{channel, value, max, bands}`: the settled level `value` (0 to `max`, `max` 1 to 1000000) and the names of the current bands. |
| `markCapacity` | integer | The most marks the zone keeps, 0 to 256. |
| `marks` | array | Recent marks, oldest first: `{actorId, at, intensity, point}`. `actorId` is a projected entity or `null`; `at` is simulation time; `intensity` is 1 to 10000; `point` is `{u, v}`, each 0 to 10000, a position on the zone in ten-thousandths. |

A zone's label, its band treatments, the decal budgets and the text-scene sentence are not in the
feed: a client derives them from these facts and its own data; see
[surface state in the scene](world-presentation.md#surface-state-in-the-scene-267).

## Patch

`lane: "projection"`, `type: "patch"`. The payload:

| Field | Type | Meaning |
| --- | --- | --- |
| `fromRevision` | revision | The revision the patch applies to. |
| `toRevision` | revision | The revision after it. Greater than `fromRevision`; the gap may span several revisions. |
| `operations` | array | Ordered operations, below. Apply them in order. |
| `sourceEventIds` | array of IDs | The journal events that caused the change. May be empty. |
| `audienceHash` | string | The audience the patch was built for. |

Each operation is an object with `op` and exactly the fields listed:

| `op` | Fields | Effect |
| --- | --- | --- |
| `upsert_entity` | `entity` | Add or replace the entity with this `objectId`. |
| `remove_entity` | `objectId` | Remove the entity. |
| `upsert_frame` | `frame` | Add or replace the frame with this `frameId`. |
| `remove_frame` | `frameId` | Remove the frame. |
| `set_clock` | `simulationTime` | Replace `simulationTime`. |
| `set_weather` | `weather` | Replace `weather`. |
| `upsert_space` | `space` | Add or replace the hierarchy space with this `spaceId`. |
| `remove_space` | `spaceId` | Remove the space. |
| `upsert_interaction` | `interaction` | Add or replace the interaction for `interaction.entityId`. |
| `remove_interaction` | `objectId` | Remove the interaction for that entity. |
| `set_feed_cursor` | `feedCursor` | Replace `feedCursor`. |
| `set_compatibility` | `compatibility` | Replace `compatibility`. It also declares the versions the patch was built for. |
| `set_private_cognition` | `entries` | Replace the whole `privateCognition` list. |
| `set_pack` | `pack` | Replace `pack`. Version 2. |
| `set_routes` | `routes` | Replace the whole `routes` list; an empty list removes it. Version 2. |
| `set_movements` | `movements` | Replace the whole `movements` list. Version 2. |
| `set_activities` | `activities` | Replace the whole `activities` list. Version 2. |
| `set_surfaces` | `surfaces` (object or `null`) | Replace `surfaces`; `null` removes it. Version 2. |

Any other `op` is a decode error. A patch whose `set_compatibility` declares projection version 1
must not carry a version-2 operation. The decoder checks every `set_compatibility` version before
the shape of the patch, so a newer patch gets its stable compatibility code.

Apply a patch to a copy of the projection, never in place. After the operations, set `revision` to
`toRevision`, then clean up references to removed entities:

- drop private cognition entries, movements and activities of an entity no longer projected, and
  drop `movements` or `activities` entirely if it becomes empty;
- drop a surface zone whose host object is no longer projected;
- set a mark's `actorId` to `null` when its actor is no longer projected.

Then validate the copy as a whole snapshot. If it is invalid, discard it and treat the stream as
broken; never show a partly applied patch.

## Transient cue

`lane: "transient"`, `type: "cue"`. A cue is short-lived presentation and never changes the
projection. Losing every cue leaves the scene's meaning unchanged.

| Field | Type | Meaning |
| --- | --- | --- |
| `kind` | string | `footstep`, `splash`, `particle`, `sound`, `emote`, `hover_hint` or `animation_transition`. |
| `objectId` | ID | The entity the cue is about. |
| `reference` | string | What to play or show, for example an asset or animation name. |
| `expiresAt` | timestamp | Later than the envelope's `sentAt`. It only sets the cue's lifetime, below; never compare it with the client's clock. |
| `dedupeKey` | string | Show at most one cue per key while the key counts, below. |

A key counts from the arrival of the cue that was shown with it, for that cue's lifetime,
`expiresAt` minus the envelope's `sentAt`, measured on the client's own clock, so a skew between
the client's and the server's clocks changes nothing. A cue that arrives while its key counts is
not shown and does not extend the time. Once the time has passed, the key is forgotten, and the
next cue with it is shown. Show a cue for at most its lifetime from its arrival, even when the
client's clock is already past its `expiresAt`. Forget every key when the scene is
discarded (a final status or a disconnect by the client); a reconnect keeps them.

No runtime source emits cues yet; a client must still accept them.

## Operator lane

`lane: "operator"`, `type: "connections"`. It reaches only a socket that asked for `operator=true`
and holds `runtime:world-inspect`. The payload is `{connections}`, a list of
`{principalId, acknowledgedRevision, connectionVersion}`: the connection's principal, its last
acknowledged revision (a revision or `null`), and its connection version (a non-negative integer).
It carries no projection. A client that does not ask for the operator lane never receives it, and
an observer-only client may treat it as malformed.

## Server controls

A control is a flat object, not an envelope:

| Field | Type | Meaning |
| --- | --- | --- |
| `protocolVersion` | integer | Always `1`. |
| `type` | string | `recovery` or `disconnect`. |
| `reason` | string | One of the reasons below. |

A `recovery` tells the client how to continue:

| Reason | Meaning | Client action |
| --- | --- | --- |
| `snapshot_required` | The server will send a snapshot on this socket (first delivery, or the audience changed). | Keep the socket and the current scene; wait for the snapshot. |
| `revision_unavailable` | The server cannot continue from the cursor it holds. | Reconnect with backoff, resuming from the last applied revision. |
| `backpressure` | The client stopped acknowledging for 30 s, or the server's mailbox refused a read. The socket then closes with code 1013. | Reconnect with backoff. |
| `runtime_restarted` | The server lost its memory and does not know what it sent. | Reconnect with backoff. |

A `disconnect` precedes a close:

| Reason | Close code | Meaning | Client action |
| --- | --- | --- | --- |
| `malformed_control` | 1008 | The client sent a control that does not decode. | Stop; this is a client bug. |
| `unsupported_protocol` | 1008 | The client's control has another protocol version. | Stop; the client must be updated. |
| `unauthorized` | 1008 | The principal lost the observe grant or `public_scene`. | Stop and report authorization lost; sign in again. |
| `stale_authority_epoch` | 1008 | The space moved to another owner. | Reconnect with backoff. |
| `authentication_expired` | 1008 | The token the connection was opened with has expired. | Reconnect at once with a fresh token and ticket; resume. |
| `internal_error` | 1011 | The server failed. | Stop; offer a manual retry. |

## Client controls

The client sends two controls on the socket. Each has `protocolVersion: 1`.

`resume` asks the server to start or restart delivery:

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string | `resume`. |
| `lastAppliedRevision` | revision or `null` | The last revision the client applied, or `null` to ask for a snapshot. A hint: the server may answer with patches from its stored cursor, or with a snapshot. |

`ack` reports an applied revision:

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string | `ack`. |
| `revision` | revision | A revision the client committed, which was the `projectionRevision` of a snapshot or patch delivered on this connection version. |
| `connectionVersion` | integer | The connection version it was delivered in. |

The **connection version** starts at 0 on a new socket. Increment it before each `resume`, so the
first `resume` opens version 1. Forget the delivered revisions of the previous version when you
send a `resume`. Remember the last four delivered `projectionRevision` values of the current
version: the ledger. After every projection message, whether it was applied, buffered, or ignored
as stale or a duplicate, first add its `projectionRevision` to the ledger, then compare the
committed revision with the ledger. If the committed revision is in the ledger and not yet
acknowledged, send `ack` for it and forget the ledger entries up to it. An acknowledgement belongs
to its audience: a snapshot with a new `audienceHash` (step 2 of Ordering and convergence) is not
yet acknowledged even at a revision acknowledged for the old audience, which the server sends when
only the audience changed, so it is acknowledged again (the `new-audience-snapshot-replaces-the-scene`
conformance scenario). Acknowledge only the committed revision, never another revision in the ledger. So a stale re-delivery of the patch that
ends at the committed revision is what acknowledges it: after a backfill delivers 0→25 while the
buffered 25→39 is already applied, then 25→39 again, the client sends `ack` 39 and never `ack` 25
(the `gap-wait-then-backfill-resume` conformance scenario). Sending a frame never counts as
acknowledging it. The
server keeps at most four unacknowledged projection frames per socket. When that ledger stays full
for 30 s without an `ack`, the server sends `recovery/backpressure` and closes.

## Ordering and convergence

The client holds one committed projection, a small buffer of pending patches, and at most one
outstanding request (backfill or snapshot). The numbers below are `SCENE_RECOVERY` in
`packages/client/src/scene-stream.ts`:

| Limit | Value | Source |
| --- | --- | --- |
| Buffered patches | 4 | The runtime's four outstanding frames. |
| Largest revision gap | 64 | The runtime reads at most 64 revisions of history to recover. |
| Gap wait | 1000 ms | The first reconnect delay, to let reordered patches arrive. |
| Request lifetime | 30000 ms | The runtime owner mailbox's request deadline. |
| Socket open timeout (`SCENE_OPEN_TIMEOUT_MS`) | 30000 ms | The same deadline, from the start of the connect (the ticket exchange included) to the socket's opening. |

For each projection message:

1. Decode it strictly. A scope other than the socket's is a broken stream.
2. If its `audienceHash` differs from the committed one, discard the projection and the buffer,
   and remember the new `audienceHash`. Nothing from the old audience may survive. A snapshot is
   then applied by step 3 as if no projection were committed, whatever its revision: it is the new
   audience's whole projection, so no request is sent, and it is acknowledged as a revision not yet
acknowledged (Client controls). A patch cannot be applied without its
   audience's base, so it requests a snapshot.
3. A snapshot is applied when there is no projection, when its revision is newer, or when it equals
   the committed revision while a snapshot request is outstanding. Otherwise it is stale; ignore
   it.
4. A patch before any snapshot requests a snapshot. A patch whose `toRevision` is not above the
   committed revision is stale; ignore it. A patch whose `fromRevision` is below the committed
   revision but whose `toRevision` is above it overlaps; request a snapshot. A patch with the
   same `messageId` as a buffered one is a duplicate; ignore it. Otherwise buffer it.
5. Sort the buffer by `fromRevision`, then `toRevision`, then `messageId`. Apply every buffered
   patch whose `fromRevision` equals the committed revision, in order, until none matches.
6. Request a snapshot if the buffer holds more than 4 patches (keep the first 4) or if any buffered
   patch starts more than 64 revisions after the committed one.
7. If a gap remains (buffered patches that do not connect) for 1000 ms, request a backfill from
   the committed revision to the first buffered `fromRevision`.

A **backfill** request sends `resume` with `lastAppliedRevision` set to the committed revision. A
**snapshot** request sends `resume` with `null`. A request already covering the same need is not
sent again. A snapshot request replaces an outstanding backfill. A request is retired when the
committed revision reaches every revision the client has seen and discarded.

When an outstanding request makes no progress for 30000 ms, escalate it: a backfill becomes a
snapshot request, and a snapshot request becomes a reconnect. The first `resume` on a socket also
waits at most 30000 ms for delivery before a reconnect.

Transient cues and operator messages never change the projection or its revision.

A quiet stream needs no repair: there is no heartbeat or head revision. A dropped last patch is
found when a later patch arrives, or on reconnect.

## Reconnect and recovery

A reconnect retires the old socket, opens a new one for the same scope, and sends `resume` with the
committed revision (or `null` with no projection or while a snapshot is outstanding). Keep the
committed scene on screen while recovering. The schedule is `SCENE_RECONNECT` in
`packages/client/src/scene-stream.ts`:

| Constant | Value | Meaning |
| --- | --- | --- |
| `SCENE_RECONNECT.firstDelayMs` | 1000 | The first delay, the runtime's 1 s retry hint. |
| `SCENE_RECONNECT.attempts` | 5 | Delays double: 1, 2, 4, 8, 16 s, about 31 s in all. |
| `SCENE_OLDER_SERVER_MAX_DELAY_MS` | 16000 | The delay cap; with an older server, the only limit. |

Each delay is `min(1000 × 2^n, 16000) × (1 − r/2)`, where `n` counts reconnects since the last
applied projection and `r` is uniform random in [0, 1), so a storm of clients spreads out. Applying
a projection resets `n` to 0. The sixth loss in a row is final: show the world as unavailable with a
manual retry.

Reconnect after: a socket close or error, before or after it opened; a socket not open within
`SCENE_OPEN_TIMEOUT_MS`; `recovery/revision_unavailable`, `backpressure` or
`runtime_restarted`; `disconnect/stale_authority_epoch`; or an escalated snapshot request.

On a compatibility code, act on its direction:

- **Older server.** The code is `unsupported_protocol_version` or `unsupported_projection_version`
  and the received version is a number below the lowest the client accepts (protocol 1, projection
  1). This happens during a deployment swap. Discard the projection and keep reconnecting with no
  attempt limit, each delay capped at 16000 ms, until a compatible snapshot arrives.
- **Newer server or any other code.** Discard the projection and stop. Only an updated client can
  match. Offer a refresh.

Never show a scene that decoded but is semantically mismatched as live. Any other decode error is a
broken stream: discard and stop, with a manual retry.

## Client status

A client reports one status for its scene feed. It is client state, not a wire message, but every
client reports the same vocabulary, and the [conformance suite](../../packages/client/conformance/README.md)
compares it exactly. "Delivered" below means that, since the socket's latest `resume` (or
`recovery/snapshot_required`), a snapshot or patch has been committed.

| Status | When |
| --- | --- |
| `connecting` | A socket is being opened, or the current socket has not yet reached `ready`: nothing is delivered yet, no projection is committed, a patch is buffered, or a snapshot or backfill is outstanding. `recovery/snapshot_required` on such a socket stays `connecting`. |
| `ready` | On the current socket, a projection is committed and delivered, no patch is buffered, and no snapshot or backfill is outstanding. |
| `recovering` | The current socket has been `ready` once, and now a patch is buffered (an out-of-order patch reports `recovering` with the committed revision), a backfill or snapshot is outstanding, or `recovery/snapshot_required` arrived. Also reported, keeping the committed scene, when a reconnect is scheduled (a close, an error or a reconnecting control). The new socket then reports `connecting` until it is `ready` again. |
| `unavailable` | Final. The reconnect attempts ran out, a socket could not be created ([before it opens](#a-socket-that-fails-before-it-opens)), the server selected another subprotocol, a non-reconnecting `disconnect` arrived, or a frame was a broken stream. The scene is discarded. |
| `authorization_lost` | Final. `disconnect/unauthorized` arrived, or the [connection-ticket exchange](#connecting) was refused: 401 again after the retry with a fresh token, a 401 `membership-banned`, or 403. No socket is opened and nothing reconnects. The scene is discarded. |
| A compatibility code | Final, for a newer server or any code without the older-server direction ([Versions](#versions-and-compatibility)). The scene is discarded. |

A snapshot with a new audience is reported as the old scene discarded (`recovering`, or
`connecting` before the first `ready`, with no scene) and then as its own committed projection, so
nothing a client derived from the old audience, such as a selection, survives. A status is
reported each time it changes, and again with each newly committed projection. Each
`recovering` is reported, even when the status was already `recovering`.

## HTTP commands

Every HTTP call is a `POST` to the world's origin with these headers, and is never cached:

```
authorization: Bearer <token>
content-type: application/json
```

The SDK asks its credential provider for the token on every call, so a resent call carries a fresh
one.

An error answer is a JSON object `{"error": "<code>", ...}`. A transport failure, a 5xx or an
answer that does not decode means the server decided nothing.

### Client result codes

A command answers its decoded result, or is refused with a code. When the server answered with an
error status and a string `error`, the code is that `error`. Otherwise the client reports one of
these stable codes, spelled exactly so in every client:

| Code | When |
| --- | --- |
| `not_signed_in` | The client holds no credential. Nothing is sent. |
| `runtime_unavailable` | No answer: the request failed in transport (no connection, a reset, a timeout). |
| `invalid_answer` | An answer the client cannot decode: a `200` whose body is not the command's result, or an error status without a string `error`. |

An Influence `403` or `409` that decodes as a rejected receipt is a receipt, not a refusal.

### Change the viewed space

`POST /v1/runtime/viewed-space`. The body is not version-wrapped:

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string | `change_viewed_space`. |
| `requestId` | string | A fresh unique ID, echoed in the answer. |
| `scope` | object | The current `{tenantId, worldId, timelineId, spaceId}`. |
| `targetSpaceId` | ID | The space to view. |
| `selectedEntityId` | ID | Optional. An entity to keep selected and follow. |

Answers:

- `204` with no body: the view changed and there was no selection. When `targetSpaceId` is in the
  current scene's `hierarchy` (the observed space or a nested region), keep the socket open and
  only change the viewed space; otherwise open a socket for the scope with `spaceId` set to
  `targetSpaceId` and close the old one.
- `200` with a follow disposition `{requestId, disposition, ...}`:
  - `followed` or `stayed_within_space` also carries `scope` (the scope to observe next),
    `selectedEntityId`, `authorized: true` and `projectable: true`. A nested region keeps the same
    socket; another authority space needs a new socket for the new scope.
  - `permission_denied`, `target_hidden` or `unavailable` carries `selectedEntityId: null` and no
    scope. Clear the selection.
- `400 invalid_inspection_request`, `401 authentication_refused`, `403 authorization_refused` or
  `503 inspector_unavailable`.

The decision order is in [viewed spaces](realtime-projection.md#viewed-spaces-and-follow-decisions).

### Influence

`POST /v1/runtime/influence` offers one unit of an entity's resource. The world decides.

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | integer | `1`. |
| `tenantId`, `worldId`, `timelineId`, `spaceId` | ID | The scope. |
| `intentId` | string | 1 to 1024 UTF-8 bytes, no outer whitespace. Names one proposal; a retry reuses it. |
| `objectId` | ID | The entity whose resource is offered. |
| `resourceKind` | string | 1 to 1024 UTF-8 bytes, no outer whitespace. |
| `expectedRevision` | revision | The projection revision the client saw. A later world state rejects the intent as stale. |

The answer is an influence receipt `{intentId, commandId, objectId, attribution, status, ...}`.
`attribution` is `{principalId, personaId}` (`personaId` may be `null`), resolved by the server.

- `status: "committed"` answers `200` and adds `revision` (a revision) and `consequences`, a list of
  `{eventId, type}`.
- `status: "rejected"` answers `403` (denied) or `409` and adds `reason`, a string. A rejected
  receipt is still the world's answer: show it, do not retry it.

A retry with the same `intentId` and the same proposal replays the stored receipt. Other answers are
error codes; see [Refusals and errors](#refusals-and-errors).

### Say

`POST /v1/runtime/say` makes an actor speak a scripted public line. It is not private Talk.

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | integer | `1`. |
| `tenantId`, `worldId`, `timelineId`, `spaceId` | ID | The scope. |
| `messageId` | string | 1 to 1024 UTF-8 bytes, no outer whitespace. A fresh unique ID. |
| `actorId` | ID | The addressed actor. It must declare a conversation mode. |
| `text` | string | The caller's line: not blank, at most 1024 UTF-8 bytes. |
| `channel`, `threadId`, `ingress` | | Optional. Used by channel adapters, not by a scene client. |

`200` answers a Say receipt:

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string | `public_say`. |
| `speech` | object | `{type: "public_speech", messageId, scope, speakerId, text, sentAt}`. `text` is the actor's scripted line, never the caller's words. |
| `attribution` | object | `{principalId, personaId}` of the caller. |
| `audience` | object | Optional. Who hears the speech, below. |

Nothing is stored and no other observer receives the speech.

`audience` is `{resolverVersion, observers}`. It lists only the observers that hear the line:

| Field | Type | Meaning |
| --- | --- | --- |
| `resolverVersion` | string | Non-empty, opaque: the audience resolver that decided, for example `clockgrove-audience-resolver@3`. Compare, never parse. |
| `observers` | array | Each `{observerId, reason, detailLevel}`, below. May be empty. |
| `observerId` | ID | The observer, an actor or a viewer. |
| `reason` | string | Why it hears the line, one of `direct-target`, `event-actor`, `containing-space`, `space-contents`, `nearby-peer`, `ancestor-space` and `explicit-subscriber`. |
| `detailLevel` | string | `full`, or `reduced` when privacy policy reduces what it perceives. |

Any other value is an answer that does not decode (`invalid_answer`, below).

### Conversations and Talk (summary)

Private Talk and conversation management are specified in [private conversations](conversations.md).
Each body below is `{version: 1, tenantId, worldId, timelineId, spaceId, ...fields}`. A `200`
answer decodes to the listed result; any other answer is an error code.

| Route | Fields | Result |
| --- | --- | --- |
| `/v1/runtime/talk` | `sessionId`, `messageId`, `text` | A talk receipt, or, with `accept: application/x-ndjson`, a stream of `delta`, `tool`, `receipt` and `refused` lines. |
| `/v1/runtime/turns/status` | `sessionId`, `messageId` | The turn's durable status. |
| `/v1/runtime/turns/cancel` | `sessionId`, `messageId` | The turn's status after cancelling. |
| `/v1/runtime/conversations/list` | `actorId` | The caller's sessions with the actor. |
| `/v1/runtime/conversations/create` | `actorId`, `title?` | A new session. |
| `/v1/runtime/conversations/read` | `sessionId`, `afterSequence?` | A transcript page. |
| `/v1/runtime/conversations/offers` | `sessionId` | The actor's offers, recorded as shown. |
| `/v1/runtime/conversations/offers/choose` | `sessionId`, `offerId` | The recorded choice. |
| `/v1/runtime/conversations/title` | `sessionId`, `title` | The session. |
| `/v1/runtime/conversations/archive` | `sessionId`, `archived` | The session. |
| `/v1/runtime/conversations/delete` | `sessionId` | `{deleted: true}`. |

### Reads (summary)

These reads take `{version: 1, tenantId, worldId, timelineId, spaceId, ...}` and answer the same
scope. An answer about another scope, entity or entry than the one asked for must be refused. Their
shapes are in [living-yard observation](living-yard-observation.md).

| Route | Answers |
| --- | --- |
| `/v1/runtime/world-directory` | The worlds the caller may enter (body `{version: 1}` only). |
| `/v1/runtime/world-readiness` | `200 {version: 1, readiness: "ready"}`, or `409 {error: "world_not_ready", readiness}` with `provisioning` or `failed`. |
| `/v1/runtime/world-status` | The clock, the material feed and the space's mode. |
| `/v1/runtime/entity` | One entity's selection detail (`objectId`, optional `cursor`). |
| `/v1/runtime/why` | The recorded Why of an event, command or scheduled action. |
| `/v1/runtime/flashback`, `/v1/runtime/flashback/marks` | A past scene frame; the marks of an entity, region or zone. |
| `/v1/runtime/view-trace` | How the server decided this client's view (`interest` as on the socket). |

## Refusals and errors

| Where | Code or reason | Meaning | Client action |
| --- | --- | --- | --- |
| Exchange | `400 invalid_scene_scope` | The `POST /v1/connection-tickets` body is not exactly the four scope keys. | Client bug. Do not retry. |
| Exchange | `401 authentication_refused`, reason `issuer-unavailable` | The token's issuer's published keys could not be fetched; the token itself was not judged. | Retry with backoff, like a 503. Not an authorization loss. |
| Exchange | `401 authentication_refused`, any other reason (`token-expired`, `wrong-audience`, `unsigned-token`, `unknown-issuer`, `invalid-signature`...) | The token was refused; the reason names why. | Exchange once more with a fresh token; a second 401 is `authorization_lost`. |
| Exchange | `401 authentication_refused`, reason `membership-banned` | The principal's membership of this world is banned, whatever the token. | Report `authorization_lost` at once; a fresh token cannot help. |
| Exchange | `403 authorization_refused` | The token has no `runtime:world-observe` grant in that scope. | Report `authorization_lost`. Do not reconnect. |
| Exchange | `429`, `5xx` or a transport failure | Busy or unavailable. | Retry with backoff (the SDK: after 1 s and 2 s), then reconnect like a closed socket. |
| Upgrade | `400 invalid_scene_scope` | Bad or repeated query parameter. | Fix the URL. Do not retry. |
| Upgrade | `401 authentication_refused`, reason `invalid-ticket` | Missing, empty or invalid ticket, or one for another scope. | Exchange a new ticket. |
| Upgrade | `401 authentication_refused`, reason `ticket-expired` | The ticket's 30 s have passed. | Exchange a new ticket. |
| Upgrade | `403 authorization_refused` | No observe grant or no `public_scene`. | Report authorization lost. |
| Upgrade | `403 conversation_interest_refused` | `conversation=true` without the conversation category. | Reconnect without it. |
| Upgrade | `403 operator_interest_refused` | `operator=true` without `runtime:world-inspect`. | Reconnect without it. |
| Upgrade | `426 websocket_upgrade_required` | The request was not a WebSocket upgrade. | Client bug. |
| Upgrade | `426 unsupported_protocol` | The subprotocol list is not exactly the two entries. | Client bug or update. |
| Upgrade | `503 scene_connections_full` | 256 sockets per space or 4 per principal are open. Has `retry-after`. | Reconnect with backoff. |
| Upgrade | `503 owner_mailbox_full` (and other mailbox codes) | The space's owner is busy. Has `retry-after`. | Reconnect with backoff. |
| Upgrade | `404 space_not_found` | `spaceId` names no authority space; a nested region is not one. | Stop. Observe the region through its authority space's socket. |
| Upgrade | `409 stale_authority_epoch` | The space's authority moved while the socket was being admitted. | Reconnect with backoff. |
| Upgrade | `426 incompatible_protocol` | The space's owner received no WebSocket upgrade or another subprotocol. | Client bug or update. Stop. |
| Upgrade | `500 scene_admission_failed` | The server failed while admitting the socket. | Reconnect with backoff. |
| Upgrade | `503 scene_unavailable` | This server serves no scene sockets. | Stop as unavailable. |
| Socket | Each `recovery` reason | See [Server controls](#server-controls). | As listed there. |
| Socket | Each `disconnect` reason | See [Server controls](#server-controls). | As listed there. |
| Socket | Each compatibility code | See [Versions](#versions-and-compatibility). | Older server: reconnect without limit. Otherwise stop and offer a refresh. |
| Socket | Selected subprotocol not `clockgrove.scene.v1` | The server does not speak this protocol. | Stop as unavailable. |
| Socket | Any other decode error, scope mismatch or invalid applied patch | A broken stream. | Discard the scene, stop as unavailable, offer a retry. |
| Card | `command_grant_required` | The disabled `influence` action's reason. | Show the reason; do not send. |
| Card | `conversation_not_permitted` | The disabled `talk` action's reason. | Show the reason; do not send. |
| Navigation | `permission_denied`, `target_hidden`, `unavailable` | Refused follow dispositions (status 200). | Clear the selection; keep the view. |
| Command | `400 invalid_world_command` | An Influence body that does not decode. | Client bug. |
| Command | `400 invalid_inspection_request` | A Say, navigation or read body that does not decode. | Client bug. |
| Command | `401 authentication_refused` | The token is invalid or expired; `reason` names why. | Get a fresh token from the game's sign-in. |
| Command | `401 authentication_refused`, reason `issuer-unavailable` | The token's issuer's published keys could not be fetched. | Retry the same body later, like a 503; the credential is not lost. |
| Command | `403 authorization_refused` | No grant for this command (Say also needs a world persona). | Show the refusal. |
| Command | `403 channel_identity_unverified` | A Say through an unverified channel identity. | Show the refusal. |
| Command | `403 safety_claim_missing` | A Say or Talk the world's safety rule refuses; carries `rule` and `claim`, the engine fact the token lacks; `WorldClient` returns `{ refused, safety: { rule, claim } }`. | Tell the player which verification the game needs; do not resend. |
| Command | `403` or `409` rejected receipt | The world rejected the Influence intent (`reason` says why). | Show the receipt. |
| Command | `404 space_not_found` | The space has no route. | Show the refusal. |
| Command | `409 world_not_ready` | The world is provisioning or failed. | Wait and read readiness. |
| Command | `409 world_mode_refused` | The space is `read_only` or `paused`; carries `mode` and `reason`. | Re-read the world status. |
| Command | `409 talk_unavailable` | The Say target declares no conversation mode. | Show the refusal. |
| Command | `409 selection_unavailable` | The addressed entity is not available. | Show the refusal. |
| Command | `409 command_id_reused` | The same `intentId` carried a different proposal. | Use a new `intentId`. |
| Command | `409 world_command_conflict`, `409 world_continuation_pending` | The world was busy with a conflicting change. | Retry later with a fresh read. |
| Command | `503 world_catching_up` | The world is catching up. Has `retry-after: 1`. | Retry the same body. |
| Command | `503 owner_mailbox_full`, `owner_mailbox_expired`, `owner_mailbox_timeout` | The owner is busy; carries `retryAfterSeconds`. | Retry the same body after the hint. |
| Command | `503 owner_unavailable`, `503 inspector_unavailable` | The server could not reach its owner or database. | Retry the same body later. |
| Command | `503 safety_rules_invalid` | The world's `SAFETY_RULES` setting names no rule it can apply; Say and Talk fail closed. | Show the refusal; the deployment must fix its setting. |
| Command | `500 world_command_failed`, `500 durable_state_corrupt`, `500 inspection_failed` | The server failed; the outcome may be unknown. | Retry the same body later. |
| Talk | Codes of [private conversations](conversations.md) | For example `409 conversation_busy`. | As specified there. |

## Arrival milestones

A client reports its arrival in a world as a boot state `{requestId, progress, state, ...}`. It is
client state, not a wire message, but its shape is shared so every client reports the same steps.
`progress` is `{completed, total, resumeToken}`: `total` is 6 and `completed` is the state's
position. The states, in order:

| State | Extra fields | `completed` |
| --- | --- | --- |
| `route_resolving` | `route` | 0 |
| `identity_resolved`, `membership_authorized`, `joining_space` | `scope` | 1, 2, 3 |
| `snapshot_ready`, `critical_assets_ready` | `scope`, `projectionRevision` | 4, 5 |
| `scene_ready` | `scope`, `projectionRevision`, `terminal: true` | 6 |
| `text_ready` | `scope`, `projectionRevision`, `terminal: true`, `reason`; `refusal` with `presentation_refused` | 6 |

`text_ready` means the scene is usable as text because `assets_unavailable`,
`renderer_unavailable` or `presentation_refused`. A client that refuses its pack's presentation
data ends at `presentation_refused`, and `refusal` names the refused field and why
(`surfaces.decals.medium: SURFACE_DECAL_BUDGET_EXCEEDED: holds 2 of 3 marks`). After arriving, only the renderer moves a client between `scene_ready` and
`text_ready`.

## Example

A recorded session (`connected` in the fixture), shortened. The client sends:

```json
{"protocolVersion":1,"type":"resume","lastAppliedRevision":null}
```

The server answers with a recovery notice and a snapshot at revision 0 (payload shortened):

```json
{"protocolVersion":1,"type":"recovery","reason":"snapshot_required"}
{"tenantId":"tenantid_ef523c7b1b6c76e7","worldId":"worldid_cfbf5baf6ec5dba3","timelineId":"timelineid_fc67e3c3c701016c","spaceId":"beacon.hall","protocolVersion":1,"messageId":"881ae9d8-d9b3-47f7-ae0a-ac4dec61314f","sentAt":"2026-12-02T09:20:45.918Z","projectionRevision":"0","lane":"projection","type":"snapshot","payload":{"...":"..."}}
```

The client applies it and sends `{"protocolVersion":1,"type":"ack","revision":"0","connectionVersion":1}`.
A patch from revision 0 to 25 follows; the client applies it and acknowledges `"25"`. After a
reconnect it resumes with `"lastAppliedRevision":"25"`. The full frames, and a snapshot and patch
with revisions beyond 2^53, are in the fixture and in
[realtime projection](realtime-projection.md#executable-wire-examples).

## Pinned contracts

The sources this specification describes, and a digest of each and of this document's text, are
recorded under `sceneSpecification` in the generated contract inventory,
[`scripts/contracts.generated.json`](../../scripts/contracts.generated.json); no digest is written
here. `pnpm check` fails when one of those sources or this document changes and the inventory is not
regenerated. Update this document for a protocol change, then regenerate the inventory with
`node scripts/contract-drift.mjs . --generate`, which refuses a changed source while this document is
unchanged. That rule is held when the inventory is generated, against the committed inventory:
generation also refuses an inventory that does not parse or has no `sceneSpecification`, so take the
default branch's inventory before regenerating.
