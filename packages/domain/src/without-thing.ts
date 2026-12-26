// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import { claimOn, endedClaims, withClaims } from "./claims.js";
import { entitiesInside, findEntity, withEntities } from "./entity-list.js";
import { bracesAfter } from "./fastenings.js";
import { withoutLiftsOf } from "./people.js";
import type { WorldState } from "./world.js";

/**
 * The state without the thing, whatever names it included: what it held takes its place, loose or in
 * the same container, and assets bound to it, its authored relationships and a claim on it go with it.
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
  const unclaimed =
    claimOn(state, "thing", objectId) === undefined
      ? state
      : withClaims(state, endedClaims(state.claims, "thing", objectId));
  return bracesAfter(state, {
    ...withoutLiftsOf(unclaimed, { objectId }),
    entities,
    ...(state.assetBindings && {
      assetBindings: state.assetBindings.filter(({ subjectId }) => subjectId !== objectId),
    }),
    ...(state.structuralRelationships && {
      structuralRelationships: state.structuralRelationships.filter(
        ({ fromId, toId }) => fromId !== objectId && toId !== objectId,
      ),
    }),
  });
}
