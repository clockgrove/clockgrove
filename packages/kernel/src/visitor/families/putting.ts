import type { ObjectId } from "@clockgrove/contracts";
import { promisedDenial } from "../characters.js";
import type { VisitorFamily } from "../family.js";
import { carriedLoad, fitDenial } from "../loads.js";
import type { PossessionAct } from "../possession-acts.js";
import { containerOpen } from "../possessions.js";
import { closedAround, holdView } from "../reach.js";

/** Why the container can't be reached: it, or one it is inside, is shut, away or another's. */
function inaccessible(act: PossessionAct) {
  const { policy, entities, held, inventory, moving, container, refuse, local } = act;
  if (container && local(container)) {
    const current = { state: act.state, possessions: act.possessions };
    const here = { ...act.visitor, personaId: act.visitor.asked?.by ?? act.visitor.personaId };
    const reason = closedAround(policy, current, here, container.objectId);
    if (reason) return refuse("inaccessible", reason);
    if (
      !containerOpen(policy.mobility, container) &&
      policy.mobility?.archetypes.some(
        (a) => a.id === container.archetypeId.split("@")[0] && a.container,
      )
    )
      return refuse("inaccessible", holdView(policy, current, here).openFirst(container.objectId));
  }
  let ancestor = container;
  const seen = new Set<ObjectId>();
  while (ancestor) {
    const id = ancestor.objectId;
    if (
      seen.has(id) ||
      moving.has(id) ||
      !local(ancestor) ||
      !containerOpen(policy.mobility, ancestor) ||
      (held.has(id) && !inventory.includes(id))
    )
      return refuse("inaccessible", "That container is inaccessible.");
    seen.add(id);
    const next: ObjectId | undefined = ancestor.containment?.containerId;
    if (!next) break;
    ancestor = entities.get(next);
  }
  if (!ancestor || !container?.containment)
    return refuse("inaccessible", "That container is inaccessible.");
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
  if (
    parent ||
    (!inventory.includes(object.objectId) &&
      // A carrying world lets a visitor heave a loose thing straight into a container at hand.
      !(policy.carrying && !held.has(object.objectId)))
  )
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
  if (policy.carrying) {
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
