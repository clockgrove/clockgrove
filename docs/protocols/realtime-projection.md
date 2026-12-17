# Realtime scene projection

This is the server-side design behind the [scene protocol specification](scene-protocol.md), which
holds every wire shape a client needs. PostgreSQL and the typed simulation and application paths
keep canonical authority. A decoder checks structure and compatibility, never permission.

## Lanes and identity

| Lane | Carries | Rule |
| --- | --- | --- |
| `projection` | Snapshots and patches | Monotonic, derived from durable state, gaps detectable. |
| `transient` | Cues | May be dropped; never repairs state. |
| `operator` | `connections` | Needs `runtime:world-inspect`, which does not imply `runtime:world-observe`. Never on a public observer stream. |

Private conversations enter no lane. `decodeObserverSceneMessage` rejects operator messages and
`private_caretaker_talk`. `decodeOperatorSceneMessage` accepts only the operator lane and grants no
inspection authority.

The operator `connections` payload lists each socket's `principalId`, `acknowledgedRevision` and
`connectionVersion`, and no audience, credential, provider identity or event data. The SpaceDO
sends one after each fanout turn to sockets whose decided audience includes the operator interest
([server-decided audiences](#server-decided-audiences)).

## Snapshots and ordered patches

- Frames keep the `LivingSpatialFrame` semantics; a renderer never becomes spatial authority.
- The feed carries facts; each client decides how they look. The runtime computes no presentation
  binding, sound, light rig, effect or material. State hashes never depend on presentation. Assets
  are referred to by id only ([asset ids](shared-contracts.md#asset-ids)).
- Movement IDs stay in the runtime. An activity never names its target, which may be hidden.
- A `set_*` list or object operation is sent only when the projection has the field or had it.
- Operations name the public fields they change. No arbitrary JSON extension and no whole entity
  list replacement exists.
- Revisions and simulation times travel as decimal strings so JSON cannot round them.

**Versions.** There is one projection version, 2 (`SCENE_PROJECTION_VERSION`); decoders accept no
other. The version is bumped only for a change an existing field or operation cannot absorb, and
the bump replaces it: before release no prior version is kept (owner decision). Optional fields and
operations are added within the version. A client built before an addition refuses it with a generic decode error, not
`unsupported_projection_version`. That is accepted while Clockgrove runs no production deployment
(owner decision).

## Pure projection convergence

`packages/client/src/convergence.ts` exports `initialConvergence(scope)` and
`reduceProjection(state, action)`. The reducer has no socket, clock or network dependency. It
decodes through `decodeObserverSceneMessage` and applies patches with `applyScenePatch`
(`scene-patch.ts`). Returning a request neither reconnects nor sends a control. The client
transport (`scene-stream.ts`) executes requests.

- **Actions.** `message` (`message`, `intent`), `elapsed` (`intent`) and `reconnect` (`scope`,
  `audienceHash`), each with `elapsedMs` (a monotonic delta) and `budget`.
- **Intent fencing.** Reconnect, a scope change and an audience change increment `state.intent`. An
  action with an older intent changes nothing, so late input from a retired connection is ignored.
- **Errors.** `ContractDecodeError` marks malformed input; `SceneCompatibilityError` an
  unsupported version. Other errors propagate.
- **Budget.** `maxBufferedPatches`, `maxRevisionGap`, `gapTimeoutMs` and `requestTimeoutMs`, with
  no defaults; `SCENE_RECOVERY` holds the client's values.
- **Result.** `{ state, requests }`, new requests only: `snapshot`, `backfill` (adds
  `fromRevision`, `toRevision`) or `reconnect` (an expired snapshot request).

The rules are in [ordering and convergence](scene-protocol.md#ordering-and-convergence). Beyond
them:

- Discarded revisions (a patch before initialization, eviction, same-audience reconnect) are kept
  in one obligation: audience hash and greatest `toRevision`. An older snapshot may initialize
  state but cannot retire the snapshot request until commits reach the obligation.
- A scope or audience change clears the projection, buffer and obligation. Reconnect clears the
  buffer and keeps the projection only for the same scope and audience.
- Property tests check every subset of delivered patches against an independently specified
  committed-prefix hash and the exact outstanding request.

The convergence golden (`packages/client/test/fixtures/convergence-golden.json`) compares the
normalized projection and its hash. Normalization sorts hierarchy, frames, entities and
interactions by ID and object keys alphabetically, and writes bigints as decimal strings.

## Transient cues

Fresh public commits emit [positioned cues](scene-protocol.md#transient-cue).
Movement starts, replans and crossings emit `footstep`, arrivals `animation_transition`,
weather changes `particle`. Optional command `effect` shares its first public subject’s
anchor (actor for surface interactions, first visible entity for weather).
`world.weather.set` reserves its effect for `weather.changed`.
Matching kinds coalesce per event.

Expiry, projection exclusion or mailbox read refusal drops cues.
Cues and public speech carry no repairs.

## Arrival and recovery

The arrival milestones and their progress are in
[arrival milestones](scene-protocol.md#arrival-milestones). `text_ready` means the projection is
usable as text without visual assets or a renderer. Each move between `scene_ready` and
`text_ready` carries the revision of the projection held at that moment.

`resume` declares no projection version, so a patch's `set_compatibility` is how a patch-only
stream reaches an older client. A client keeps reconnecting to an older server (a deployment swap)
until versions agree, so a person never faces a final screen without a control.

## Navigation and interaction boundaries

`ChangeViewedSpace` asks the server to authorize another space's projection. Viewing is separate
from embodiment, actor movement, presence and object transfer. A refusal carries no scope, so it
cannot reveal a hidden destination, and keeps no unauthorized target.

### Viewed spaces and follow decisions

A snapshot's `hierarchy` lists the authority space and every declared region whose frame descends
from a root frame of the space. Membership follows declared frame ancestry, not where entities
stand. A region's parent is its declared `parent`; a root region's parent is the authority space.
A viewed space is the authority space or one of these regions.

`POST /v1/runtime/viewed-space` decides one `ChangeViewedSpace`. The disposition's `scope` is the
current scope for a nested region and the target's scope for another authority space. The server
decides, in order:

1. Without `runtime:world-observe` and `public_scene` on the connection scope: `permission_denied`.
2. A target that is not a nested region is another authority space and needs the same grant on its
   own scope. No grant there (an unknown space or one without membership included):
   `permission_denied`. Granted but not a ready routed space: `unavailable`.
3. No selected entity: `204` with no body.
4. A selected entity the decided audience does not project there: `target_hidden`. Hidden and
   nonexistent entities get the same answer.
5. An entity within the target (the target is the authority space, or the entity's innermost
   containing region is the target or below it): `followed`.
6. Otherwise `stayed_within_space`, with the request's scope.

`permission_denied` and `unavailable` are logged with outcome `refused`, and `permission_denied`
with authorization `denied`. The decision reads canonical state only: it commits no command, moves
no actor and opens or closes no connection. A transport or server failure is not a disposition: the
client keeps the selection. No actor crosses authority spaces yet, so `followed` happens only
across nested regions.

### Interaction cards

The server computes every projected entity's `InteractionSummary` on each scene read, from
canonical components and the reader's current grants and ceiling. Disclosure text is
`INTERACTION_DISCLOSURES[mode]`; denial text is `INTERACTION_DENIAL_REASONS`. Nothing is inferred
from ownership, proximity or selection.

- **Mode.** An entity that declares a Conversation mode (`clockgrove.conversation-mode`) has that
  mode: `cognitive`, `interpreted` or `canonical`. Otherwise actors, plants and resource holders are `reactive`, and other entities
  `inspectable`.
- **Actions.** Every entity has `inspect` and `history` (the entity read). Actors and canonical entities have `why`.
  Only cognitive and interpreted entities offer `talk`, which needs the `conversation` category.
  Death removes `talk` while preserving the declared mode. Resource holders have `influence`, which needs `runtime:world-command`.
- **Audience.** Card authority enters the audience descriptor as `actions: { talk, influence }`,
  only when one is enabled. Readers with different authority never share a frame; a grant change
  forces a snapshot.
- A Why that finds no `routine.selected` on the loaded history page pages back through the entity
  read until it finds one or the history ends.

**Influence and gifts** require `runtime:world-command`. `POST /v1/runtime/influence` proposes
one unit via `resource.offer`. `POST /v1/runtime/gift` builds a one-unit `object.give`.
Gifts require the matching process principal, donor, recipient and kind. Both holders must be uncontained in the requested space.
Even rejections identify the recipient. Neither broadcasts speech.

- The server seals principal, membership and persona. Command IDs use
  `<operation>:<principal>:<intentId>` with `%` and `:` escaped as `%25` and `%3A` in each ID.
  Above 256 bytes including `:event:9007199254740991`, use
  `<operation>:sha256-<hex digest of the escaped command ID>`.
- Rejections carry the denial reason or kernel refusal (`code at path`).
- Retrying reuses recorded `issuedAt`, request IDs and epochs to replay the receipt.
  Changed retries require authorization before `409 command_id_reused`.

**Talk and Say** are separate commands with separate receipts. `POST /v1/runtime/talk` appends
private Talk to a durable conversation session and never reaches the scene
([private conversations](conversations.md)). `POST /v1/runtime/say` is explicit public speech: the
addressed actor speaks a fixed scripted line, attributed to the caller who made it speak. Only the
caller receives the `PublicSpeech` receipt (owner decision). Only explicit public speech enters
the card's spatial speech region.

## Audience and privacy

A public projection excludes private cognition, raw event payloads, hidden entities, secrets,
grants irrelevant to the caller and provider IDs. Public encoding rebuilds the declared vocabulary,
and observer decoding rejects extra fields.

`SceneProjection.privateCognition` is the only field that differs by privacy. It is present only
when the decided audience allows `private_cognition`, and lists the projected actors' canonical
scripted beliefs and memories ordered by `ref`. An audience without that category never receives
the key.

## Compatibility with existing surfaces

The diagnostic `DiagnosticSceneProjection` and `ProjectionMessage`, and the HTTP `LivingScene`
([living-yard observation](living-yard-observation.md)), are separate contracts that the scene
reducer does not change.

`pnpm check` pins the scene vocabulary: `scripts/contract-vocabulary.mjs` compares a digest of the
`scene-*.ts` declarations with `successorVocabulary` in `scripts/contracts.generated.json`, and
refuses module augmentation and namespaces in contract files.

## Executable wire examples

`packages/contracts/test/scene-wire.test.ts` decodes these through `decodeObserverSceneMessage`
and checks that `encodeObserverSceneMessage` gives the same bytes as the committed goldens, values
beyond 2^53 included. The patch starts at the snapshot revision.

```json
{"tenantId":"tenant-scene","worldId":"world-hall","timelineId":"timeline-main","spaceId":"hall","protocolVersion":1,"messageId":"message-snapshot","sentAt":"2026-10-30T22:00:00Z","traceparent":"00-00000000000000000000000000000001-0000000000000001-01","projectionRevision":"9007199254740993","lane":"projection","type":"snapshot","payload":{"tenantId":"tenant-scene","worldId":"world-hall","timelineId":"timeline-main","spaceId":"hall","privacyClass":"public_scene","compatibility":{"projectionVersion":2,"clientVersion":1},"revision":"9007199254740993","simulationTime":"9007199254740995","weather":{"rainIntensity":6000},"hierarchy":[{"spaceId":"hall","label":"Hall"},{"spaceId":"den","label":"Den","parentSpaceId":"hall"}],"frames":[{"frameId":"hall-frame","version":1,"dimensions":2,"unit":{"name":"millimetre","fractionalDigits":0},"axes":{"axes":[{"name":"x","positiveDirection":"east"},{"name":"y","positiveDirection":"north"}]},"origin":["0","0"],"gravity":{"kind":"constant-vector","vector":["0","-9800"]}}],"entities":[{"objectId":"keeper","archetypeId":"resident","pose":{"frameId":"hall-frame","frameVersion":1,"coordinates":["-9007199254740993","2"]},"presentation":{"kind":"placeholder","label":"Keeper"}}],"interactions":[{"entityId":"keeper","mode":"cognitive","actions":[{"kind":"inspect","availability":"enabled"},{"kind":"history","availability":"enabled"},{"kind":"why","availability":"enabled"},{"kind":"talk","availability":"enabled"}]}],"feedCursor":"feed-7","audienceHash":"audience-hall-observer","pack":{"id":"clockgrove.fixture-hall","version":"1.0.0"},"routes":[{"frameId":"hall-frame","frameVersion":1,"from":["2","4"],"to":["6","6"]}],"activities":[{"objectId":"keeper","action":"rest","atTarget":true}]}}
```

```json
{"tenantId":"tenant-scene","worldId":"world-hall","timelineId":"timeline-main","spaceId":"hall","protocolVersion":1,"messageId":"message-patch","sentAt":"2026-10-30T22:00:00Z","traceparent":"00-00000000000000000000000000000001-0000000000000001-01","projectionRevision":"9007199254740994","lane":"projection","type":"patch","payload":{"fromRevision":"9007199254740993","toRevision":"9007199254740994","operations":[{"op":"upsert_entity","entity":{"objectId":"keeper","archetypeId":"resident","pose":{"frameId":"hall-frame","frameVersion":1,"coordinates":["-9007199254740993","2"]},"presentation":{"kind":"placeholder","label":"Keeper"}}},{"op":"remove_entity","objectId":"leaf"},{"op":"upsert_frame","frame":{"frameId":"hall-frame","version":1,"dimensions":2,"unit":{"name":"millimetre","fractionalDigits":0},"axes":{"axes":[{"name":"x","positiveDirection":"east"},{"name":"y","positiveDirection":"north"}]},"origin":["0","0"],"gravity":{"kind":"constant-vector","vector":["0","-9800"]}}},{"op":"remove_frame","frameId":"old-frame"},{"op":"set_clock","simulationTime":"9007199254740997"},{"op":"set_weather","weather":{"rainIntensity":7000}},{"op":"upsert_space","space":{"spaceId":"porch","label":"Porch","parentSpaceId":"hall"}},{"op":"remove_space","spaceId":"shed"},{"op":"upsert_interaction","interaction":{"entityId":"keeper","mode":"cognitive","actions":[{"kind":"inspect","availability":"enabled"},{"kind":"history","availability":"enabled"},{"kind":"why","availability":"enabled"},{"kind":"talk","availability":"enabled"}]}},{"op":"remove_interaction","objectId":"leaf"},{"op":"set_pack","pack":{"id":"clockgrove.fixture-hall","version":"1.0.0"}},{"op":"set_routes","routes":[{"frameId":"hall-frame","frameVersion":1,"from":["2","4"],"to":["6","6"]}]},{"op":"set_activities","activities":[{"objectId":"keeper","action":"rest","atTarget":true}]},{"op":"set_feed_cursor","feedCursor":"feed-8"},{"op":"set_compatibility","compatibility":{"projectionVersion":2,"clientVersion":1}}],"sourceEventIds":["event-rain","event-rest"],"audienceHash":"audience-hall-observer"}}
```

## Authorized scene connection transport

Client-facing rules are in [connecting](scene-protocol.md#connecting). Server side:

- Each upgrade verifies the ticket's signature, expiry and exact scope, resolves the opaque
  principal, and requires `runtime:world-observe` in the exact world, timeline and space plus
  `public_scene`. The requested scope confers nothing.
- An inspect-only principal gets `403 authorization_refused`; an operator needs both grants to
  observe and inspect. Neither grant allows mutation; operator actions need
  `runtime:world-operate`.
- A stream lives no longer than its token: once the token has expired, the next delivery is
  replaced by `disconnect/authentication_expired`.
- The Worker forwards an internal assertion binding principal, audience scope, protocol and
  authority epoch, signed with a domain-separated HMAC of the runtime secret. It expires after 30 s
  (`SCENE_JOIN_LIFETIME_MS`, decision: one forwarding hop, bounded replay).
- The SpaceDO checks expiry, signature, route, protocol and the current authority epoch. The
  authority epoch is the routing epoch, never the clock owner generation.
- Admission takes one `OwnerMailbox` entry under `SPACE_MAILBOX_BOUNDS`; a full mailbox refuses the
  upgrade. `SCENE_SOCKET_BOUNDS` (`scene-delivery.ts`) caps a SpaceDO at 256 resident sockets and a
  principal at 4; beyond either is `503 scene_connections_full` with the mailbox's `retry-after`.

Accepted sockets use `acceptWebSocket`, the hibernation API. The attachment
(`SceneConnectionAttachment`) holds `principalId`, `audience`, `acknowledgedRevision` (`null`
before the first ack) and `connectionVersion`, and optionally `acknowledgedAudienceHash`,
`perceptionCursor`, `stalledSince`, the caller's `callerKind` and `authentication`, and `talkRefused`. `audience` is the
scope with `privacyClass: "public_scene"` and the requested `interest`. It holds no credential,
provider identity, join assertion or execution context, and is not world state.

## Connection controls

`scene-connection.ts` defines the controls separately from `SceneEnvelope`, `SceneProjection` and
`ScenePatch` ([server controls](scene-protocol.md#server-controls),
[client controls](scene-protocol.md#client-controls)). `resume` is a recovery hint, never an
acknowledgement. `ack` means the client applied that revision on that connection version; admission
alone delivers nothing, so it cannot be acknowledged. Notices carry typed reasons, never exception
details. Revisions are bigints in memory and decimal strings on the wire.

The acknowledged cursor and outstanding-frame debt determine whether `resume` yields history or
a snapshot. The client commits reducer output before notifying subscribers. Retiring a socket cancels its timers and detaches its callbacks; its successor waits
for the close.

### Persona feed

After resume the server scans from the current head or the supplied `lastPerceptionCursor`.
It resolves observations against the public journal at the connection's authorized cut, using
the persona's visitor transitions or the caretaker's viewed space. A projection can be shared
across equal audiences. Each socket's feed position and persona stay separate. A changed
audience starts again at the current head. A `describe_space` read rechecks membership and
returns the anchor's public description without advancing either stream.

The socket attachment retains the last scanned position through hibernation. On a new connection,
the SDK supplies its last accepted perception cursor. The server checks its scope and reads
at most the latest 128 source events, sending `perception_gap` when the requested history
is truncated. This bound allows twice the projection patch window while keeping replay finite.
A `perception_ack` clears delivered records through that cursor. At most one recovery window
of 128 unacknowledged records can be outstanding before backpressure forces a reconnect.
Transient cues apply only to live delivery and retain their expiration.

## Bounded native delivery and recovery

**Authority per read.** Before each projection, the SpaceDO resolves the attachment's principal
against current world participation, `runtime:world-observe` and `public_scene`. An attachment
cannot keep a revoked grant. The stream reuses the authorized HTTP living-scene field mapping; raw
owner documents and event payloads never reach the wire.

**Resume.** A fresh upgrade gets no projection until a compatible `resume`. The stored
acknowledgement takes precedence over the client’s hint. A verified contiguous
journal range becomes one ordered patch spanning it. Recovery reads at most 64 event revisions
(decision: a conservative history count, not a measured network capacity). A missing range,
excessive lag, an unknown or topology-changing event or an unusable cursor falls back to an
authorized snapshot. Only sequence gaps count as recovery misses; corrupt hashes and other journal
integrity failures are internal failures.

**Baseline.** Each connection keeps one authorized projection baseline in memory. Live delivery
diffs it against the current projection, even past the recovery budget; such a patch has empty
`sourceEventIds`.

**Ledger.** Each connection's in-memory ledger accepts an ack only for a delivered endpoint revision
on its connection version. Duplicate, stale, impossible and obsolete-version acks never advance the
stored cursor. Replacing a delivery intent fences its results, errors and cleanup.

**Memory loss.** SpaceDO rebuilds delivery from the attachment and PostgreSQL without cached
patches. Sockets resume from acknowledged revisions or receive `recovery/runtime_restarted`.
Late acks must match the stored connection version and advance the cursor at most to PostgreSQL's
revision. Only the first restores a ledger, so multiple outstanding frames may require reconnection.
Sockets closed by this incarnation stay closed.

**Bounds.** `SCENE_DELIVERY_BOUNDS` allows four unacknowledged projection frames per socket (the
four-command `OWNER_ACTIVATION_BUDGET` window) and `stalledMs` 30 s.

- The 30 s is a decision: the client's own wait for progress (`SCENE_RECOVERY.requestTimeoutMs`).
- The wait starts when a publication turn first finds the ledger full, stored as `stalledSince`
  so it survives hibernation. Any ack on the current connection version clears it. Resumes carry
  the debt and the stall across connection versions.
- The first publication turn or resume 30 s later with no ack sends `recovery/backpressure` and
  closes with 1013, full ledger or not.
- A full ledger coalesces new changes into one dirty flag; the next ack reads the latest
  projection. No frame queue exists, so a burst never closes a client that still acknowledges.
- A delivery read the owner mailbox refuses (`owner_mailbox_full`, `_expired`, `_timeout`) also
  ends with `recovery/backpressure` and 1013, never `internal_error`.
- Recovery and disconnect notices bypass the coalesced projection lane.
- Each read checks the routing epoch against admission (first read after memory loss).
  A change sends `disconnect/stale_authority_epoch` and closes with 1008.

**Fanout.** One coalescing fanout task per owner serves its sockets.

- Each turn checks authority separately per principal and requested audience.
- Sockets with the same decided audience share one PostgreSQL read per cursor. Equal frames (same
  audience hash, revision, base revision and source events) are encoded once and sent as identical
  bytes, `messageId` included. A client is never sent a superset to filter.
- A fanout failure never rolls back a command.
- Ledgers, indexes, interest maps, projections and recent patches are memory only.

Local and [staging](../runbooks/development.md#wave-5-on-staging) probes (issue 1344) use text controls.
`wave5:open` reports the acknowledged native socket tag and revision. After idle, `wave5:save`
and, after redeploy, `wave5:verify` resume that socket without hints. Staging requires fresh
incarnations, connection version one, matching projections and a Worker version change
only on redeploy. Recovery awaits hosted evidence.

### Server-decided audiences

Each read decides the audience from the principal's current membership before building the
projection. The attachment holds only what was requested, so a lost grant or category applies at
the next read. `decideSceneAudience` (`apps/runtime/src/scene-audience.ts`) calls the kernel
perception resolver ([audiences](../../packages/kernel/docs/perception.md)) once through its
`viewer` path:

| Viewer | Subscribed | Access |
| --- | --- | --- |
| `viewer:space` | always | `reduce` without `private_cognition` |
| `viewer:selection` | `selection` requested | |
| `viewer:conversation` | `conversation=true` | `deny` without `conversation` |
| `viewer:operator` | `operator=true` | `deny` without `runtime:world-inspect` |

The decision event is synthetic and never recorded: a `system`-modality `object.created`
observation, at the read revision, of the selection or else the space's first entity by id. A space
with no entity observes the world's first entity. A selection that is not an entity of the space is
dropped. A resolver refusal, or a world with no entity, fails closed to the public scene with no
interest. The viewer reasons stay on the read result as the decision record. Operator
`connections` reach a socket only when its audience was decided with the operator interest in the
same fanout turn.

The decided descriptor is `{ scope, privacyCategories, interest }`: `public_scene`, plus
`private_cognition` for a `full` space viewer and `conversation` for an included conversation
viewer, and the included interests. The audience hash is the SHA-256 of its canonical bytes and
excludes the principal.

A changed hash between two frames of a connection always sends `recovery/snapshot_required` and a
snapshot, never a patch over the old audience's state. A resume after such a change also snapshots.
After memory loss the attachment's `acknowledgedAudienceHash` stands in for the lost ledger, so a
change during eviction still forces the snapshot. A restored attachment without one patches, and
the client's reset on a changed hash fences it.
