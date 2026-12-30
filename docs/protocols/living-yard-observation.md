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
- `weather` includes `rainIntensity` in basis points and optional pack `environment`, as in the [scene snapshot](scene-protocol.md#snapshot).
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

Read-only `POST /v1/runtime/world-status` takes `ObservationRequest` and a bearer session with
`runtime:world-observe` for that scope. It narrows the ceiling to `public_scene`. Refusals match the
directory plus 403 `authorization_refused` and 409 `world_not_ready`.

`WorldStatus` has `version`, scope, `privacyClass: "public_scene"`, `revision`, `clock`, `feed`, and
`mode` (`{mode, reason}`) for [non-active spaces](usage.md#world-modes). `decodeWorldStatus` rejects
unknown or missing fields. `encodeWorldStatus` writes it.

PostgreSQL supplies [the clock](../world-and-play.md#time) as `WorldClock`: partition `simulationTime` (decimal ms), timeline `runState`
(`running` or `paused`), `speed` (simulation ms per wall ms) and, while a
[slowed place](runtime-world-commands.md#a-place-that-cant-keep-up)'s own speed isn't 100% of that, `placeSpeedPercent`. With the pack's `dayLengthMs`,
`day` is floor(simulationTime / dayLengthMs) + 1 and `timeOfDayMs` is the remainder. The decoder
enforces those formulas. All three day fields are null without a pack day length.

`feed` ranks by exact integer score descending, then newest partition sequence, then lexical
event ID. The installed `clockgrove.materiality-policy` weights these binary signals:

- Semantic importance: every material event.
- Consequence: resource, growth or lifecycle.
- Lifecycle: lifecycle. Safety: wellbeing.
- Current interest: event time equals head time.

Other signals default to zero. Without a policy all weights are zero. No model runs.

Each `WorldFeedItem` has `kind: "material"`, `category`, `objectId` (object, actor, portal or null),
`text`, `sourceEventIds`, and the newest source's `id` and decimal `simTimeMs`. Births and creations
name the child or created object. Resource and movement events sharing type and object form one
item at their maximum score, citing every source newest first. Text joins distinct source
sentences in that order, using scene labels or IDs outside the scene and category defaults for
missing fields. Items carry no payload or attribution and are derived without storage.

[`WORLD_EVENT_FEED`](../../packages/domain/src/events/world-events.ts) defines the weather, routine,
wellbeing, growth, movement, portal, resource, lifecycle and object categories. Weather integration
qualifies only with nonzero collection or evaporation. The reader ranks at most 100 visible public
sources below the covered head, scanning 10,000 partition sequences in doubling pages of 100–2,000
rows (up to nine queries per transaction). Private events never affect ranking or grouping.

## Past day's material feed

Read-only `POST /v1/runtime/world-day-feed` tells a past day's public story to late clients; it
widens time, not visibility. `WorldDayFeedRequest` adds `day` (positive decimal, as
`WorldClock.day`) to `ObservationRequest`; day d covers simulation time
[(d−1)·dayLengthMs, d·dayLengthMs). `WorldDayFeed` (`decodeWorldDayFeed`, `encodeWorldDayFeed`) has
exactly `version`, scope, `privacyClass: "public_scene"`, `revision`, `day`, `dayLengthMs` and
`feed`, all within the day.

`feed` is `WorldStatus.feed` with its bounds, over that day's sources at or below the covered head,
newest first by simulation time then partition sequence, read by partition and simulation time.
Forks read through their cut. A finished day never earns current interest and always reads the same.
Authority, ceiling and refusals are `world-status`'s, plus 409 `day_not_reached` (a later day), 409
`no_day_length` and 400 `invalid_inspection_request` (day 0).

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

Guests and a private world's players are refused here and at `/v1/runtime/flashback` (403) unless they may
inspect. They read why through [their own perceptions](mcp/http.md#post-v1runtimeguestsperceptions).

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
receipt or authority decision. An act since [taken back](undo.md) has `takenBack: true`.

- `traces.status`: `available`, `unavailable` (no record) or `redacted` (withheld). Only `available`
  carries drafts. Available with no drafts means no routine decisions were recorded.
- Each draft keeps its zero-based `draftIndex`, object ID, input revision, simulation time, policy
  version, selection tier, candidates and selected action, as decimal strings. It carries no private
  cognition refs, random metadata, payloads, grants or provider identities.
- `links.parents` and `links.children`: only commands a further inspector read admits under the same
  ceiling and scope. Each such authorization is an audited inspector read.
- `perceivedCause` (`eventId`, `commandId`), when a character's own rule gave the command: the
  readable event it perceived and answered. The perception itself stays private.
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
  decision trace) and no payload, and `takenBack: true` where an [undo](undo.md) put it out of play. It adds `journalHead` and the next older `beforeSequence` (`null`
  at the start).
- `attempts` lists what players tried in their own words while the window was written, accepted or refused:
  `commandId` for the causal chain, `decidedAt`, `outcome`, and a refusal's `code` and `rule`. The `words` are
  `"redacted"`: only their author reads them. It holds at most as many as the page's events, the newest;
  `moreAttempts: true` says older ones were left out. Without `conversation`, the causal chain withholds the words
  of the act chosen for them too.
- Each row names its `partitionId`, home `spaceId` and `placeId` (the home space for an undeclared place).
- Each entry includes its decimal `journalPosition`. On live and copies, `allPlaces: true` on this page or `world_journal` selects
  [engine order](places.md#reading-them-back) across places. Keep the home scope and pass back
  `cursor` until null. It tracks positions and starting heads, whose sum is `journalHead`.
  Each page reads up to 100 positions per place and returns up to `limit` entries (1–100, default 100).
  A privacy gap may shorten or empty a page. Each place requires inspection authority and uses its
  own ceiling. The request is audited once at the named space. Omit `beforeSequence` and `replayTo`.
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

### Away summaries

POST `/v1/runtime/away-summary` (`readAwaySummary`, scope) returns “Summary of events”, pack-ranked `deterministic-grouping` with Why/flashback citations.

Snapshot ≤100 authorized settled public events. Continue even empty pages via `nextAfterEventId` → `afterEventId` (authorized, settled, unread). Recheck requested/contributing scopes together before delivery.

Other visitors require event-time co-location and full-detail sight/sound. Group visible movement (join/arrival/departure) per visitor/room/kind/page. List say, emote and whisper individually as routine. Same-room whispers require exact recipient principal/membership/persona instead of sensory checks.

Sentences name places, things, residents and players as the visitor policy and the players do, with a declared article. What a visitor may not know is “something”. A pack without a visitor policy names nothing, so its ids stand.

Promises cite page events. Page-end pending, broken/expired need attention, kept remain history.

Intervals span cursor (initially genesis/fork) and visible times including lagging spaces. Empty endpoints coincide.

Only `markSummaryRead` advances member/world/timeline cursors. POST any authorized unread `readThroughEventId` across pages to `/v1/runtime/away-summary/read`.

[Ecology observation](ecology-observation.md) reads public weather, resources, vegetation and envelope status.
