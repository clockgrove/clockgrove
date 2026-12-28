import { decodeOpaqueId, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import { findEntity, withEntities } from "../entity-list.js";
import { exactRecord, fail, fixed, literal, oneOf, text } from "../spatial/parse.js";
import { type SemanticPose } from "../spatial.js";
import type { WorldEntity, WorldState } from "../world.js";
import { authoredPlacement } from "./entity.js";

export interface AuthoredMove {
  readonly objectId: ObjectId;
  readonly toSpaceId: SpaceId;
  readonly toLocationId: ObjectId | null;
  readonly occupancy: "carry" | "evict" | null;
}

export function decodeAuthoredMove(value: unknown): AuthoredMove {
  const p = exactRecord(value, "payload", [
    "schemaVersion",
    "opId",
    "action",
    "entityId",
    "toSpaceId",
    "toLocationId",
    "occupancy",
  ]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.action, "payload.action", "move");
  text(p.opId, "payload.opId");
  const id = (key: string) =>
    text(exactRecord(p[key], `payload.${key}`, ["id"]).id, `payload.${key}.id`);
  return {
    objectId: decodeOpaqueId(id("entityId"), "ObjectId"),
    toSpaceId: decodeOpaqueId(id("toSpaceId"), "SpaceId"),
    toLocationId: p.toLocationId === null ? null : decodeOpaqueId(id("toLocationId"), "ObjectId"),
    occupancy:
      p.occupancy === null
        ? null
        : oneOf(p.occupancy, "payload.occupancy", ["carry", "evict"] as const),
  };
}

function carriedPose(
  entity: WorldEntity,
  previous: SemanticPose,
  next: SemanticPose,
): SemanticPose {
  if (previous.frameId !== next.frameId || previous.frameVersion !== next.frameVersion) return next;
  const axis = (i: number) =>
    fixed(
      entity.pose.coordinates[i]! + next.coordinates[i]! - previous.coordinates[i]!,
      "payload.toSpaceId",
    );
  return {
    ...next,
    coordinates: next.coordinates.length === 2 ? [axis(0), axis(1)] : [axis(0), axis(1), axis(2)],
  };
}

/** Relocate the complete occupied structure atomically so no replay point splits a shelter and its occupants. */
export function applyAuthoredMove(state: WorldState, move: AuthoredMove): readonly WorldEntity[] {
  const root = findEntity(state.entities, move.objectId);
  if (!root) return fail("payload.entityId", "entity does not exist");
  const occupants = new Map<ObjectId, WorldEntity[]>();
  for (const entity of state.entities) {
    if (!entity.locationId) continue;
    const group = occupants.get(entity.locationId) ?? [];
    group.push(entity);
    occupants.set(entity.locationId, group);
  }
  const source = occupants.get(root.objectId) ?? [];
  const target = move.toLocationId
    ? (occupants.get(move.toLocationId) ?? []).filter((e) => e.objectId !== root.objectId)
    : [];
  if (!move.occupancy && (source.length || target.length))
    return fail(
      "payload.occupancy",
      "moving an occupied entity or entering an occupied location requires a choice",
    );
  const destination = authoredPlacement(state, move.toSpaceId, move.toLocationId ?? undefined);
  const moved = new Set<ObjectId>();
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    const entity = queue[i]!;
    if (moved.has(entity.objectId) || entity.objectId === move.toLocationId)
      return fail("payload.toLocationId", "location would create an occupancy cycle");
    moved.add(entity.objectId);
    if (entity.movement?.status === "active")
      return fail(
        "payload.entityId",
        "interrupt active physical movement before relocating an entity",
      );
    if (move.occupancy === "carry") queue.push(...(occupants.get(entity.objectId) ?? []));
  }
  const evicted = new Set(
    move.occupancy === "evict" ? [...source, ...target].map((e) => e.objectId) : [],
  );
  const relocated = (entity: WorldEntity): WorldEntity => {
    if (entity.lifecycle && entity.lifecycle.status !== "active")
      return fail("payload.entityId", "only active entities can be relocated");
    const { locationId, ...unlocated } = entity;
    if (!moved.has(entity.objectId)) return unlocated;
    const {
      leftOnDeparture: _left,
      movement: _priorRoute,
      settledDwells: _settledDwells,
      ...physical
    } = unlocated;
    const isRoot = entity.objectId === root.objectId;
    const nextLocation = isRoot ? move.toLocationId : locationId;
    return {
      ...physical,
      spaceId: move.toSpaceId,
      pose: isRoot ? destination : carriedPose(entity, root.pose, destination),
      ...(nextLocation ? { locationId: nextLocation } : {}),
    };
  };
  return withEntities(
    state.entities,
    [...new Set([...moved, ...evicted])].map((id) => [
      id,
      relocated(findEntity(state.entities, id)!),
    ]),
  );
}
