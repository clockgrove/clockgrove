// package-export: *

import type { ObjectId } from "@clockgrove/contracts";
import { claimOn, endedClaims, withClaims } from "./claims.js";
import { entitiesInside, findEntity, withEntities } from "./entity-list.js";
import { bracesAfter } from "./fastenings.js";
import { withoutLiftsOf } from "./people.js";
import { stoppedWalk } from "./spatial/reduce.js";
import { scriptedAbout } from "./utility/utility.js";
import type { WorldEntity, WorldState } from "./world.js";

/**
 * The state once nobody can go to `gone` any more: whoever chose one of them stops on the way and
 * chooses anew, and whoever sheltered in one is in no shelter. Those in `gone` keep what they name.
 */
export function withoutChoicesOf(state: WorldState, gone: ReadonlySet<string>): WorldState {
  const names = (id: string | undefined) => id !== undefined && gone.has(id);
  const changed = state.entities.flatMap((entity) => {
    const { locationId, selectedAction, ...rest } = entity;
    const sheltered = names(locationId);
    const chosen = names(selectedAction?.targetObjectId) || names(selectedAction?.thingId);
    if (gone.has(entity.objectId) || !(sheltered || chosen)) return [];
    const left: WorldEntity = {
      ...rest,
      ...(locationId !== undefined && !sheltered && { locationId }),
      ...(selectedAction && !chosen && { selectedAction }),
    };
    return [[entity.objectId, chosen ? stoppedWalk(state, left) : left] as const];
  });
  return changed.length ? { ...state, entities: withEntities(state.entities, changed) } : state;
}

/**
 * The state without the thing, whatever names it included: what it held takes its place, loose or in
 * the same container, and assets bound to it, its authored relationships and a claim on it go with it.
 * Whoever had chosen it, or sheltered in it, chooses anew, and no scripted belief is about it.
 */
export function withoutThing(state: WorldState, objectId: ObjectId): WorldState {
  const holder = findEntity(state.entities, objectId)?.containment?.containerId;
  const held = [...entitiesInside(state.entities, objectId)].map((id) => {
    const entity = findEntity(state.entities, id)!;
    const { containerId: _gone, ...rest } = entity.containment!;
    const containment = { ...rest, ...(holder !== undefined && { containerId: holder }) };
    return [id, { ...entity, containment }] as const;
  });
  const { entities } = withoutChoicesOf(
    { ...state, entities: withEntities(state.entities, [...held, [objectId, undefined]]) },
    new Set([objectId]),
  );
  const unclaimed =
    claimOn(state, "thing", objectId) === undefined
      ? state
      : withClaims(state, endedClaims(state.claims, "thing", objectId));
  return bracesAfter(state, {
    ...withoutLiftsOf(unclaimed, { objectId }),
    entities,
    ...(state.scriptedCognition && {
      scriptedCognition: scriptedAbout(state.scriptedCognition, (id) => id !== objectId),
    }),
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
