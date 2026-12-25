import type { ObjectId } from "@clockgrove/contracts";
import type { WorldState } from "./world.js";

/**
 * The state without the thing, whatever names it included: what it held takes its place, loose or in
 * the same container, and assets bound to it and its authored relationships go with it.
 */
export function withoutThing(state: WorldState, objectId: ObjectId): WorldState {
  const holder = state.entities.find((entity) => entity.objectId === objectId)?.containment
    ?.containerId;
  const entities = state.entities
    .filter((entity) => entity.objectId !== objectId)
    .map((entity) => {
      if (entity.containment?.containerId !== objectId) return entity;
      const { containerId: _gone, ...rest } = entity.containment;
      return {
        ...entity,
        containment: { ...rest, ...(holder !== undefined && { containerId: holder }) },
      };
    });
  return {
    ...state,
    entities,
    ...(state.assetBindings && {
      assetBindings: state.assetBindings.filter(({ subjectId }) => subjectId !== objectId),
    }),
    ...(state.structuralRelationships && {
      structuralRelationships: state.structuralRelationships.filter(
        ({ fromId, toId }) => fromId !== objectId && toId !== objectId,
      ),
    }),
  };
}
