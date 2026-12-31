// package-export: *

import type { SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import { BELIEF_ACT_KINDS } from "./belief-acts.js";
import { entitiesInside, entitiesNaming, findEntity, withEntities } from "./entity-list.js";
import type { SemanticPose } from "./spatial.js";
import type { WorldEntity, WorldState } from "./world.js";

/** `bodies` and everything inside them, by id. */
export function withContents(
  entities: readonly WorldEntity[],
  bodies: Iterable<string>,
): ReadonlySet<string> {
  const moving = new Set(bodies);
  // In id order, as the state lists them, whatever order the list's references hold them in.
  for (const id of moving)
    for (const child of [...entitiesInside(entities, id)].sort()) moving.add(child);
  return moving;
}

/** An entity gone to another space: in no shelter, on no walk; an actor chooses anew there. */
export function goneTo(entity: WorldEntity, spaceId: SpaceId, pose: SemanticPose): WorldEntity {
  const {
    leftOnDeparture: _left,
    locationId: _location,
    movement: _route,
    answeredCall: _call,
    ...body
  } = entity;
  // A group leaving the ground it held loses its position and breaks off its flight.
  if (entity.spaceId !== spaceId && body.resource?.battle) {
    const { position: _position, fledFrom: _fled, ...battle } = body.resource.battle;
    body.resource = { ...body.resource, battle };
  }
  if (!body.actor && !body.conversationMode) return { ...body, spaceId, pose };
  const { selectedAction: _choice, settledDwells: _dwells, ...actor } = body;
  return { ...actor, spaceId, pose };
}

/** Choices whose target must stay in the chooser's own space. */
const LOCAL: ReadonlySet<string> = new Set(["seek-shelter", "confront", ...BELIEF_ACT_KINDS]);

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
  const pose = { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin };
  const gone: [objectId: string, after: WorldEntity][] = [];
  for (const id of moving) {
    const entity = findEntity(state.entities, id);
    if (entity === undefined) return undefined;
    if (entity.lifecycle && entity.lifecycle.status !== "active") return undefined;
    const container = entity.containment?.containerId;
    if (container !== undefined && !moving.has(container)) return undefined;
    for (const naming of entitiesNaming(state.entities, id)) {
      if (moving.has(naming)) continue;
      const { locationId, selectedAction } = findEntity(state.entities, naming)!;
      if (locationId === id) return undefined;
      if (
        selectedAction?.targetObjectId === id &&
        (selectedAction.habit || selectedAction.workAct || LOCAL.has(selectedAction.kind))
      )
        return undefined;
    }
    gone.push([id, goneTo(entity, spaceId, pose)]);
  }
  return withEntities(state.entities, gone);
}
