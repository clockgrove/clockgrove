import type { ObjectId } from "@clockgrove/contracts";
import {
  type BeliefActEventData,
  type BeliefActOutcome,
  isBeliefAct,
  isBuiltInKind,
  shelterMatches,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { needRoom } from "./executing.js";
import type { OutOfReach } from "./input.js";
import { harmsAnother } from "./ownership.js";
import {
  active,
  children,
  containmentPath,
  entitiesById,
  samePose,
  standsAtItsPose,
} from "./things.js";

/**
 * What comes of the act an actor has just arrived to do on its belief: here, and only here, the
 * belief meets the truth. Pure; the caller journals it as `belief.acted`.
 */
export function beliefActAt(
  state: WorldState,
  actor: WorldEntity,
  planId: string,
  outOfReach: OutOfReach | undefined,
  policy: Pick<WorldBehaviorPolicy, "ownership">,
): BeliefActEventData["payload"] {
  const { kind, targetObjectId, thingId, beliefRef } = actor.selectedAction ?? {};
  const byId = entitiesById(state.entities);
  const place = byId.get(targetObjectId ?? "");
  if (!isBeliefAct(kind) || place === undefined || thingId === undefined || beliefRef === undefined)
    throw new RangeError("arrival without the act on a belief it was for");
  // The place is in the actor's room, and a thing in any other is no more at the place than none.
  needRoom(actor.spaceId);
  const carried = new Set(outOfReach?.carried);
  const visitorHas = (id: string): boolean =>
    containmentPath(byId, id).some((at) => carried.has(at));
  const accepts = (holder: WorldEntity, thing: WorldEntity): boolean =>
    active(holder) &&
    holder.containment !== undefined &&
    holder.spaceId === thing.spaceId &&
    children(state, holder.objectId).length < holder.containment.capacity &&
    !containmentPath(byId, holder.objectId).includes(thing.objectId) &&
    !visitorHas(holder.objectId);

  // Someone may have carried the place itself off while the actor walked to it.
  const placeIsHere = standsAtItsPose(byId, place);
  const thing = byId.get(thingId);
  const outcome = ((): BeliefActOutcome => {
    if (thing === undefined || !active(thing) || visitorHas(thingId)) return "missing";
    if (kind === "put-thing") {
      if (thing.containment?.containerId !== actor.objectId) return "missing";
      return placeIsHere && accepts(place, thing) ? "put" : "refused";
    }
    if (!placeIsHere || !beliefPlaceMatches(thing, place)) return "missing";
    if (kind === "look-for") return "found";
    return movable(state, thing) &&
      !harmsAnother(state, policy, thingId, actor.objectId) &&
      outOfReach?.fixed.includes(thingId) !== true &&
      accepts(actor, thing)
      ? "taken"
      : "refused";
  })();
  return {
    actorId: actor.objectId,
    act: kind,
    objectId: thingId as ObjectId,
    placeId: place.objectId,
    outcome,
    beliefRef,
    planId,
  };
}

/** In the place, or, when nothing contains it, standing in it or where it stands. */
// package-export
export function beliefPlaceMatches(thing: WorldEntity, place: WorldEntity): boolean {
  if (thing.spaceId !== place.spaceId) return false;
  const container = thing.containment?.containerId;
  if (container !== undefined) return container === place.objectId;
  return (
    thing.locationId === place.objectId || samePose(thing, place) || shelterMatches(thing, place)
  );
}

/**
 * A thing to carry, an amount of a kind the pack declares included: no one, no food or water others
 * walk to, and nothing the world stands on.
 */
export function movable(state: WorldState, thing: WorldEntity): boolean {
  return (
    !thing.leftOnDeparture &&
    thing.containment !== undefined &&
    thing.actor === undefined &&
    (thing.resource === undefined || !isBuiltInKind(thing.resource.kind)) &&
    thing.shelter === undefined &&
    thing.portal === undefined &&
    thing.blockingRadius === undefined &&
    thing.movement?.status !== "active" &&
    !state.entities.some((entity) => entity.locationId === thing.objectId)
  );
}
