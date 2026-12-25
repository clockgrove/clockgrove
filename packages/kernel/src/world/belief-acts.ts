import type { ObjectId } from "@clockgrove/contracts";
import {
  type BeliefActEventData,
  type BeliefActOutcome,
  isBeliefAct,
  sameCoordinates,
  shelterMatches,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import type { OutOfReach } from "./input.js";
import { active, children, entitiesById } from "./things.js";

/**
 * What comes of the act an actor has just arrived to do on its belief: here, and only here, the
 * belief meets the truth. Pure; the caller journals it as `belief.acted`.
 */
export function beliefActAt(
  state: WorldState,
  actor: WorldEntity,
  planId: string,
  outOfReach: OutOfReach | undefined,
): BeliefActEventData["payload"] {
  const { kind, targetObjectId, thingId, beliefRef } = actor.selectedAction ?? {};
  const byId = entitiesById(state.entities);
  const place = byId.get(targetObjectId ?? "");
  if (!isBeliefAct(kind) || place === undefined || thingId === undefined || beliefRef === undefined)
    throw new RangeError("arrival without the act on a belief it was for");
  const carried = new Set(outOfReach?.carried);
  /** The object and everything it is inside, innermost first. */
  const within = (id: string): readonly string[] => {
    const chain: string[] = [];
    let at: string | undefined = id;
    while (at !== undefined && !chain.includes(at)) {
      chain.push(at);
      at = byId.get(at)?.containment?.containerId;
    }
    return chain;
  };
  const visitorHas = (id: string): boolean => within(id).some((at) => carried.has(at));
  const accepts = (holder: WorldEntity, thing: WorldEntity): boolean =>
    active(holder) &&
    holder.containment !== undefined &&
    holder.spaceId === thing.spaceId &&
    children(state, holder.objectId).length < holder.containment.capacity &&
    !within(holder.objectId).includes(thing.objectId) &&
    !visitorHas(holder.objectId);

  const thing = byId.get(thingId);
  const outcome = ((): BeliefActOutcome => {
    if (thing === undefined || !active(thing) || visitorHas(thingId)) return "missing";
    if (kind === "put-thing") {
      if (thing.containment?.containerId !== actor.objectId) return "missing";
      return accepts(place, thing) ? "put" : "refused";
    }
    if (!isAt(thing, place)) return "missing";
    if (kind === "look-for") return "found";
    return movable(state, thing) &&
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
function isAt(thing: WorldEntity, place: WorldEntity): boolean {
  if (thing.spaceId !== place.spaceId) return false;
  const container = thing.containment?.containerId;
  if (container !== undefined) return container === place.objectId;
  return (
    thing.locationId === place.objectId ||
    (thing.pose.frameId === place.pose.frameId &&
      thing.pose.frameVersion === place.pose.frameVersion &&
      sameCoordinates(thing.pose.coordinates, place.pose.coordinates)) ||
    shelterMatches(thing, place)
  );
}

/** A thing to carry: no one, no food or water others walk to, and nothing the world stands on. */
function movable(state: WorldState, thing: WorldEntity): boolean {
  return (
    thing.containment !== undefined &&
    thing.needs === undefined &&
    thing.resource === undefined &&
    thing.shelter === undefined &&
    thing.portal === undefined &&
    thing.blockingRadius === undefined &&
    thing.movement?.status !== "active" &&
    !state.entities.some((entity) => entity.locationId === thing.objectId)
  );
}
