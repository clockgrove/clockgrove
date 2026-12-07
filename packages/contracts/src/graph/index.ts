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

export const GRAPH_NODE_KINDS = [
  "actor",
  "object",
  "space",
  "household",
  "source",
  "claim",
  "evidence",
] as const;

export type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

/**
 * Edge types a subject holds at most one of at a time: a new edge of the type closes the subject's
 * open one, which gains `valid_to` and `superseded_by`.
 */
export const GRAPH_FUNCTIONAL_EDGE_TYPES: readonly GraphEdgeType[] = Object.freeze(["located-in"]);

/**
 * The role of a node an entry reads from its event. A world object's node kind is read from the
 * world's state, never from the table: an entity with needs is an `actor`, any other an `object`.
 */
export type GraphEndpoint =
  /** A field of the kernel event's payload naming a world object. */
  | { readonly field: string }
  /**
   * A field naming a world object, or, when it is null, the space of the edge's subject: the
   * entity's own `spaceId`, which never changes, not the space of the partition the event is on.
   */
  | { readonly field: string; readonly orSubjectSpace: true }
  /** The space of the world object a payload field names (its `spaceId`). */
  | { readonly spaceOf: string }
  /** The household inherited by a child from the gestating parent. */
  | { readonly householdOf: string }
  /** Each entity the event places (the birth state's, or `object.created`'s): its object ID. */
  | { readonly entity: "objectId" }
  /** Each placed entity's `locationId`, or its `spaceId` when it has none. */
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
 * stays private cognition. An event type not listed projects nothing. An entry whose endpoint is
 * null in the event (a birth with no co-parent) opens no edge, so `lifecycle.born` opens one
 * `parent-of` edge, or two when there is a co-parent.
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
    from: { field: "gestatingParentId" },
    to: { field: "childId" },
  },
  // Opened only when the birth has a co-parent (`coParentId` is null otherwise).
  {
    eventType: "lifecycle.born",
    edgeType: "parent-of",
    effect: "open",
    from: { field: "coParentId" },
    to: { field: "childId" },
  },
  // The child's placement: the kernel puts a newborn in its gestating parent's space.
  {
    eventType: "lifecycle.born",
    edgeType: "located-in",
    effect: "open",
    from: { field: "childId" },
    to: { spaceOf: "gestatingParentId" },
  },
  {
    eventType: "lifecycle.born",
    edgeType: "member-of",
    effect: "open",
    from: { field: "childId" },
    to: { householdOf: "gestatingParentId" },
  },
  // Any object may leave a shelter, so the mover's kind is read from the world's state.
  {
    eventType: "location.changed",
    edgeType: "located-in",
    effect: "open",
    from: { field: "objectId" },
    to: { field: "locationId", orSubjectSpace: true },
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
    from: { field: "objectId" },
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

export const GRAPH_TRAVERSAL_DIRECTIONS = ["out", "in", "both"] as const;

/** `out` follows edges from a reached node, `in` edges to it, `both` either. */
export type GraphTraversalDirection = (typeof GRAPH_TRAVERSAL_DIRECTIONS)[number];

/** The typed refusals of a traversal over a bound: never a partial answer. */
export const GRAPH_TRAVERSAL_REFUSALS = [
  "graph_depth_exceeded",
  "graph_node_cap_exceeded",
  "graph_edge_type_unknown",
  "graph_deadline_exceeded",
] as const;

export type GraphTraversalRefusal = (typeof GRAPH_TRAVERSAL_REFUSALS)[number];

/** One event of an edge's evidence path: the event that opened the edge, then the one that ended it. */
export interface GraphEvidenceStep {
  readonly role: "source" | "ended";
  readonly eventId: string;
  readonly eventType: string;
  /** Decimal simulation time. */
  readonly simulationTime: string;
  readonly recordedAt: string;
  /** The command that committed the event: the causal chain's entry. */
  readonly commandId: string;
}

export interface GraphTraversalEdge {
  readonly edgeId: string;
  readonly type: GraphEdgeType;
  readonly from: string;
  readonly to: string;
  /** Decimal simulation times; `validTo` is null while the fact holds. */
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly recordedFrom: string;
  readonly recordedTo: string | null;
  readonly supersededBy: string | null;
  readonly accessClass: string;
  readonly evidence: readonly GraphEvidenceStep[];
}

export interface GraphTraversalNode {
  readonly nodeId: string;
  readonly kind: GraphNodeKind;
  /** The fewest edges from the start node. */
  readonly depth: number;
}

/** `POST /v1/runtime/graph/traverse`'s answer: every node reached and every edge walked. */
export interface GraphTraversal {
  readonly schemaVersion: 1;
  readonly nodes: readonly GraphTraversalNode[];
  readonly edges: readonly GraphTraversalEdge[];
}
