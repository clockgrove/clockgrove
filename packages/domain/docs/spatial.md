# Spatial contracts

The domain owns the pure spatial vocabulary. Routing, the spatial index and command execution are
in the kernel ([spatial movement](../../kernel/docs/spatial-movement.md)). All coordinates are
fixed-point `bigint`.

[word-budget]: # (28)

## Spatial encoding choices

- Coordinates and transform coefficients are signed `bigint` values branded `FixedPoint`.
  Coordinates support the safe-integer range ±9007199254740991 losslessly; scalar extents, costs
  and speeds retain their ±2^47 bound.
- An active world object may declare `blockingRadius`, a nonnegative fixed-point scalar in its
  frame's units, encoded as a canonical decimal string in world input. The closed disk (3D ball)
  is centred on its pose. Zero blocks the point itself. Omitting the field leaves it passable.
- A unit has a name from `SPATIAL_UNITS` in `@clockgrove/contracts` and a decimal
  `fractionalDigits` scale. An unknown name such as `cm` is refused, never read as metres.
- Vectors are dimension-specific tuples. A transform is a translation plus a square row-major basis.
- Axes are ordered, named positive directions with unique names.
- Gravity is a constant fixed-point vector; the zero vector means no gravity.
- Every frame has an explicit origin.

Renderer nodes, tiles, navmesh polygons and provider placement are optional, non-canonical
references. They never replace object, subject or actor-process IDs.

[word-budget]: # (169)

## Regions, anchors and movement records

**`SpatialFrame`** is `{frameId, version, dimensions (2 or 3), unit {name, fractionalDigits},
axes {axes[]}, origin, gravity {kind: "constant-vector", vector}, parentFrameId?, parentTransform?
{version, translation, basis}}`. `validateSpatialFrame` throws `DomainValidationError` unless:

- the version is a positive safe integer;
- the unit is `metre`, `meter`, `centimetre`, `centimeter`, `millimetre` or `millimeter`, and
  `fractionalDigits` is an integer from 0 to 18;
- origin, gravity and axes each have `dimensions` entries; axis names and directions are nonempty
  and names are unique;
- `parentFrameId` and `parentTransform` come together, and a frame is not its own parent;
- the transform has a positive safe-integer version, `dimensions` translation entries and a
  `dimensions` × `dimensions` basis.

Regions and poses name a frame by `frameId` and `frameVersion`.

**`SpatialRegion`** is `{regionId, version, frameId, frameVersion, shape}`. A shape is a circle, an
axis-aligned rectangle, a simple counter-clockwise polygon (at most 64 vertices) or a 3D box.
Boundaries are inclusive. `parseSpatialRegion` throws `DomainValidationError`, with a `path`, for
clockwise, self-intersecting, degenerate, fractional or extra-field input.

**`AnchorGraph`** holds sorted anchors and undirected edges. An edge costs at least the floor of
the straight-line distance, so a straight-line heuristic stays admissible.

**`MovementRecord`** (`entity.movement`) stores waypoints, start time, speed, `initialInside`,
`exitedAtStart`, the crossings emitted so far and the prior movement. It has `portalSteps`
(`{portalId, from, to, waypoint}`) only when the route takes a portal.

- A leg lasts `ceil(floor(length) * 1000 / unitsPerSecond)` milliseconds.
- Positions use floor interpolation. Crossing times use exact rational parameters, rounded half up
  once.
- A portal step is crossed at `legDeparture`: the first millisecond the interpolated position
  leaves the leg's near anchor toward its `waypoint`.
- Crossings are region records or `{kind: "portal", portalId, time}`; at equal times the portal
  crossing comes first.

**Portals.** A portal (`entity.portal`, the `clockgrove.portal` component) joins two anchors or
regions of the partition ([component catalog](component-catalog.md#portal-component-rw-0104)).

| Function | Returns |
| --- | --- |
| `portalEdges` | the open portals' links over one anchor graph |
| `portalSides` | the anchor-edge components portals separate, and the anchor a point attaches to: a mover's last recorded anchor, else the place the point is in ([portals](../../kernel/docs/spatial-movement.md#portals-graph-3)) |
| `validatePortals` | refuses unknown places, self-links and other worlds or partitions |

`reduceWorldEvent` applies eight `movement.*` events and `portal.opened`/`portal.closed`, all version
1. A movement reducer refuses an event that is not the next expected crossing, or whose position or
lineage disagrees. `movement.portal-crossed` and new portal steps need the portal open.
`validateWorldState` re-derives every pose and crossing, so replay validates itself.

Region and graph collections are optional state fields.

[word-budget]: # (423)

## Semantic hierarchy and dwell

The semantic place hierarchy is separate from containment, portals and region geometry. A region's
place in it is declared, never inferred from nested shapes.

- A `SpatialRegion` may carry `parent: {regionId, version, worldId?, timelineId?}`; a region without
  one is a root. `parseSpatialRegion` refuses a malformed one at `<region>.parent...`.
- `validateWorldState` runs `validateSemanticHierarchy`, which throws a `CompositionError` under
  `state.spatialRegions[i].parent`:

  | Code | Path | Cause |
  | --- | --- | --- |
  | `unknown-parent` | `.regionId` or `.version` | no such region, or another version |
  | `cross-world` | `.worldId` | not the state's world |
  | `cross-timeline` | `.timelineId` | not the state's timeline |
  | `parent-cycle` | `.parent` | the region is on a cycle |

- `semanticHierarchyIssues(regions, scope, path)` returns all of them, by numeric region index
  (`[2]` before `[10]`), then path and code. The world-pack SDK runs the check across a pack's
  spaces, before the world is known.
- `regionAncestors(regions, regionId)` lists ancestors, nearest first.
- `placeOf(regions, frameId, frameVersion, coordinates)` is the place a point stands in: of the
  regions containing it, the one with most ancestors, ties by ascending region id. The kernel's
  audience resolver takes its `ancestor-space` candidates from these.
- A pack space may carry `parent: {id, version}` naming another pack space
  ([collections](../../world-pack-sdk/docs/collections.md)). World state holds no space records, so
  this level stays pack data.

A region may declare `dwell: {durationMs}`, a positive [simulation-time](../../../docs/world-and-play.md#time) span. Staying inside that long
after entering fires the kernel's remain-in-region schedule and `movement.region-remained
{objectId, regionId, regionVersion, enteredAt}`
([spatial movement](../../kernel/docs/spatial-movement.md#remain-in-region-schedules)). Its reducer
changes only revision and time. It refuses the event unless the object is active, the region
declares a dwell, the time is exactly one dwell after `enteredAt`, and `remainsInside` holds.

`remainsInside` reads the movement record, not what was journaled:

- the crossings by that time are those the active route implies, else the journaled ones;
- the last entry among them is at `enteredAt` (or, with none in the current movement, `enteredAt`
  is not after its start);
- the object is inside at that time, by those crossings while moving, else by the route's end or
  its pose.

`isArrivalExit` names the exit a movement reports at completion for a region its last waypoint lies
inside.

[word-budget]: # (410)
