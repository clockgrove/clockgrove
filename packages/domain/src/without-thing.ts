import type { ObjectId } from "@clockgrove/contracts";
import { entitiesInside, findEntity, withEntities } from "./entity-list.js";
import { withoutLiftsOf } from "./people.js";
import type { WorldState } from "./world.js";

/**
 * The state without the thing, whatever names it included: what it held takes its place, loose or in
 * the same container, and assets bound to it and its authored relationships go with it.
 */
export function withoutThing(state: WorldState, objectId: ObjectId): WorldState {
  const holder = findEntity(state.entities, objectId)?.containment?.containerId;
  const held = [...entitiesInside(state.entities, objectId)].map((id) => {
    const entity = findEntity(state.entities, id)!;
    const { containerId: _gone, ...rest } = entity.containment!;
    const containment = { ...rest, ...(holder !== undefined && { containerId: holder }) };
    return [id, { ...entity, containment }] as const;
  });
  const entities = withEntities(state.entities, [...held, [objectId, undefined]]);
  return {
    ...withoutLiftsOf(state, { objectId }),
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
