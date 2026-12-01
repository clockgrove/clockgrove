/**
 * The world graph (issue 543, RW-0604): typed, time-bounded edges between world nodes, each naming
 * the public world event that put it there and an access class. See `docs/protocols/world-graph.md`.
 */

/** The closed list of edge types (owner decision). Subjective edges live in relationships. */
export const GRAPH_EDGE_TYPES = [
  "parent-of",
  "member-of",
  "located-in",
  "asserted",
  "supports",
  "contradicts",
  "derived-from",
  "promised",
] as const;

export type GraphEdgeType = (typeof GRAPH_EDGE_TYPES)[number];

export const GRAPH_NODE_KINDS = ["actor", "object", "space"] as const;

export type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

/**
 * Edge types a subject holds at most one of at a time: a new edge of the type closes the subject's
 * open one, which gains `valid_to` and `superseded_by`.
 */
export const GRAPH_FUNCTIONAL_EDGE_TYPES: readonly GraphEdgeType[] = Object.freeze(["located-in"]);

/** The role of a node an entry reads from its event. */
export type GraphEndpoint =
  /** A field of the kernel event's payload naming a world object; `kind` is its node kind. */
  | { readonly field: string; readonly kind: GraphNodeKind }
  /** A field naming a world object, or, when it is null, the event's own space. */
  | { readonly field: string; readonly kind: GraphNodeKind; readonly orSpace: true }
  /** Each entity of the world's birth state: its object ID, kind by its components. */
  | { readonly entity: "objectId" }
  /** Each entity's `locationId`, or its `spaceId` when it has none. */
  | { readonly entity: "placement" };

export interface GraphProjectionEntry {
  /** The journal event type (a kernel event's own type, or `WorldGenesisCreated`). */
  readonly eventType: string;
  readonly edgeType: GraphEdgeType;
  /** `open` adds an edge; `end` closes the subject's open edge of the type, with no successor. */
  readonly effect: "open" | "end";
  readonly from: GraphEndpoint;
  /** Absent for `end`. */
  readonly to?: GraphEndpoint;
}

/**
 * The event-to-edge projection table: the closed list of public world events that project, in the
 * order each event's edges are opened. Only public world events project; what an actor perceived
 * stays private cognition. An event type not listed projects nothing.
 */
export const GRAPH_PROJECTION: readonly GraphProjectionEntry[] = Object.freeze([
  {
    eventType: "WorldGenesisCreated",
    edgeType: "located-in",
    effect: "open",
    from: { entity: "objectId" },
    to: { entity: "placement" },
  },
  {
    eventType: "lifecycle.born",
    edgeType: "parent-of",
    effect: "open",
    from: { field: "gestatingParentId", kind: "actor" },
    to: { field: "childId", kind: "actor" },
  },
  {
    eventType: "lifecycle.born",
    edgeType: "parent-of",
    effect: "open",
    from: { field: "coParentId", kind: "actor" },
    to: { field: "childId", kind: "actor" },
  },
  {
    eventType: "location.changed",
    edgeType: "located-in",
    effect: "open",
    from: { field: "objectId", kind: "actor" },
    to: { field: "locationId", kind: "object", orSpace: true },
  },
  {
    eventType: "object.created",
    edgeType: "located-in",
    effect: "open",
    from: { entity: "objectId" },
    to: { entity: "placement" },
  },
  {
    eventType: "object.retired",
    edgeType: "located-in",
    effect: "end",
    from: { field: "objectId", kind: "object" },
  },
] satisfies GraphProjectionEntry[]);

/** The event types the projection reads. */
export const GRAPH_PROJECTED_EVENT_TYPES: readonly string[] = Object.freeze([
  ...new Set(GRAPH_PROJECTION.map((entry) => entry.eventType)),
]);

/** Traversal bounds (owner decision): each is a typed refusal, never a partial answer. */
export const GRAPH_TRAVERSAL_MAX_DEPTH = 4;
export const GRAPH_TRAVERSAL_MAX_NODES = 256;
export const GRAPH_TRAVERSAL_DEADLINE_MS = 2_000;
