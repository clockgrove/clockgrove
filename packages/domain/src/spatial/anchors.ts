import type { SpatialFrameId } from "@clockgrove/contracts";

import { together } from "../faults.js";
import type { FixedPoint } from "../spatial.js";
import {
  compareText,
  exactRecord,
  fail,
  integerSqrt,
  list,
  positiveFixed,
  text,
  version,
  wholePoint,
} from "./parse.js";

export interface Anchor {
  readonly anchorId: string;
  readonly coordinates: readonly FixedPoint[];
}

/** An undirected edge; `from` sorts before `to` in canonical form. */
export interface AnchorEdge {
  readonly from: string;
  readonly to: string;
  readonly cost: FixedPoint;
}

export interface AnchorGraph {
  readonly graphId: string;
  readonly version: number;
  readonly frameId: SpatialFrameId;
  readonly frameVersion: number;
  readonly anchors: readonly Anchor[];
  readonly edges: readonly AnchorEdge[];
}

export const MAX_ANCHORS = 128;
export const MAX_EDGES = 512;

/** Floor of the Euclidean distance between two fixed-point points. */
export function distanceFloor(left: readonly bigint[], right: readonly bigint[]): bigint {
  let total = 0n;
  for (let axis = 0; axis < left.length; axis += 1) {
    const delta = left[axis]! - right[axis]!;
    total += delta * delta;
  }
  return integerSqrt(total);
}

/**
 * Validates untrusted input and returns the canonical graph: anchors sorted by id, edges
 * normalized to from < to and sorted. Edge costs are positive and at least the straight-line
 * distance, which keeps the straight-line A* heuristic admissible.
 */
export function parseAnchorGraph(value: unknown, path = "anchorGraph"): AnchorGraph {
  return together<AnchorGraph>((attempt) => {
    const record = exactRecord(
      value,
      path,
      ["graphId", "version", "frameId", "frameVersion", "anchors", "edges"],
      [],
      attempt,
    );
    const anchors = attempt(() => parseAnchors(record.anchors, `${path}.anchors`));
    const byId = anchors && new Map(anchors.map((anchor) => [anchor.anchorId, anchor]));
    const edges = attempt(() => parseEdges(record.edges, `${path}.edges`, byId));
    return Object.freeze({
      graphId: attempt(() => text(record.graphId, `${path}.graphId`)),
      version: attempt(() => version(record.version, `${path}.version`)),
      frameId: attempt(() => text(record.frameId, `${path}.frameId`) as SpatialFrameId),
      frameVersion: attempt(() => version(record.frameVersion, `${path}.frameVersion`)),
      anchors: anchors && Object.freeze(anchors.map((anchor) => Object.freeze(anchor))),
      edges: edges && Object.freeze(edges.map((edge) => Object.freeze(edge))),
    });
  });
}

function parseAnchors(value: unknown, path: string): Anchor[] {
  const items = list(value, path, 1, MAX_ANCHORS);
  const anchors = together<Anchor[]>((attempt) =>
    items.map((item, index) => attempt(() => parseAnchor(item, `${path}[${index}]`))),
  );
  anchors.sort((left, right) => compareText(left.anchorId, right.anchorId));
  together<void>((attempt) => {
    for (const [index, anchor] of anchors.entries()) {
      if (anchors[index - 1]?.anchorId === anchor.anchorId)
        attempt(() => fail(`${path}[${index}].anchorId`, "must be unique"));
      if (anchor.coordinates.length !== anchors[0]!.coordinates.length)
        attempt(() => fail(`${path}[${index}].coordinates`, "must share one dimension count"));
    }
  });
  return anchors;
}

function parseAnchor(item: unknown, at: string): Anchor {
  return together<Anchor>((attempt) => {
    const body = exactRecord(item, at, ["anchorId", "coordinates"], [], attempt);
    const { coordinates } = body;
    const dimensions = Array.isArray(coordinates) && coordinates.length === 3 ? 3 : 2;
    return {
      anchorId: attempt(() => text(body.anchorId, `${at}.anchorId`)),
      coordinates: attempt(() => wholePoint(coordinates, `${at}.coordinates`, dimensions)),
    };
  });
}

function parseEdges(
  value: unknown,
  path: string,
  /** Absent when the anchors could not be read: no end is unknown. */
  anchors: ReadonlyMap<string, Anchor> | undefined,
): AnchorEdge[] {
  const items = list(value, path, 0, MAX_EDGES);
  const seen = new Set<string>();
  const edges = together<AnchorEdge[]>((attempt) =>
    items.map((item, index) => attempt(() => parseEdge(item, `${path}[${index}]`, anchors, seen))),
  );
  return edges.sort(
    (left, right) => compareText(left.from, right.from) || compareText(left.to, right.to),
  );
}

function parseEdge(
  item: unknown,
  at: string,
  anchors: ReadonlyMap<string, Anchor> | undefined,
  seen: Set<string>,
): AnchorEdge {
  return together<AnchorEdge>((attempt) => {
    const body = exactRecord(item, at, ["from", "to", "cost"], [], attempt);
    const first = attempt(() => text(body.from, `${at}.from`));
    const second = attempt(() => text(body.to, `${at}.to`));
    const cost = attempt(() => positiveFixed(body.cost, `${at}.cost`));
    const end = (id: string | undefined, key: "from" | "to") => {
      const anchor = id === undefined ? undefined : anchors?.get(id);
      if (id !== undefined && anchors && !anchor)
        attempt(() => fail(`${at}.${key}`, "does not reference a declared anchor"));
      return anchor;
    };
    const from = end(first, "from");
    const to = end(second, "to");
    if (first === undefined || second === undefined) return { from: first, to: second, cost };
    if (first === second) fail(at, "an edge must connect two distinct anchors");
    if (from && to && cost !== undefined && cost < distanceFloor(from.coordinates, to.coordinates))
      attempt(() => fail(`${at}.cost`, "must be at least the straight-line distance"));
    const [low, high] = compareText(first, second) < 0 ? [first, second] : [second, first];
    const key = `${low}\u0000${high}`;
    if (seen.has(key)) fail(at, "duplicate edge");
    seen.add(key);
    return { from: low, to: high, cost };
  });
}

export function findAnchor(
  graphs: readonly AnchorGraph[],
  anchorId: string,
): { readonly graph: AnchorGraph; readonly anchor: Anchor } | undefined {
  for (const graph of graphs) {
    const anchor = graph.anchors.find((candidate) => candidate.anchorId === anchorId);
    if (anchor !== undefined) return { graph, anchor };
  }
  return undefined;
}
