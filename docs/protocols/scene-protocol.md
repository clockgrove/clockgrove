# Scene protocol specification

This document specifies the wire protocol between a Clockgrove world and a client. A client in any
engine (Godot, Unity, a native app) can be built from it without reading TypeScript. It covers the
scene socket, every message a world sends on it, every command a client sends on it, the HTTP
commands a scene client uses, and every refusal.

The design record behind these rules is [realtime projection](realtime-projection.md). The
TypeScript client that implements this document is [`@clockgrove/client`](../../packages/client/README.md).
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
| Asset manifest version | `2` | `compatibility.assetManifestVersion`; the client's `resume`. |
| Client version | `1` | `compatibility.clientVersion`. |
| Material version | `2` | A presentation binding's `material.materialVersion`. |

A decoder accepts projection version 2 and the one prior version 1. A version-1 projection carries
none of `effects`, `lighting`, `movements`, `surfaces` and `audio`, and a version-1 patch carries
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
| `unsupported_asset_manifest_version` | An `assetManifestVersion` (or an asset manifest's `version`) is not 2. |
| `unsupported_client_version` | A `clientVersion` is not 1. |
| `unsupported_material_version` | A `materialVersion` is not 2. |

What a client does with each code is in [Reconnect and recovery](#reconnect-and-recovery).

## Connecting

Open a WebSocket (use `wss` for an `https` origin):

```
GET /v1/projection?tenantId=<id>&worldId=<id>&timelineId=<id>&spaceId=<id>
Sec-WebSocket-Protocol: clockgrove.scene.v1, clockgrove.bearer.<credential>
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
`clockgrove.bearer.<credential>`, where `<credential>` is the session's bearer token. The
credential never goes in the URL, an `Authorization` header or a cookie on this route. The server
selects `clockgrove.scene.v1`. If the selected subprotocol is anything else, close the socket and
treat the world as unavailable.

The upgrade needs the `runtime:world-observe` grant in the exact scope and a `public_scene` privacy
allowance. The refusals of the upgrade are listed in [Refusals and errors](#refusals-and-errors).

After the socket opens, the server sends nothing until the client sends `resume`.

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
| `compatibility` | object | `{projectionVersion, assetManifestVersion, clientVersion}`, see [Versions](#versions-and-compatibility). |
| `revision` | revision | The projection revision. |
| `simulationTime` | simulation time | The world clock at this revision. |
| `weather` | object | `{rainIntensity}`: rain in basis points, 0 to 10000. |
| `hierarchy` | array | Visible spaces, below. |
| `frames` | array | Spatial frames, below. |
| `entities` | array | Projected entities, below. |
| `presentationBindings` | array | How to draw entities, below. |
| `interactions` | array | Each entity's interaction card, below. |
| `feedCursor` | string | The material-feed position this projection reflects. Opaque. |
| `audienceHash` | string | Identifies the server's audience decision. Opaque; it grants nothing. |
| `privateCognition` | array | Optional. Present only when the audience allows `private_cognition`. |
| `effects` | array | Optional, version 2. Placed presentation effects. |
| `lighting` | object | Optional, version 2. Light rig parameters. |
| `movements` | array | Optional, version 2. Movement records. |
| `surfaces` | object | Optional, version 2. Graded surface zones. |
| `audio` | object | Optional, version 2. Soundtrack and sound cues. |

A snapshot is consistent. Frame IDs are distinct, entity IDs are distinct, and each entity's pose
names a supplied frame at its version with one coordinate per dimension. Each presentation
binding, interaction, movement, private cognition actor, sound cue, object-hosted surface zone and
named mark actor refers to a projected entity, never a hidden one, and each binding, interaction
and movement names a distinct entity.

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

### Presentation bindings

| Field | Type | Meaning |
| --- | --- | --- |
| `objectId` | ID | The bound entity. |
| `assetId` | string | The asset to draw. |
| `animationFamily` | string | The animation strip to play, for example `idle`, `walk`, `sniff`, `eat`, `shelter`. |
| `accessibilityLabel` | string | Text for screen readers and the text scene. |
| `material` | object | Optional. Lit material delivery, below. |
| `sway` | `true` | Optional. Present only as `true`: the object sways in the wind. Absent, it stands still. |

A material delivery is `{materialVersion: 2, renditions}`. `renditions` lists densities `1`, `2`
and optionally `4`, in that order. Each rendition is `{density, channels}`. `channels` maps a
channel name to a texture. The names are `albedo` (always present), `normal`, `height`,
`emissive`, `roughness`, `wetness`, `wind`, `flow`, `ao` and `translucency`; any other name is
refused:

| Field | Type | Meaning |
| --- | --- | --- |
| `image` | object | `{sha256, width, height, bytes}` of the PNG: content hash, pixel size, byte size, all positive. |
| `compressed` | object | `{sha256, format: "ktx2-uastc", bytes}` of the KTX2 (Basis Universal UASTC) file. |
| `frames` | array | `{x, y, width, height, atlasId?}` pixel rectangles, one per animation frame. |
| `encoding` | string | Optional. `srgb` or `linear`. |
| `pages` | array | Optional. `{atlasId, image, compressed}` atlas pages; `atlasId` matches `[a-z0-9-]+`. A frame's `atlasId` names its page. |

Every frame lies within its image or page. All channels of all renditions have the same frame
count; a rendition's frames are the density-1 frames scaled by `density`.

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
`conversation_not_permitted` ("Your privacy ceiling does not allow conversation.").

### Private cognition

Each entry is `{ref, kind, actorId, targetObjectId, value}`: a distinct reference string, `belief`
or `memory`, the projected actor that holds it, the object it is about, and an integer value. It
is present only for an audience allowed `private_cognition`.

### Effects

Each effect is `{role, assetId, animationFamily, pose}`. `role` is `puddle`, `lantern` or `window`.
An effect says where it may show, not whether: show puddles while it rains (`rainIntensity > 0`)
and lanterns and windows at night by the projected clock.

### Lighting

| Field | Type | Meaning |
| --- | --- | --- |
| `directional` | array | `{kind, direction, colour, intensity}`. `kind` is `sun` or `moon`; `direction` is three numbers, each −1 to 1, of unit length within 10^-6; `intensity` is a finite non-negative number. |
| `placed` | array | `{kind, pose, colour, intensity, rangeMetres}`. `kind` is `lantern` or `window`; `rangeMetres` is the light's reach in metres. |
| `weatherIntensity` | number | 0 to 1: rain strength (`rainIntensity / 10000`). |
| `gradingKey` | string | The colour grade to use. The runtime sends `day`, `overcast`, `dawn`, `dusk` or `night`. |
| `environment` | object | Optional. `{daylight, ambientColour, ambientIntensity, backgroundColour, fogColour, gradeColour}`; `daylight` is 0 (night) to 1 (day), `ambientIntensity` a non-negative number, the rest colours. |

Lighting is derived from the clock, weather and effects. A projection without it means the client
uses its own default light rig.

### Movements

Each record is `{objectId, startedAt, endedAt?}` in simulation time. `startedAt` is when the
entity's current route segment started; `endedAt` is present once the movement completed or was
interrupted. Draw a pose change as a walk when the entity's movement is active or changed between
two projections; draw any other pose change as a cut.

### Surfaces

`surfaces` is `{decals, zones}`. `decals` is `{low, medium, high}`: the most close-range mark decals
to draw at each quality tier, integers 0 to 256. Each zone, distinct by `zoneId`:

| Field | Type | Meaning |
| --- | --- | --- |
| `zoneId`, `label` | string | Identity and display label, trimmed and non-empty. |
| `host` | object | `{kind: "object", objectId}`, or `{kind: "region", regionId, frameId, frameVersion, min, max}` where `min` and `max` are two signed decimals each, the rectangle's corners in that frame. |
| `channels` | array | `{channel, value, max, bands}`: the settled level `value` (0 to `max`, `max` 1 to 1000000) and the names of the current bands. |
| `treatments` | array | `{channel, band, tiers}`; `tiers` is `{low, medium, high}`, each `{tint, opacity, marks}`: a colour, 0 to 1, and whether marks show as decals. |
| `marks` | array | Recent marks, oldest first: `{actorId, at, intensity, point}`. `actorId` is a projected entity or `null`; `at` is simulation time; `intensity` is 1 to 10000; `point` is `{u, v}`, each 0 to 10000, a position on the zone in ten-thousandths. |
| `sentence` | string or `null` | The text-scene sentence, `null` when no current band has a treatment. |

See [surface treatments](world-presentation.md#surface-treatments-267).

### Audio

`audio` is `{soundtrack?, cues}`. `soundtrack` is `{assetId}`. Each cue, at most one per actor and
event:

| Field | Type | Meaning |
| --- | --- | --- |
| `objectId` | ID | The projected actor. |
| `event` | string | The pack's event name, for example `move` or `arrive`. |
| `assetId` or `variantSet` | string | Exactly one: a clip, or a set of variants to pick from. |
| `priority` | integer | Non-negative. Over a sound budget, drop the lowest first. |
| `since` | simulation time | When the trigger began. The sound plays at `since`. |
| `everyMs` | integer | Optional, at least 1. Repeat every `everyMs` simulated milliseconds from `since`. |
| `until` | simulation time | Optional, not before `since`. A repeating cue stops before it. |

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
| `upsert_presentation` | `binding` | Add or replace the binding for `binding.objectId`. |
| `remove_presentation` | `objectId` | Remove the binding. |
| `upsert_interaction` | `interaction` | Add or replace the interaction for `interaction.entityId`. |
| `remove_interaction` | `objectId` | Remove the interaction for that entity. |
| `set_feed_cursor` | `feedCursor` | Replace `feedCursor`. |
| `set_compatibility` | `compatibility` | Replace `compatibility`. It also declares the versions the patch was built for. |
| `set_private_cognition` | `entries` | Replace the whole `privateCognition` list. |
| `set_effects` | `effects` | Replace the whole `effects` list. Version 2. |
| `set_movements` | `movements` | Replace the whole `movements` list. Version 2. |
| `set_surfaces` | `surfaces` (object or `null`) | Replace `surfaces`; `null` removes it. Version 2. |
| `set_audio` | `audio` (object or `null`) | Replace `audio`; `null` removes it. Version 2. |
| `set_lighting` | `lighting` (object or `null`) | Replace `lighting`; `null` removes it. Version 2. |

Any other `op` is a decode error. A patch whose `set_compatibility` declares projection version 1
must not carry a version-2 operation. The decoder checks every `set_compatibility` version before
the shape of the patch, so a newer patch gets its stable compatibility code.

Apply a patch to a copy of the projection, never in place. After the operations, set `revision` to
`toRevision`, then clean up references to removed entities:

- drop private cognition entries, movements and sound cues of an entity no longer projected, and
  drop `movements` entirely if it becomes empty;
- drop a surface zone whose host object is no longer projected;
- set a mark's `actorId` to `null` when its actor is no longer projected. If that actor left the
  zone's newest mark, remove the closing clause `; most recently by <label>.` from the zone's
  sentence and end it with `.`, where `<label>` was the actor's binding `accessibilityLabel`, else
  its entity `presentation.label`, else its ID.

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
| `expiresAt` | timestamp | Later than the envelope's `sentAt`. Do not show the cue after it. |
| `dedupeKey` | string | Show at most one cue per key. |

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
| `asset_manifest_changed` | The client's asset manifest version is not the server's. | Stop; the client must be updated. |
| `backpressure` | The client stopped acknowledging for 30 s, or the server's mailbox refused a read. The socket then closes with code 1013. | Reconnect with backoff. |
| `runtime_restarted` | The server lost its memory and does not know what it sent. | Reconnect with backoff. |

A `disconnect` precedes a close:

| Reason | Close code | Meaning | Client action |
| --- | --- | --- | --- |
| `malformed_control` | 1008 | The client sent a control that does not decode. | Stop; this is a client bug. |
| `unsupported_protocol` | 1008 | The client's control has another protocol version. | Stop; the client must be updated. |
| `unauthorized` | 1008 | The principal lost the observe grant or `public_scene`. | Stop and report authorization lost; sign in again. |
| `stale_authority_epoch` | 1008 | The space moved to another owner. | Reconnect with backoff. |
| `surface_decal_budget_exceeded` | 1011 | The installed pack's marks do not fit its decal budget. | Stop; the world is misconfigured. |
| `internal_error` | 1011 | The server failed. | Stop; offer a manual retry. |

## Client controls

The client sends two controls on the socket. Each has `protocolVersion: 1`.

`resume` asks the server to start or restart delivery:

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string | `resume`. |
| `lastAppliedRevision` | revision or `null` | The last revision the client applied, or `null` to ask for a snapshot. A hint: the server may answer with patches from its stored cursor, or with a snapshot. |
| `assetManifestVersion` | integer | `2`. Another value is answered with `recovery/asset_manifest_changed`. |

`ack` reports an applied revision:

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string | `ack`. |
| `revision` | revision | A revision the client committed, which was the `projectionRevision` of a snapshot or patch delivered on this connection version. |
| `connectionVersion` | integer | The connection version it was delivered in. |

The **connection version** starts at 0 on a new socket. Increment it before each `resume`, so the
first `resume` opens version 1. Forget the delivered revisions of the previous version when you
send a `resume`. Remember the last four delivered `projectionRevision` values of the current
version. After committing a revision that is among them and not yet acknowledged, send `ack` for it
and forget the delivered revisions up to it. Sending a frame never counts as acknowledging it. The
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

For each projection message:

1. Decode it strictly. A scope other than the socket's is a broken stream.
2. If its `audienceHash` differs from the committed one, discard the projection and the buffer and
   request a snapshot. Nothing from the old audience may survive.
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

Reconnect after: a socket close or error; `recovery/revision_unavailable`, `backpressure` or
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
| `unavailable` | Final. The reconnect attempts ran out, the socket could not be opened, the server selected another subprotocol, a non-reconnecting `disconnect` or `recovery/asset_manifest_changed` arrived, or a frame was a broken stream. The scene is discarded. |
| `authorization_lost` | Final. `disconnect/unauthorized` arrived. The scene is discarded. |
| A compatibility code | Final, for a newer server or any code without the older-server direction ([Versions](#versions-and-compatibility)). The scene is discarded. |

A status is reported each time it changes, and again with each newly committed projection. Each
`recovering` is reported, even when the status was already `recovering`.

## HTTP commands

Every HTTP call is a `POST` to the world's origin with these headers, and is never cached:

```
authorization: Bearer <credential>
content-type: application/json
```

An error answer is a JSON object `{"error": "<code>", ...}`. A transport failure, a 5xx or an
answer that does not decode means the server decided nothing.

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
| `audience` | object | Optional. `{resolverVersion, observers}`; each observer is `{observerId, reason, detailLevel}`. |

Nothing is stored and no other observer receives the speech.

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
| Upgrade | `400 invalid_scene_scope` | Bad or repeated query parameter. | Fix the URL. Do not retry. |
| Upgrade | `401 authentication_refused` | Missing, empty or invalid bearer subprotocol. | Sign in again. |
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
| Command | `401 authentication_refused` | The credential is invalid or expired. | Sign in again. |
| Command | `403 authorization_refused` | No grant for this command (Say also needs a world persona). | Show the refusal. |
| Command | `403 channel_identity_unverified` | A Say through an unverified channel identity. | Show the refusal. |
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
| `text_ready` | `scope`, `projectionRevision`, `terminal: true`, `reason` | 6 |

`text_ready` means the scene is usable as text because `assets_unavailable` or
`renderer_unavailable`. After arriving, only the renderer moves a client between `scene_ready` and
`text_ready`.

## Example

A recorded session (`connected` in the fixture), shortened. The client sends:

```json
{"protocolVersion":1,"type":"resume","lastAppliedRevision":null,"assetManifestVersion":2}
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

The check `node scripts/check-scene-spec.mjs` fails when one of these sources changes and this table
does not. Update the document for the change, then regenerate the table with
`node scripts/check-scene-spec.mjs . --generate`.

| Source | Digest |
| --- | --- |
| `packages/contracts/src/scene-protocol.ts` | `58365389dc9cc97c1436a43c21fb322f2f57cb679fe60299e5691aaa68f2afb7` |
| `packages/contracts/src/scene-connection.ts` | `f87c4c2456989a93872e35c3de3aed7887830b60c393e43d006927df9ea00206` |
| `packages/contracts/src/scene-interactions.ts` | `15d4bb58c8347916087293a2e868decdbab34ce4335893067679df5aedf08603` |
| `packages/contracts/src/scene-arrival.ts` | `d7a8b2ac7b624603d7f05813501bc530e5310384facf01a555372e87138eb83f` |
| `packages/contracts/src/scene-surfaces.ts` | `08ed3dac5f816bce20c8b9ca40fb41cfac01308dcc24ebedb943b5b025d06932` |
| `packages/contracts/src/browser-protocol.ts` | `1b0a727b6cdc2f497e20d13f982ece62b5e6621f1643e7388449e56903fa089f` |
| `packages/contracts/src/material.ts` | `2840d7a6d9b4f5b09fd55d6ca7f06f6a06fdbf78260e9cc825b69dd3dab3cab6` |
| `packages/contracts/src/spatial-units.ts` | `09b7b35d8f9524b55be43f301d23500b3107dfe21bd0b76321b0e4bef2016248` |
| `packages/client/src/scene-stream.ts` | `5d32951495428c3a2d6486f1f509b162091fa3bbf7d0596bdb5d22a682c59636` |
| `packages/client/src/world-client.ts` | `3cc215c25d54a79b642c1d529074777e5932a27ad2837fe154a2b4e7fde3f577` |
