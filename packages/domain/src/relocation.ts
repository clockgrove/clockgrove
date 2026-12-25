import type { SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import { BELIEF_ACT_KINDS } from "./belief-acts.js";
import type { SemanticPose } from "./spatial.js";
import type { WorldEntity, WorldState } from "./world.js";

/** `bodies` and everything inside them, by id. */
export function withContents(
  entities: readonly WorldEntity[],
  bodies: Iterable<string>,
): ReadonlySet<string> {
  const inside = new Map<string, string[]>();
  for (const { objectId, containment } of entities) {
    const container = containment?.containerId;
    if (container === undefined) continue;
    const contents = inside.get(container) ?? [];
    contents.push(objectId);
    inside.set(container, contents);
  }
  const moving = new Set(bodies);
  for (const id of moving) for (const child of inside.get(id) ?? []) moving.add(child);
  return moving;
}

/** An entity gone to another space: in no shelter, on no walk; an actor chooses anew there. */
export function goneTo(entity: WorldEntity, spaceId: SpaceId, pose: SemanticPose): WorldEntity {
  const { locationId: _location, movement: _route, ...body } = entity;
  if (!body.needs && !body.conversationMode) return { ...body, spaceId, pose };
  const { selectedAction: _choice, settledDwells: _dwells, ...actor } = body;
  return { ...actor, spaceId, pose };
}

/** Choices whose target must stay in the chooser's own space. */
const LOCAL: ReadonlySet<string> = new Set([
  "seek-shelter",
  "return-den",
  "investigate",
  "leave-den",
  ...BELIEF_ACT_KINDS,
]);

/**
 * The entities after `bodies`, with all that is inside them, went to the origin of another space's
 * frame. Undefined when they cannot: one of them or the frame is gone, one is inside something that
 * stays, or someone who stays shelters in what would leave or has chosen to go to it.
 */
export function relocated(
  state: Pick<WorldState, "entities" | "spatialFrames">,
  bodies: Iterable<string>,
  { spaceId, frameId }: { readonly spaceId: SpaceId; readonly frameId: SpatialFrameId },
): readonly WorldEntity[] | undefined {
  const frame = state.spatialFrames.find((candidate) => candidate.frameId === frameId);
  if (frame === undefined) return undefined;
  const moving = withContents(state.entities, bodies);
  const left = new Set(moving);
  const pose = { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin };
  const entities: WorldEntity[] = [];
  for (const entity of state.entities) {
    if (!left.delete(entity.objectId)) {
      if (entity.locationId !== undefined && moving.has(entity.locationId)) return undefined;
      const choice = entity.selectedAction;
      if (choice?.targetObjectId && moving.has(choice.targetObjectId) && LOCAL.has(choice.kind))
        return undefined;
      entities.push(entity);
    } else {
      if (entity.lifecycle && entity.lifecycle.status !== "active") return undefined;
      const container = entity.containment?.containerId;
      if (container !== undefined && !moving.has(container)) return undefined;
      entities.push(goneTo(entity, spaceId, pose));
    }
  }
  return left.size ? undefined : entities;
}
