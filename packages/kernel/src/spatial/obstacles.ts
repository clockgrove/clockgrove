import {
  distanceFloor,
  MAX_WAYPOINTS,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";

type Point = readonly bigint[];

export interface Obstacle {
  readonly center: Point;
  readonly radius: bigint;
}

/** Fixed at plan time, even when another object has movement of its own. */
export function obstaclesFor(state: WorldState, mover: WorldEntity): Obstacle[] {
  return state.entities.flatMap((object) =>
    object.blockingRadius !== undefined &&
    object.objectId !== mover.objectId &&
    object.spaceId === mover.spaceId &&
    object.pose.frameId === mover.pose.frameId &&
    object.pose.frameVersion === mover.pose.frameVersion &&
    (object.lifecycle === undefined || object.lifecycle.status === "active")
      ? [{ center: object.pose.coordinates, radius: object.blockingRadius }]
      : [],
  );
}

/** Compare the squared distance to the closest point without rounding the projection. */
export function clearSegment(from: Point, to: Point, obstacles: readonly Obstacle[]): boolean {
  return obstacles.every(({ center, radius }) => {
    let lengthSquared = 0n;
    let projection = 0n;
    let separation = -radius * radius;
    for (const [axis, value] of from.entries()) {
      const delta = to[axis]! - value;
      const offset = center[axis]! - value;
      lengthSquared += delta * delta;
      projection += delta * offset;
      separation += offset * offset;
    }
    if (projection <= 0n) return separation > 0n;
    if (projection >= lengthSquared) return separation + lengthSquared > 2n * projection;
    return separation * lengthSquared > projection * projection;
  });
}

function corners({ center, radius }: Obstacle): Point[] {
  const extent = radius + 1n;
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  let points: Point[] = [[]];
  for (const coordinate of center) {
    const choices = [coordinate - extent, coordinate + extent].filter(
      (value) => value >= -limit && value <= limit,
    );
    points = points.flatMap((point) => choices.map((value) => [...point, value]));
  }
  return points;
}

function comparePoints(a: Point, b: Point): number {
  for (const [axis, value] of a.entries()) {
    if (value !== b[axis]) return value < b[axis]! ? -1 : 1;
  }
  return 0;
}

/** Walking waypoints after the start. Dijkstra settles each visible corner at most once. */
export function walkingPath(
  from: Point,
  to: Point,
  obstacles: readonly Obstacle[],
): Point[] | undefined {
  if (clearSegment(from, to, obstacles)) return [to];
  if (!clearSegment(to, to, obstacles)) return undefined;

  const remaining = new Set([to, ...obstacles.flatMap(corners).sort(comparePoints)]);
  const costs = new Map<Point, bigint>([[from, 0n]]);
  const previous = new Map<Point, Point>();
  let current: Point | undefined = from;
  while (current !== undefined) {
    if (current === to) {
      const path: Point[] = [];
      for (let point = to; point !== from; point = previous.get(point)!) {
        if (path.length >= MAX_WAYPOINTS - 1) return undefined;
        path.push(point);
      }
      return path.reverse();
    }
    remaining.delete(current);
    const cost = costs.get(current)!;
    let next: Point | undefined;
    for (const point of remaining) {
      const candidate = cost + distanceFloor(current, point);
      const known = costs.get(point);
      if ((known === undefined || candidate < known) && clearSegment(current, point, obstacles)) {
        costs.set(point, candidate);
        previous.set(point, current);
      }
      if (costs.has(point) && (next === undefined || costs.get(point)! < costs.get(next)!))
        next = point;
    }
    current = next;
  }
  return undefined;
}
