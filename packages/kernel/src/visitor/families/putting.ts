import type { ObjectId } from "@clockgrove/contracts";
import { burnedReason, isAsh } from "../ash.js";
import { bankPlacement } from "../banking.js";
import { promisedDenial } from "../characters.js";
import type { VisitorFamily } from "../family.js";
import { carriedLoad, fitDenial } from "../loads.js";
import type { PossessionAct } from "../possession-acts.js";
import { archetype, containerOpen } from "../possessions.js";
import { holdView } from "../reach.js";

/** Why the container can't be reached: it, or one it is inside, is shut, away or another's. */
function inaccessible(act: PossessionAct) {
  const { policy, entities, held, inventory, moving, container, refuse, local } = act;
  let closed: ObjectId | undefined;
  let ancestor = container;
  const seen = new Set<ObjectId>();
  while (ancestor) {
    const id = ancestor.objectId;
    if (
      seen.has(id) ||
      moving.has(id) ||
      !local(ancestor) ||
      (held.has(id) && !inventory.includes(id))
    )
      return refuse("inaccessible", "That container is inaccessible.");
    if (isAsh(act.state, id)) return refuse("inaccessible", burnedReason);
    if (!containerOpen(policy.mobility, ancestor)) {
      const kind = archetype(ancestor);
      if (!policy.mobility?.archetypes.some((a) => a.id === kind && a.container))
        return refuse("inaccessible", "That container is inaccessible.");
      closed = id;
    }
    seen.add(id);
    const next: ObjectId | undefined = ancestor.containment?.containerId;
    if (!next) break;
    ancestor = entities.get(next);
  }
  if (!ancestor || !container?.containment)
    return refuse("inaccessible", "That container is inaccessible.");
  if (closed) {
    const here = { ...act.visitor, personaId: act.visitor.asked?.by ?? act.visitor.personaId };
    return refuse("inaccessible", holdView(policy, act, here).openFirst(closed));
  }
  return undefined;
}

function placeInContainer(
  act: PossessionAct,
  action: { readonly objectId: ObjectId; readonly containerId: ObjectId },
) {
  const {
    policy,
    visitor,
    state,
    possessions,
    shared,
    entities,
    held,
    inventory,
    children,
    visitorBody,
    refuse,
    settled,
    carriedBy,
    placed,
    instead,
    knows,
  } = act;
  const object = entities.get(action.objectId)!;
  const { containerId: parent, ...base } = object.containment!;
  // A tied thing can normally be put down without first being picked up.
  const fromGround =
    (policy.carrying || act.tied) &&
    !held.has(object.objectId) &&
    !bankPlacement(policy, action.objectId, action.containerId);
  if (parent || (!inventory.includes(object.objectId) && !fromGround))
    return refuse("not-held", "You are not carrying that object.");
  const denied = inaccessible(act);
  if (denied) return denied;
  const container = act.container!;
  let root = container;
  while (root.containment?.containerId) root = entities.get(root.containment.containerId)!;
  // What someone about to go somewhere takes along was judged when they promised.
  const promised = promisedDenial(
    policy,
    state,
    root.objectId,
    knows(root.objectId) ? undefined : "Whoever has that",
  );
  if (promised) return refuse("inaccessible", promised);
  if ((children.get(container.objectId)?.length ?? 0) >= container.containment!.capacity)
    return refuse("full", "That container is full.");
  if (policy.carrying || act.tied) {
    const misfit = fitDenial(policy, state, object.objectId, container.objectId);
    if (misfit) return refuse("does-not-fit", `${misfit} ${instead(object.objectId)}`);
    if (carriedBy(container.objectId) === visitor.personaId) {
      const after = { ...state, entities: placed(container.objectId) };
      if (
        carriedLoad(
          policy,
          after,
          visitorBody,
          inventory.filter((id) => id !== object.objectId),
          shared,
        ).band === "too-much"
      )
        return refuse(
          "too-much",
          `That would be too much for you to carry. ${instead(object.objectId)}`,
        );
    }
  }
  return settled(
    object,
    { ...base, containerId: action.containerId },
    possessions.filter((p) => p.objectId !== object.objectId),
  );
}

function removeFromContainer(
  act: PossessionAct,
  action: { readonly objectId: ObjectId; readonly containerId: ObjectId },
) {
  const { visitor, possessions, entities, held, refuse, settled, tooMuchToLift } = act;
  const object = entities.get(action.objectId)!;
  const { containerId: parent, ...base } = object.containment!;
  if (held.has(object.objectId) || parent !== action.containerId)
    return refuse("wrong-placement", "That object is not available at that location.");
  const denied = inaccessible(act) ?? tooMuchToLift(object.objectId);
  if (denied) return denied;
  if (bankPlacement(act.policy, action.objectId, parent))
    return refuse("inaccessible", "That deposit is permanent.");
  return settled(object, base, [
    ...possessions.filter((p) => p.objectId !== object.objectId),
    { objectId: object.objectId, holder: { kind: "persona", personaId: visitor.personaId } },
  ]);
}

declare module "../family.js" {
  interface VisitorFamilies {
    putting: true;
  }
}

export const puttingFamily: VisitorFamily<"putting"> = {
  id: "putting",
  lengths: { placeInContainer: 10_000, removeFromContainer: 10_000 },
  possessions: { placeInContainer, removeFromContainer },
};
