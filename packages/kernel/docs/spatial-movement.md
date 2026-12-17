# Spatial frames, regions, routing and movement

## Movement commands

Three commands at version 1, owner `clockgrove.movement`, `expectedRevision: required`:

| Command | Payload | Events | Preconditions | Invariants |
| --- | --- | --- | --- | --- |
| `movement.start` | `objectId`, `destination`, `unitsPerSecond`, `observeUntil?` | `movement.started`, crossings up to `observeUntil`, `movement.completed` if reached | `movement.active-object@1` (object active, not moving), `movement.route@1`, `movement.timing@1` (`observeUntil` not before start) | `movement.event-authority.movement.start@3`, `movement.events-ordered-and-unique@3`, `movement.crossings-consistent@1`, `movement.scope@5` |
| `movement.interrupt` | `objectId`, `at` | crossings up to `at`, `movement.interrupted` | `movement.active-object@1` (active movement), `movement.timing@1` (`at` inside the active segment), `movement.passed-time@2` | `movement.event-authority.movement.interrupt@3` and the shared three |
| `movement.replan` | `objectId`, `at`, `destination`, `unitsPerSecond`, `observeUntil?` | prior crossings up to `at`, `movement.replanned`, new crossings, `movement.completed` if reached | `movement.active-object@1` (unfinished movement), `movement.route@1`, `movement.timing@1`, `movement.passed-time@2` | `movement.event-authority.movement.replan@3` and the shared three |

- A destination is `{kind: "anchor", anchorId, graphVersion}` or `{kind: "pose", pose}`.
- Speeds and coordinates are bigint fixed point; times are bigint simulation milliseconds.
- Eight events, one reducer each: `movement.started`, `movement.region-entered`,
  `movement.region-exited`, `movement.region-remained`, `movement.portal-crossed`,
  `movement.interrupted`, `movement.replanned`, `movement.completed`. Movement state is the optional
  `entity.movement` record.
- A `movement.region-entered` into a region with surface `traffic` zones may carry `surfaces` (the
  wear and tracked matter it applies, see [surfaces](surfaces.md#wear-by-movement)) and `notices`
  (surface signals the mover perceives, see [surfaces](surfaces.md#notices)).

## Regions and routing

- Regions are circles, axis-aligned rectangles, simple counter-clockwise polygons and 3D boxes,
  with inclusive boundaries.
- Crossing times are exact rational segment parameters rounded half up once:
  `legStart + round(duration * n / d)`. A boundary touch emits entered, then exited, at one time.
- Interrupt and replan keep lineage (`priorMovementId`, `initialInside`, `exitedAtStart`), so a
  replan never repeats an entry or exit.
- Routing is A* over the anchor graph joined with open portals: fixed-point costs, ties by ascending
  anchor id (see [Portals](#portals-graph-3)). An unreachable goal is refused.
- Start and replan use active objects with a [blocking radius](../../domain/docs/spatial.md)
  in the mover's space and frame, excluding the mover. Sample active movements with `positionAt` at planning time.
  A* excludes blocked anchors and portal legs and prefers clear walks. Direct portal use also checks the full leg.
  If none exists, it searches again over the authored edges between clear anchors, allowing
  walking detours along those edges. Clearance covers linear and floored positions conservatively.
- For a blocked free walk (including the approach to or departure from an anchor), Dijkstra
  searches visible corners of each blocker's axis-aligned box expanded by one fixed-point tick.
  A corner cannot coincide with an anchor across a guarded boundary.
  Costs are floor distances, with the goal first and then lexicographic coordinates on ties.
  This finite search may miss narrow gaps. Blocked endpoints, exhausted searches and routes
  beyond the waypoint limit fail `movement.route@1` at `payload.destination`.
  Committed waypoints govern crossings, arrival and replay. Later object changes do not reroute
  an active movement.
- Movement narrows region candidates by binding each region at its bounds' centre and querying the
  route bounds widened by the largest region half-extent.
- Domain reducers validate against every region. A throwing index is `handler-failed`; an index
  that misses a crossing is `reducer-failed`.

## Spatial index

`SpatialIndexPort` has three operations, each taking the index epoch first:

| Operation | Result |
| --- | --- |
| `update(epoch, {op: "insert" \| "remove", binding})` | Ids whose binding changed. A binding is an object id plus a semantic pose. |
| `query(epoch, region)` | Ascending ids of bindings inside the region's inclusive bounds. |
| `summarize(epoch, cellRef)` | A cell summary. |

- A `SpatialIndexFactory` takes an epoch and returns a fresh, empty index. Any other epoch passed
  to that instance throws `RangeError`.
- `WorldKernelInput.spatialIndexFactory` selects the adapter and is not hashed.
- The production adapter is `createQuadtreeSpatialIndex`: kind `loose-quadtree`, version 1, 38
  levels over the safe-integer coordinate plane `[-2^53, 2^53)`, retaining 65,536-unit leaves.
- A cell reference is `{indexKind, indexVersion, indexEpoch, level, mortonCode}`. `summarize`
  throws `RangeError` for a wrong kind, version, epoch, level or code.
- A summary is `{cellRef, bounds, count, countBound, inputs: {objectCount, mutationCount},
  thresholdsVersion, classification}`. `classification` (`hot`, `warm`, `dormant`) comes only from
  `inputs` via `SPATIAL_THRESHOLDS` version 1: `countBound` 1024; hot at 8 objects or 16 mutations;
  warm at 2 objects or 4 mutations.
- Cell references and summaries never enter canonical state, events, commands or ids.

## Refusals

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `payload`, `payload.<field>[.<nested>]` (malformed, extra, fractional or out of range) | none |
| `unknown-command-version` | `command.payload.schemaVersion` | none |
| `revision-conflict` | `command.expected.partitionRevision` | none |
| `precondition-failed` | `payload.objectId` (unknown, retired or dead; start while moving; interrupt without an active movement; replan without an unfinished one) | `movement.active-object@1` |
| `precondition-failed` | `payload.destination.anchorId`, `.graphVersion`, `.pose.frameId` (unknown or mismatched frame), `.pose.frameVersion`, `.pose.coordinates`, `payload.destination` (unreachable) | `movement.route@1` |
| `precondition-failed` | `payload.at` (before world time or outside the active segment), `payload.observeUntil` (before start) | `movement.timing@1` |
| `precondition-failed` | `payload.at`, `state.simulationTime`, `events` (see [World time a move passes](#world-time-a-move-passes)) | `movement.passed-time@2` |
| `invariant-violated` | `events[i].type` (authority); `events[i].simulationTime`, `events[i]`, `state.simulationTime` (order and uniqueness); `state.entities[i].movement.emitted[j]` (duplicate or reversed crossing); `state.<collection>`, `state.entities`, `state.entities[i]` (scope) | `movement.event-authority.<command>@3`, `movement.events-ordered-and-unique@3`, `movement.crossings-consistent@1`, `movement.scope@5` |

`parseSpatialRegionAtBoundary`, `parseAnchorGraphAtBoundary`, `parseMovementRecordAtBoundary` and
`parseMovementPayloadAtBoundary` wrap the throwing domain validators. They return `invalid-input` at
the validator's canonical path, or `input`.

The `spatial` section of the [evidence reports](evidence.md#evidence-report-files) runs every
command and query once per index (`loose-quadtree` and the test-owned `linear-test`) and requires
equal outcomes.

## Portals (graph 3)

An object with the [`clockgrove.portal` component](../../domain/docs/component-catalog.md#portal-component-rw-0104)
links two places within one partition, each an anchor or region. Its graph is independent of containment,
regions and anchor edges.

**Routing.** Each endpoint represents its anchor or all graph anchors inside its region.
`portalEdges` links distinct positions through active, open portals only. Costs use floored
straight-line distance to keep A* admissible. Ties favor the lowest next anchor id, then
anchor edges over portals, then the lowest portal id. Closed portals force deterministic
rerouting or `unreachable` (`precondition-failed` at `payload.destination`, `movement.route@1`).
Routines exclude unreachable targets.

**Sides.** `portalSides` partitions the graph into anchor-edge components. Any portal
(open or closed) connecting two components guards both. Points attach in priority order.

1. Exact anchor match.
2. Mover's last reached anchor (far endpoint after crossing).
3. Nearest anchor within a portal-endpoint region containing the point.
4. Nearest anchor outside portal regions (ties by id), unless the point's place has an anchor
   on another side, which takes precedence. Find the place by climbing `parent` links from
   the frame's deepest containing region until one holds an anchor outside portal regions.

Replans and interruptions retain the last reached anchor's side. Before reaching any anchor,
use the first planned anchor (destination for direct pose walks). For paths on another graph
in the same frame, retain the starting point's side. Only portal crossings change sides,
even on incidental exact matches or nearer anchors across guarded boundaries.

Between different sides with either guarded, walk to the starting anchor, traverse the graph
to the destination anchor, then walk to the destination pose. Missing routes fail as unreachable.
Otherwise walk directly. Regions alone never obstruct walks, so keep portal regions off direct paths.

**Crossing.** Movement records store ordered `portalSteps` (`{portalId, from, to, waypoint}`).
Emit `movement.portal-crossed {objectId, movementId, portalId}` at `legDeparture`, the first
millisecond the interpolated position leaves the near anchor, before simultaneous region
crossings. Interruptions, replans and deaths preserve crossings through that instant.
The reducer accepts only the next planned crossing through an open portal.

**Commands** (version 1, owner `clockgrove.portal`, `expectedRevision: required`; payloads in
`packages/domain/src/commands/portal-commands.ts`):

| Command | Payload | Events |
| --- | --- | --- |
| `portal.open` | `portalId` | `portal.opened {portalId}` |
| `portal.close` | `portalId` | `portal.closed {portalId}` |
| `portal.use` | `objectId`, `portalId`, `unitsPerSecond`, `observeUntil?` | As `movement.start`, over a one-hop route from the actor's anchor through the portal (smallest anchor id when a region endpoint offers several) |

Refusals are `precondition-failed`; malformed payloads are `invalid-input` at `payload.<field>`.

| Check | Path | Condition |
| --- | --- | --- |
| `portal.active-object@1` | `payload.portalId` | Portal object retired or dead |
| `portal.active-object@1` | `payload.objectId` | `use`: actor unknown, retired, dead or moving |
| `portal.known@1` | `payload.portalId` | No object with a Portal component has that id |
| `portal.reachable@1` | `payload.portalId` | `use`: closed, or does not lead away from the actor's place |
| `portal.state@1` | `payload.portalId` | Opening an open portal, closing a closed one |
| `portal.timing@1` | `payload.observeUntil` | `use`: before world time |
| `portal.transit@1` | `payload.portalId` | `close` while an active movement still has to cross it |

Invariants: `portal.event-authority.<command>@1` (`@3` for `portal.use`) at `events[i].type`.
`portal.use` also runs `movement.events-ordered-and-unique@3`, `movement.scope@5` and
`movement.passed-time@2`. The global `portal.transit-open@1` refuses any command after which an
active movement must still cross a non-open portal (`state.entities[i].movement.portalSteps[j]`),
such as retiring the portal mid-route. A portal may close behind a mover that has crossed it.

## Remain-in-region schedules

A region that declares `dwell: {durationMs}` (see the
[spatial contracts](../../domain/docs/spatial.md#semantic-hierarchy-and-dwell)) gets one schedule
item per object inside it:

| Field | Value |
| --- | --- |
| id | `dwellScheduleId(objectId, regionId)`: `dwell_` plus FNV-1a 64 of the pair |
| kind | `movement.region-dwell` |
| priority | 20 (after a `world.decision` due at the same time) |
| tie-break key | canonical `[objectId, regionId]` |
| class | `exact` |
| payload | `{schemaVersion: 1, objectId, regionId, regionVersion, enteredAt}` |
| due | `enteredAt + durationMs` |

The kernel keeps these items current in every command and in `world.advance`, as schedule
mutations:

- `movement.region-entered` upserts the item. A re-entry supersedes the pending item.
- `movement.region-exited` cancels it, except an arrival exit (`isArrivalExit`) for a region the
  last waypoint lies inside.
- `movement.region-remained`, `lifecycle.died` and `object.retired` cancel it.

An item falls due after every other event at its time. If the object stayed inside since
`enteredAt` (`remainsInside`, read from the movement record's route; `observeUntil` does not
matter), the kernel emits `movement.region-remained {objectId, regionId, regionVersion, enteredAt}`.
Otherwise it only cancels the item. `world.advance` drains to the earliest dwell, fires it and
continues. A movement or portal command fires dwells inside its own event stream, so no command
leaves a dwell due in the past. The reducer re-checks the rule on replay. The queue check accepts
these items beside one `world.decision` per living actor.

## World time a move passes

A movement or portal command that moves world time runs that time as `world.advance` would, inside
its own events. Through the same systems and decision loop, each lands at its exact time, before
the command's own events at that time: day/night phases, weather transitions (actors and plants
integrated first), exposure, need, comfort and health crossings, spoilage, weather collection,
plant stages, lifecycle actions, routine movers' crossings and arrivals, dwells, and other actors'
due decisions. Lifecycle draws from the `lifecycle` stream in `world.advance` order. The command
returns the new stream position and decision drafts, so live, fast-forward and replay match.

Three differences from `world.advance`:

- The mover's movement events come only from the handler. The handler may emit only movement and
  portal events (else `handler-failed`).
- The mover's decision, and any decision already due at the start, is not run inside the command.
  It falls due at the final time, with the matching idempotency key; the next `world.advance` runs
  it first. A crossing that would change the mover's decision does not stop the move.
- If the mover dies, its movement is interrupted then: pending crossings, `movement.interrupted`
  (no cause), then `lifecycle.died` (cause `lifespan` or `health`). Later handler events are
  dropped. This interruption does not reconcile shelter arrivals.

**Location.** A mover's `locationId` is the shelter covering it (exact coordinates, or within
`coverRadius`, in its space and frame; see [containment](containment.md)). Regions are not
locations. An active movement is not a standing shelter. Every affected occupant is integrated under
its old protection before its location changes, including a shelter that is itself a needs actor or
plant. The change's `planId` is the movement id, and it counts toward the move's event bound.

"Followed" movers are needs actors under a utility policy, whose walk `world.advance` carries on.
Leaving and stopping apply to every active mover; crossing a cover applies to followed movers.

- **Leaving.** When its movement leaves the start point, a located mover journals
  `location.changed` to null just before `movement.started` or `movement.replanned`. A zero-length
  movement does not leave. A followed mover starting within a declared cover is instead in that
  shelter (the one it is in, else the first by object id). Any other mover keeps its shelter only if
  every waypoint lies within that shelter's cover.
- **Crossing a cover.** While a followed mover walks, its location follows the declared covers on
  its exact straight-line path. At each whole millisecond it is under a cover when within
  `coverRadius` (edge inclusive; domain `coverIntervals`). At the first millisecond it leaves its
  shelter's cover, or enters a cover from open ground, it journals `location.changed` to the covering
  shelter (current one first, else lowest object id) or null. Only active, standing shelters in the
  walk's space and frame count; a walk through a portal follows no cover. A shelter without
  `coverRadius` is left at set-out and entered only at the stop. While walking, the pose stays at
  the walk's start.
- **Stopping.** At `movement.completed` or `movement.interrupted`, it journals `location.changed`
  to the active shelter covering that point (current first, else lowest object id) or null, unless
  already there.

A walker caught mid-walk by shelter creation, departure or retirement is placed at that millisecond
by the crossing rule. A located mover that leaves and stops where it began journals two changes. A
located mover's zero-length move changes nothing; an unlocated mover's zero-length move under a
shelter enters it. A command movement observed only up to `observeUntil` is finished by a later
`world.advance` under a `utility` policy; its arrival events name the movement id.

**Authority and scope.** Each moving command's authority (`movement.event-authority.<command>@3`,
`portal.event-authority.portal.use@3`) allows its own events and the events `world.advance` emits
for the passed time, except `time.advanced`. The mover's movement events belong to the command:
`movement.start` and `portal.use` own `started` and `completed`; `movement.interrupt` owns
`interrupted`; `movement.replan` owns `replanned` and `completed`. The death path's
`movement.interrupted` is accepted only when `lifecycle.died` follows at the same time.
`movement.events-ordered-and-unique@3` requires time order and no repeated event (same type, time
and payload), except `resource.consumed`. `movement.scope@5` refuses:

- spoilage at a time its ecology does not own (`events[i].simulationTime`);
- no movement event of the mover, or a movement event of an object that is not a needs actor;
  `movement.region-remained` may name any object (`events`);
- a change to frames, regions or anchor graphs, or to weather without `weather.transitioned`
  (`state.<collection>`);
- a removed entity, or a new one no `lifecycle.born` names (`state.entities`). A dead actor may
  leave into `lifecycle.lineage`, or out of state while the lineage is at 1,024;
- an entity field changed by no event that owns it (`state.entities[i]`).

| Event | Owns field of its `objectId` |
| --- | --- |
| `needs.changed`, `needs.relieved` | `needs` |
| `resource.appeared`, `resource.spoiled`, `resource.consumed` | `resource` |
| `routine.selected` | `selectedAction` |
| `location.changed` | `locationId` |
| `lifecycle.died` | `lifecycle` |
| `movement.started`, region and portal crossings | `movement` |
| `movement.replanned`, `movement.interrupted`, `movement.completed` | `movement`, `pose` |

**Bound.** `movement.passed-time@2` (`precondition-failed`):

- `payload.at`: an interrupt or replan `at` more than the policy's `decisionIntervalMs` after world
  time, checked before the move runs.
- `state.simulationTime`: a move that would end more than `decisionIntervalMs` after it began.
- `events`: more events or decisions than one `world.advance` may take (4096 and 1024).

The reference fixture's scenarios (`worlds/fixture/reference/scenarios/`) exercise these rules:
`boundary-walk`, `walk-crossings`, `walk-out-of-den`, `fence-gap-portal` and `street-dwell`.

### Settled objects

A participant with `runtime:world-move-object` submits `object.move_within_space` with
the expected partition revision and `{ schemaVersion: 1, objectId, pose }`. The pose names
the current frame ID and version and supplies two or three canonical decimal strings
for safe-integer fixed-point coordinates. In a frame with regions the point must lie
inside at least one, including its boundary. Only active, movable physical objects
outside containers, without occupants or an active route, can settle.

The first command at that revision records one `object.settled` with the object ID,
pose and participant attribution. Replay validates the same placement and replaces the
pose in the original space, clearing the previous route and location. Settlement cancels
pending route dwells and adds no schedules. Simulation between settlements stays local.

Not supported: rule triggers on portals or dwells; crossing between partitions or spaces (each
partition is one authority and `partitionId` is a scope field only); the mobility verbs (`pickup`,
`drop`, `give`, `place`, `remove`, `cross_space`); dynamic collisions;
dynamic edge costs; index persistence; and cross-frame region transforms.

## Visitor anchors

Each persona and timeline has one visitor space ID. Supply validated pack policy, scope the
anchor, state and ordered history to the authorized visit, and serialize writes against the
latest anchor. Visits create no physical object, movement or schedule.

- `decideVisitorAction` joins from null at entry. Rejoining resumes without a transition.
  Moves require an exact local exit name and destination entry permission. Refusals preserve the anchor.
- `lookAsVisitor` lists exits with destination IDs and names, then active local entities'
  public descriptions in pack order. Restricted spaces hide contents but still allow permitted exits.
- `replayVisitorTransition` folds recorded joins and moves individually from null. Reject
  duplicate joins and mismatched origins. Use recorded destinations despite route changes.
  No catch-up is required.
