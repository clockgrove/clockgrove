# World observation

The observation vocabulary is version 1. Reads take `ObservationRequest`, exactly `version` and the
`BrowserScope` (`tenantId`, `worldId`, `timelineId`, `spaceId`). The runtime resolves authentication
and scoped authorization. No read grants command authority. The diagnostic socket protocol
(`ProjectionMessage`) is separate.

| Grant | Authorizes |
| --- | --- |
| `runtime:world-observe` | Every read in this document except the causal chain, runtime state and journal |
| `runtime:world-inspect` | Operator inspection: causal chain, runtime state, journal. Does not imply observation. |
| `runtime:world-operate` | Operator mutations such as publication repair and message replay |

## The living scene

`LivingScene` has exactly `version`, scope, `privacyClass: "public_scene"`, `revision`,
`simulationTime`, `weather`, `frames` and `entities`.

- Revision, simulation time and coordinates are canonical decimal strings.
- `weather` exposes only `rainIntensity`, in basis points.
- Each entity has `objectId`, `archetypeId`, a pose (frame, frame version, coordinates) and a
  placeholder presentation (`kind: "placeholder"`, `label`).
- A frame holds dimensions, unit, ordered axes, origin, gravity and an optional parent transform.
- No trusted context, grant, private state or component payload appears, whatever the ceiling.

`decodeObservationRequest` and `decodeLivingScene` reject unknown fields, unsupported versions,
non-public classes, ambiguous decimals, duplicate IDs and poses that do not match their frame.

## Observer world directory

`POST /v1/runtime/world-directory` lists the spaces the caller may observe. The body is exactly
`{"version":1}` (`WorldDirectoryRequest`) and names no scope. The Worker authenticates the bearer
session first (`TrustedRuntimeRequestAuthenticator.authenticatePrincipal`), without reading the body.

The world reader calls `clockgrove.observable_world_scopes`: per space of a `ready` world, the
caller's unrevoked, committed `runtime:world-observe` membership on its oldest such live timeline.

`WorldDirectory` is `{ version: 1, entries }`. Each entry has the four scope IDs, `worldLabel` and
`spaceLabel`; each label is currently its ID. Entries are in byte order of tenant, world, timeline
and space, one per space. An empty list means nothing is observable. `decodeWorldDirectory` and
`decodeWorldDirectoryRequest` reject unknown and missing fields; the former, a `duplicate space`.

| Status | Code | When |
| --- | --- | --- |
| 401 | `authentication_refused` | Missing, malformed or invalid credential, or unmapped identity; decided before the body is read |
| 400 | `invalid_inspection_request` | Any other body |
| 503 | `inspector_unavailable` | Directory or database unavailable |
| 500 | `inspection_failed` | Otherwise |

A refusal carries only its code. Each response is logged as `scene_observation_answered`.

## World readiness

`POST /v1/runtime/world-readiness` says whether an observable world is ready, provisioning or failed.
The body is `ObservationRequest`; the Worker authenticates first. The world reader calls
`clockgrove.observable_world_readiness`, keyed on `app.principal_id`. It answers only when that
principal holds an unrevoked, committed membership for exactly that scope with the observe grant:

| World | Answer |
| --- | --- |
| Lifecycle `ready` | 200 `{"version":1,"readiness":"ready"}` |
| Latest `clockgrove_birth.provisioning_cases` row (by `updated_at`, then `case_id`) `failed` | 409 `{"error":"world_not_ready","readiness":"failed"}` |
| Otherwise | 409 `{"error":"world_not_ready","readiness":"provisioning"}` |
| Archived, missing or not observable | 403 `authorization_refused`, no readiness disclosed |

Other refusals are the directory's. `decodeWorldReadiness` rejects unknown and missing fields. The
read writes nothing and never restarts provisioning. A client re-reads a provisioning world every
2,000 ms.

## Observer clock and material feed

`POST /v1/runtime/world-status` answers the space's clock and recent material events. It takes
`ObservationRequest` with the scene read's authority: the bearer session, `runtime:world-observe` for
exactly that scope and a ceiling including `public_scene`, narrowed to `public_scene`.

Codes: 401 `authentication_refused`, 403 `authorization_refused`, 400 `invalid_inspection_request`,
409 `world_not_ready`, 503 `inspector_unavailable`, 500 `inspection_failed`. The read mutates
nothing.

`WorldStatus` has exactly `version`, scope, `privacyClass: "public_scene"`, `revision`, `clock`,
`feed`, and `mode` (`{mode, reason}`) only when the space is not `active`
([world modes](usage.md#world-modes)). `decodeWorldStatus` rejects unknown and missing fields;
`encodeWorldStatus` writes it.

`WorldClock`, from PostgreSQL:

| Field | Value |
| --- | --- |
| `simulationTime` | The partition's simulation time in ms, decimal string |
| `runState` | `running` or `paused`, from the timeline clock policy |
| `speed` | Simulation ms per wall ms |
| `dayLengthMs` | The pack's environment-policy day length |
| `day` | floor(simulationTime / dayLengthMs) + 1 |
| `timeOfDayMs` | simulationTime mod dayLengthMs |

Without a pack day length the three day fields are null. The decoder refuses a `day` or
`timeOfDayMs` that does not follow, so clients never compute a calendar.

`feed` ranks the space's material events by the installed `clockgrove.materiality-policy`.
Without that optional policy, all weights are zero and ordering is newest first. Ranking is
model-free and deterministic: descending exact weighted score, then descending partition sequence,
then event ID in byte order. Each `WorldFeedItem` has:

- `id`: the newest source journal event ID; `sourceEventIds` cites every grouped source event;
- `simTimeMs` (decimal string), `kind: "material"`, `text` (source sentences), `category`;
- `objectId`: the event's object or actor, else its portal, else null.

Resource and movement events with the same event type and object become one item. A group's
score is its maximum source score, so repetition does not inflate importance. Source IDs remain
newest first; `text` joins each distinct source sentence in that order, without adding facts.

Policy weights multiply binary public-event signals: semantic importance is 1 for every material
event; consequence is 1 for resource, growth and lifecycle events; lifecycle is 1 for lifecycle;
safety is 1 for wellbeing; current interest is 1 when the event's simulation time equals the
observed head time. Other signals (relationship relevance, member relevance, novelty and unresolved
promises) are zero until authorized contextual inputs are available; no private cognition or
promise is inferred. Scores use exact integers. Private events are removed before ranking and
grouping, so they add neither a citation nor a count.

Items are derived on read from public journal events; nothing is stored. They never carry a payload,
attribution, principal or provider identity. `WORLD_EVENT_FEED`
(`packages/domain/src/events/world-events.ts`) declares each event type's category or marks it not
feed-worthy:

| Category | Event types |
| --- | --- |
| `weather` | `weather.changed`, `weather.transitioned`, `environment.phase-changed` |
| `routine` | `routine.selected` |
| `wellbeing` | `needs.threshold-crossed`, `exposure.threshold-crossed`, `health.threshold-crossed` |
| `growth` | `growth.stage-changed` |
| `movement` | `movement.portal-crossed`, `movement.completed` |
| `portal` | `portal.opened`, `portal.closed` |
| `resource` | `resource.offered`, `resource.consumed`, `resource.transferred`, `resource.boundary-exchanged`, `resource.spoiled`, `resource.purchase-granted`, `resource.purchase-refunded`, `resource.weather-integrated` (only nonzero collection or evaporation) |
| `lifecycle` | `lifecycle.born`, `lifecycle.died`, `lifecycle.conceived`, `lifecycle.stage-changed` |
| `object` | `object.created` |

`text` is built on read from the public payload (`apps/runtime/src/observation.ts`). It names each
entity by its scene `label`, or by object ID outside the scene. When a needed field is missing, it
falls back to fixed per-category wording such as "The weather changed." For `lifecycle.born` and
`object.created`, `objectId` is the child or created object.

The feed ranks and groups the newest 100 shown source events up to the covered head
(`PostgreSqlObjectHistoryReader.readTypes`). It scans at most the newest 10,000 partition sequences,
in pages doubling from 100 to 2,000 rows: at most 9 queries in one transaction. Events outside the
caller's ceiling never appear.

## Authorized scene stream

The live scene is one WebSocket at `/v1/projection`, opened with a connection ticket. Its wire
contract is the [scene protocol](scene-protocol.md); delivery and authorization are in
[realtime projection](realtime-projection.md). `/v1/runtime/scene` answers an HTTP snapshot.

## Selected public entity

`POST /v1/runtime/entity` takes `EntitySelectionRequest`: version 1, the four scope IDs, `objectId`
and an optional `cursor` (`observedRevision`, exclusive `beforeSequence`). It needs
`runtime:world-observe`, `public_scene`, and the object's current membership in the scene. Unknown
objects and objects outside the scene expose nothing.

`EntitySelection` holds the object, scope, `revision`, `simulationTime` and:

- `entity`: the scene's identity, archetype, pose and presentation.
- `physical` (canonical): needs, wellbeing and plant records, resource kind and quantity, shelter
  protection, location, selected routine action and lifecycle status; `null` when absent.
- `derived` (`canonical: false`, own `simulationTime`): current needs, wellbeing and plant values from
  `PostgreSqlCommandOwner.inspect`. A paused clock earns no time. Reading writes nothing.
- `history`: public action summaries, newest first by partition sequence.
- `evidence`: `entity`, `physical` and `history` are `canonical`; `derived` is `derived`.

A history summary has `eventId`, `actionId`, `commandId`, `type`, `partitionSequence`,
`simulationTime` and `recordedAt`, never a payload. It carries `decision: true` when it records the
entity's own decision: its type is a world decision record (`isWorldDecisionEvent`, currently
`routine.selected`) about the entity, or its command's effective actor is the entity. An event of the
entity's own command is in its history even when the payload names only other objects. Nothing past
the snapshot's covered head is included.

Each request scans 100 partition positions, a cost bound, not retention. A page can be empty and
still have an earlier window. `beforeSequence: null` means no earlier window. A new canonical
revision invalidates the cursor.

## Recorded Why

`POST /v1/runtime/why` takes `RecordedWhyRequest`: version 1, the four scope IDs and one entry:

| Entry | Answers |
| --- | --- |
| `commandId` | That command's Why |
| `eventId` (a feed item's `sourceEventIds`) | The Why of the event's command |
| `scheduleId` with `idempotencyKey` (from a Why's `schedules`) | The command that consumed the row, or, while pending, the one that scheduled it |

`entry` echoes the start kind (`command`, `event` or `scheduled-action`). It uses
`runtime:world-observe` and the audited `PostgreSqlCausalInspector.recordedWhy`, which narrows the
ceiling to `public_scene`. `/v1/runtime/causal-chain` and `/v1/runtime/runtime-state` need
`runtime:world-inspect` and `operator_evidence`; observation-only callers get 403. Inspect-only
callers get 403 for scene, entity, Why and scene admission.

`RecordedWhy` has the scope, `commandId`, `actionId` (or `null`) and `receiptStatus`, never the full
receipt or authority decision.

- `traces.status`: `available`, `unavailable` (no record) or `redacted` (withheld). Only `available`
  carries drafts. Available with no drafts means no routine decisions were recorded.
- Each draft keeps its zero-based `draftIndex`, object ID, input revision, simulation time, policy
  version, selection tier, candidates and selected action, as decimal strings. It carries no private
  cognition refs, random metadata, payloads, grants or provider identities.
- `links.parents` and `links.children`: only commands a further inspector read admits under the same
  ceiling and scope. Each such authorization is an audited inspector read.
- `schedules`: rows the command scheduled or consumed: ID, idempotency key, kind, `dueAt`, status,
  `scheduledBy`, `completedBy` (or `null`). A row is listed only when every command it names is this
  one or an admitted link. Links and rows are re-read per request.
- `evidence` (`INSPECTOR_EVIDENCE_CLASSES`): `receipt`, `traces` and `schedules` are `canonical`;
  `links` are `derived`. The evidence belongs to the recorded receipt and is never recomputed.

With `includeResourceCauses: true` (only `true` is accepted), the answer adds `resourceCauses` from
the command's readable `public_scene` events:

| Field | Value |
| --- | --- |
| `eventId`, `simulationTime` (decimal) | The event |
| `cause` | `rain` (water collected), `growth` (plant yield), `transfer` (quantity moved), `boundary-exchange` |
| `kind`, `quantity`, `objectId` | Resource kind, positive integer, the holder |
| `fromObjectId` | Transfers only |
| `processId` | When the immediately preceding process attempt succeeded with the same command identity |
| `boundaryId`, `boundaryName`, `actorId`, `direction` (`import`/`export`) | Boundary entries only |

Zero-delta weather integration and stages without yield produce no entry. A transfer's feed history
link points at the receiving holder.

| Status | Code |
| --- | --- |
| 400 | `invalid_inspection_request` |
| 401 | `authentication_refused` |
| 403 | `authorization_refused` |
| 404 | `command_not_found`, `event_not_found` or `schedule_not_found` (audited with that subject) |
| 429 | `inspection_rate_limited` |
| 500 | `inspection_failed` (including malformed retained evidence) |
| 503 | `inspector_unavailable` |

### Journal inspection

`POST /v1/runtime/journal` (`apps/runtime/src/journal-inspector.ts`) takes
`{ schemaVersion: 1, tenantId, worldId, timelineId, spaceId }` and optional `beforeSequence` and
`replayTo`, positive decimal strings.

- It answers one window of 100 partition positions, newest first
  (`PostgreSqlObjectHistoryReader.read`). It includes every event type the caller's ceiling allows,
  each with its recorded cause (command, causation, effective actor, root action, [rule firing](rules.md#inspect-a-firing),
  decision trace) and no payload. It adds `journalHead` and the next older `beforeSequence` (`null`
  at the start).
- With `replayTo`, it replays the partition to that position from the latest compatible snapshot or
  the birth (`replayToSequence`). It answers revision, simulation time, rain, state hash, each
  entity's location and selected action, and `matchesLive` at the covered head.
- Replay runs under the caller's authority. A row above its ceiling, or a position more than 2,000
  events past the replay start, answers `{ status: "unavailable" }`.
- Authority: `runtime:world-inspect` and `operator_evidence`; audited as subject `journal`. Errors:
  403 `authorization_refused`, 404 `space_not_found`, 429 `inspection_rate_limited`.

### Client view trace

`POST /v1/runtime/view-trace` takes `ClientViewTraceRequest`: version 1, the four scope IDs and the
`interest` the client joined with (`SceneInterest`). Under `runtime:world-observe` and a
`public_scene` ceiling, the server decides that interest with `decideSceneAudience`, using the
caller's own grants and ceiling. No caller can trace another principal's view.

`ClientViewTrace` returns the interest, the decided `audience` (categories, interest, `hash`, one
reason per viewer path `space`, `selection`, `conversation` or `operator`) and the `projection`
revision and simulation time. `audience.hash` equals the frames' `audienceHash`. `evidence` labels
the audience `transient` and the projection `canonical`. Each access is audited as `client-view`
under the inspector rate limit; codes are Why's plus 409 `world_not_ready`.

## Flashback

`POST /v1/runtime/flashback` rebuilds the moment of one journal event or command by deterministic
replay, with its recorded context and causes. It takes `FlashbackRequest` (`@clockgrove/contracts`,
`flashback.ts`): version 1, the four scope IDs and one entry:

- `eventId` (a feed item's `sourceEventIds`), or
- `commandId` (a Why's `links.parents`), optionally with `objectId`, the entity to follow.

It has Why's authority and admission: `runtime:world-observe`, the ceiling narrowed to
`public_scene`, one audited inspector access (`PostgreSqlCausalInspector.flashbackEvidence`). Codes
are Why's plus 409 `world_not_ready`. 404 also covers an entry with no readable event in the space. A
decode error after the request decoded is a server defect: 500 `inspection_failed`. It writes only
the audit row, sends no command and runs no model.

`Flashback` decodes only through `decodeFlashback`; `encodeFlashback` writes it. It holds the scope,
`privacyClass: "public_scene"`, the `entry`, and:

- `moment`: the entry command, its readable events in the space, the partition sequence and
  simulation time (the entry event's, else the command's last event's), and `objectId` (the
  request's, else the entry event's, else the command's first event's, or null).
- `bounds`: `FLASHBACK_BOUNDS`, echoed in every response:

  | Bound | Value | Meaning |
  | --- | --- | --- |
  | `framesBefore`, `framesAfter` | 8, 8 | Frames around the moment's command |
  | `windowEvents` | 2,000 | Events in the window read; one replay page |
  | `catchUpEvents` | 4,000 | Events from the replay start to the first frame; twice the 2,000-event snapshot cadence |
  | `snapshotRefs` | 16 | Snapshot refs read to find the start, newest first |

  One flashback replays at most 6,000 events; `truncated` marks frames cut short.
- `replay`: status `replayed` with `start` (`birth` or a snapshot ID), `eventsReplayed`, `truncated`
  and `positionsBetweenFrames: "not-recorded"`. Or, with no frames or context:
  `beyond-catch-up-bound` (the nearest start is more than `catchUpEvents` back) or `not-visible` (a
  window event is outside the ceiling).
- `frames`: one public `SceneProjection` (`sceneProjectionOf`) per command in the window, in
  partition order, each after its last event. An event entry adds a frame at that event. Exactly one
  frame has `moment: true`. Nothing is interpolated.
- `context`: from the moment frame: revision, simulation time, `day` and `timeOfDayMs` (null without
  a day length), `rainIntensity`, the entities present, and the concerned actor's needs, wellbeing and
  selected action.
- `why`: the moment command's `RecordedWhy` with `resourceCauses`.
- `before`: the Why's admitted `links.parents`, each the `commandId` of the next flashback, to request
  with this `moment.objectId`. Empty means the record goes back no further.
- `summary`: closed-template lines of kind `context`, `cause`, `influence`, `unknown` or `limit`,
  from the moment's events (at most 8), the context, the entity's latest 8 drafts at or before the
  moment, and its resource causes. Another actor's decision is never a cause. Each line cites
  `event:<id>`, `command:<id>`, `draft:<commandId>#<draftIndex>` or `frame:<partitionSequence>`.
  Without a recorded cause the summary says it is unknown.

`apps/runtime/test/flashback.journey.postgres.test.ts` checks the route against PostgreSQL and
independent replay.

### Flashback marks

`POST /v1/runtime/flashback/marks` lists the journaled events that changed a surface zone
([domain surfaces](../../packages/domain/docs/surfaces.md)), each a flashback entry. It takes
`FlashbackMarksRequest` (`flashback.ts`): version 1, the four scope IDs and one target, `zoneId`,
`objectId` (every zone it hosts) or `regionId` (every zone it hosts). It has the scene read's
authority and writes no audit row. Codes: 400
`invalid_inspection_request`, 401 `authentication_refused`, 403 `authorization_refused`, 409
`world_not_ready`, 503 `inspector_unavailable`.

`FlashbackMarks` decodes only through `decodeFlashbackMarks`. Beside scope, `privacyClass:
"public_scene"` and `target`, it holds:

- `bounds`: `FLASHBACK_MARK_BOUNDS`: at most 16 moments per zone, newest first, from a scan of at
  most 4,000 partition events back from the head (a flashback's catch-up bound).
- `status`: `read`, or `not-visible` when a scanned event is outside the ceiling; then no moment is
  listed.
- `scanned`: the range read (`from`, `to`), or null, and `reachesStart`: false when earlier events
  were not scanned.
- `zones`: the target's visible zones in declaration order (an object's only while it is in the
  public scene). Each has `host`, its current `marks` count, `moments` and `more` (moments beyond
  16). A moment is one `interacted`, `worn` (a `movement.region-entered` touching the zone),
  `band-crossed` or `repaired` event, with its command, sequence, time, acting actor (null for a
  crossing or repair), interaction and whether it left a mark.

A flashback of a `surface.*` event follows its acting actor, if any. Its summary uses a closed
sentence citing the event:

- interaction: `<actor> <interaction> on <zone>, leaving a mark.`
- repair: `<zone> was repaired (<reason>), removing <amount> <channel>.`
- band crossing: `<zone>'s <channel> moved into <bands entered> and left <bands left>.`, naming only
  changed bands, with `, now in no band` when none holds.

`apps/runtime/test/flashback-marks.journey.postgres.test.ts` checks the list against the journal.
