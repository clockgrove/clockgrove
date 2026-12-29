import type { WorldEntity } from "../world.js";

type Point = readonly bigint[];
interface Bounds {
  low: Point;
  high: Point;
}

// A walk can be anywhere along its path between two changes to the row. Its swept
// box is conservative even across bends. Delivery checks the exact pose at event time.
function extent(entity: WorldEntity): Bounds {
  const point = entity.pose.coordinates;
  let box: Bounds = { low: point, high: point };
  if (entity.movement?.status === "active")
    for (const p of entity.movement.segment.waypoints) box = union(box, { low: p, high: p });
  return box;
}

function union(a: Bounds, b: Bounds): Bounds {
  return {
    low: a.low.map((v, i) => (v < b.low[i]! ? v : b.low[i]!)),
    high: a.high.map((v, i) => (v > b.high[i]! ? v : b.high[i]!)),
  };
}

// Compressed binary trie of box endpoints. Split at the highest differing bit,
// interleaving axes. Depth depends on coordinate precision, never insertion order.
type Node = { key: Point; bounds: Bounds } & (
  | { ids: Set<string> }
  | { bit: number; left: Node; right: Node }
);

function split(a: Point, b: Point): number {
  let bit = -1;
  for (const [axis, v] of a.entries()) {
    const d = v ^ b[axis]!;
    if (d !== 0n) bit = Math.max(bit, (d.toString(2).length - 1) * a.length + axis);
  }
  return bit;
}

function right(key: Point, bit: number) {
  return (key[bit % key.length]! & (1n << BigInt(Math.floor(bit / key.length)))) !== 0n;
}

function change(
  node: Node | undefined,
  key: Point,
  bounds: Bounds,
  id: string,
  joins: boolean,
): Node | undefined {
  if (!node) return joins ? { key, bounds, ids: new Set([id]) } : undefined;
  const bit = split(node.key, key);
  if (bit > ("bit" in node ? node.bit : -1)) {
    if (!joins) return node;
    const leaf = { key, bounds, ids: new Set([id]) };
    return {
      key,
      bit,
      bounds: union(bounds, node.bounds),
      ...(right(key, bit) ? { left: node, right: leaf } : { left: leaf, right: node }),
    };
  }
  if ("ids" in node) {
    if (joins) node.ids.add(id);
    else node.ids.delete(id);
    return node.ids.size ? node : undefined;
  }
  const side = right(key, node.bit) ? "right" : "left";
  const child = change(node[side], key, bounds, id, joins);
  if (!child) return side === "right" ? node.left : node.right;
  node[side] = child;
  node.bounds = union(node.left.bounds, node.right.bounds);
  return node;
}

function query(node: Node | undefined, point: Point, radius: bigint, found: string[]) {
  if (
    !node ||
    point.some((v, i) => v + radius < node.bounds.low[i]! || v - radius > node.bounds.high[i]!)
  )
    return;
  if ("ids" in node) for (const id of node.ids) found.push(id);
  else {
    query(node.left, point, radius, found);
    query(node.right, point, radius, found);
  }
}

type Pose = { frameId: string; frameVersion: number; coordinates: Point };
function frame(pose: Pose, space?: string) {
  return JSON.stringify([space, pose.frameId, pose.frameVersion, pose.coordinates.length]);
}

// package-export
export class ObserverIndex {
  readonly #roots = new Map<string, Node>();
  readonly rooms = new Map<string, string[]>();
  readonly shelters = new Map<string, Set<string>>();

  readonly burning = new Set<string>();

  update(before: WorldEntity | undefined, after: WorldEntity | undefined) {
    if (before?.burning) this.burning.delete(before.objectId);
    if (after?.burning) this.burning.add(after.objectId);
    if (before?.shelter) {
      const room = this.shelters.get(before.spaceId);
      room?.delete(before.objectId);
      if (!room?.size) this.shelters.delete(before.spaceId);
    }
    if (after?.shelter) {
      const room = this.shelters.get(after.spaceId) ?? new Set<string>();
      room.add(after.objectId);
      this.shelters.set(after.spaceId, room);
    }
    if (before?.spaceId !== after?.spaceId) {
      if (before) this.#room(before, false);
      if (after) this.#room(after, true);
    } else if (before?.pose === after?.pose && before?.movement === after?.movement) return;
    if (before) this.#position(before, false);
    if (after) this.#position(after, true);
  }

  #room({ spaceId, objectId: id }: WorldEntity, joins: boolean) {
    // Anchor origins use the first occupant in canonical id order.
    const room = this.rooms.get(spaceId) ?? [];
    let lo = 0;
    for (let hi = room.length; lo < hi; ) {
      const mid = (lo + hi) >>> 1;
      if (room[mid]! < id) lo = mid + 1;
      else hi = mid;
    }
    if (joins) {
      room.splice(lo, 0, id);
      this.rooms.set(spaceId, room);
    } else {
      room.splice(lo, 1);
      if (!room.length) this.rooms.delete(spaceId);
    }
  }

  #position(entity: WorldEntity, joins: boolean) {
    const { spaceId, objectId: id, pose } = entity;
    // Changed rows enter the reference index before validation. Leave malformed
    // coordinates to the validator so a refusal can still unwind the index.
    const points = entity.movement?.status === "active" ? entity.movement.segment?.waypoints : [];
    if (
      !Array.isArray(points) ||
      ![pose?.coordinates, ...points].every(
        (p) =>
          Array.isArray(p) &&
          p.length === pose.coordinates.length &&
          p.every((v) => typeof v === "bigint"),
      )
    )
      return;
    const box = extent(entity);
    // Interleave positive and negative magnitudes so keys are unsigned even for bigint poses.
    const key = [...box.low, ...box.high].map((v) => (v < 0n ? -2n * v - 1n : 2n * v));
    for (const name of [frame(pose), frame(pose, spaceId)]) {
      const root = change(this.#roots.get(name), key, box, id, joins);
      if (root) this.#roots.set(name, root);
      else this.#roots.delete(name);
    }
  }

  near(pose: Pose, radius: bigint, space?: string) {
    const found: string[] = [];
    query(this.#roots.get(frame(pose, space)), pose.coordinates, radius, found);
    return found;
  }
}
