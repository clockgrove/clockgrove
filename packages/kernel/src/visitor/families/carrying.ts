import type { ObjectId } from "@clockgrove/contracts";
import { handsOnWays } from "@clockgrove/domain";
import { giftDenial } from "../characters.js";
import type { VisitorFamily } from "../family.js";
import {
  bodyKind,
  bodyOf,
  carriedLoad,
  freeHands,
  thingName,
  VISITOR_BODY_KIND,
} from "../loads.js";
import { type PossessionAct, sharedBy } from "../possession-acts.js";
import type { MobilityAction } from "../possessions.js";
import { visitorConditionDenial } from "../reach.js";
import { recalledThing } from "../recall.js";
import { visitorConditionsOf } from "../things.js";

function pickUp(act: PossessionAct, action: { readonly objectId: ObjectId }) {
  const { visitor, possessions, entities, held, refuse, settled, tooMuchToLift } = act;
  const object = entities.get(action.objectId)!;
  const { containerId: parent, ...base } = object.containment!;
  if (held.has(object.objectId) || parent !== undefined)
    return refuse("wrong-placement", "That object is not available at that location.");
  const rule = visitorConditionsOf(act.policy, object.objectId).find(
    (row) => row.state === "picked-up",
  );
  if (rule) {
    const denied = visitorConditionDenial(
      act.policy,
      act.state,
      visitor.spaceId,
      visitor.senses,
      rule,
      "pickup",
    );
    if (denied) return refuse(denied.code, denied.reason);
  }
  const tooMuch = tooMuchToLift(object.objectId);
  if (tooMuch) return tooMuch;
  return settled(object, base, [
    ...possessions.filter((p) => p.objectId !== object.objectId),
    { objectId: object.objectId, holder: { kind: "persona", personaId: visitor.personaId } },
  ]);
}

function drop(act: PossessionAct, action: { readonly objectId: ObjectId }) {
  const { possessions, entities, inventory, refuse, settled } = act;
  const object = entities.get(action.objectId)!;
  const { containerId: parent, ...base } = object.containment!;
  if (parent || !inventory.includes(object.objectId))
    return refuse("not-held", "You are not carrying that object.");
  return settled(
    object,
    base,
    possessions.filter((p) => p.objectId !== object.objectId),
  );
}

function give(act: PossessionAct, action: MobilityAction & { readonly kind: "give" }) {
  const { policy, visitor, state, possessions, entities, held, inventory, refuse, settled, local } =
    act;
  const { personaId } = visitor;
  const object = entities.get(action.objectId)!;
  const { containerId: parent, ...base } = object.containment!;
  if (parent || !inventory.includes(object.objectId))
    return refuse("not-held", "You are not carrying that object.");
  const recipient = action.recipient;
  const reserved = action.recipientSteadying ?? handsOnWays(state, recipient);
  if (policy.carrying || (state.waySupport && reserved)) {
    const character = recipient.kind === "character" && entities.get(recipient.objectId);
    const kind = character ? bodyKind(character) : VISITOR_BODY_KIND;
    const theirs = possessions.flatMap(({ objectId, holder }) =>
      (holder.kind === "persona" &&
        recipient.kind === "persona" &&
        holder.personaId === recipient.personaId) ||
      (holder.kind === "character" &&
        recipient.kind === "character" &&
        holder.objectId === recipient.objectId)
        ? [objectId]
        : [],
    );
    if (
      (recipient.kind === "persona" || character) &&
      carriedLoad(
        policy,
        state,
        freeHands(bodyOf(policy, kind), reserved),
        [...theirs, object.objectId],
        action.recipientShared ?? sharedBy(state, recipient),
      ).band === "too-much"
    )
      return refuse(
        "too-much",
        `They cannot carry ${thingName(policy, object.objectId)} as well. You could keep it instead.`,
      );
  }
  if (recipient.kind === "character") {
    const actor = entities.get(recipient.objectId);
    if (
      !actor ||
      !local(actor) ||
      (!action.hold &&
        (!(actor.needs || actor.conversationMode) ||
          !policy.mobility?.acceptsGifts.includes(actor.objectId))) ||
      actor.containment?.containerId ||
      held.has(actor.objectId)
    )
      return refuse("gift-refused", "That character cannot accept this gift here.");
    const declined = action.hold ? undefined : giftDenial(policy, state, actor, object);
    if (declined) return refuse("gift-refused", declined);
  } else if (
    recipient.personaId === personaId ||
    !visitor.presentPersonas.includes(recipient.personaId)
  ) {
    return refuse("absent", "Choose another visitor in this room.");
  }
  return settled(object, base, [
    ...possessions.filter((p) => p.objectId !== object.objectId),
    { objectId: object.objectId, holder: recipient },
  ]);
}

function recall(act: PossessionAct, { objectId }: { objectId: ObjectId }) {
  const { state, policy, entities, objects, accept, moving, possessions, refuse } = act;
  const home = entities.get(objectId)?.recall?.home;
  const room = policy.spaceDefinitions.find((r) => r.id === home);
  const frame = room?.frame?.frameId ?? home;
  if (
    !home ||
    !frame ||
    !state.spatialFrames.some((f) => f.frameId === frame) ||
    objects.some((o) => o.movement?.status === "active")
  )
    return refuse("unavailable", "That cannot return now.");
  return accept(
    state.entities.map((e) => (moving.has(e.objectId) ? recalledThing(state, e, home, frame) : e)),
    possessions.filter((p) => p.objectId !== objectId),
  );
}

declare module "../family.js" {
  interface VisitorFamilies {
    carrying: true;
  }
}

export const carryingFamily: VisitorFamily<"carrying"> = {
  id: "carrying",
  lengths: { recall: 10_000, pickup: 10_000, drop: 10_000, give: 10_000 },
  possessions: { recall, pickup: pickUp, drop, give },
};
