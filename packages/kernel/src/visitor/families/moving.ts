import type { ObjectId } from "@clockgrove/contracts";
import { goneTo, validateWorldState, type WorldEntity, withContents } from "@clockgrove/domain";
import { carrierDenial } from "../carriers.js";
import { climbDenial, heldByCharacter, onLead, personName, staysInRoom } from "../characters.js";
import type { VisitorFamily } from "../family.js";
import { passageHeld } from "../fastenings.js";
import { bodyKind, bodyOf, wayDenial } from "../loads.js";
import type { PossessionAct } from "../possession-acts.js";
import type { MobilityAction } from "../possessions.js";
import { supportedExit } from "../spans.js";
import { heldWords } from "../ways.js";

/**
 * What a visitor carries goes with them into the next room, as do the animals they lead and all
 * those carry. A character asked to go is the visitor here, and one of those who walk.
 */
function crossSpace(act: PossessionAct, action: MobilityAction & { readonly kind: "crossSpace" }) {
  const {
    policy,
    visitor,
    state,
    possessions,
    shared,
    entities,
    inventory,
    moving,
    children,
    objects,
    visitorBody,
    examine,
    refuse,
    accept,
    permits,
    knows,
  } = act;
  const { spaceId } = visitor;
  const frame = state.spatialFrames.find((frame) => frame.frameId === action.frameId);
  if (
    !frame ||
    objects.some((entity) => entity.movement?.status === "active") ||
    inventory.some((id) => entities.get(id)?.containment?.containerId)
  )
    return refuse("invalid-crossing", "The carried objects cannot enter this room.");
  const exit = policy.spaces
    .find(({ id }) => id === spaceId)
    ?.exits.find(({ name }) => name === action.exit);
  if (exit && passageHeld(policy, state, spaceId, exit.name))
    return refuse(
      "fastened",
      heldWords(policy, spaceId, exit.name, { ...visitor, state, possessions }),
    );
  const led = onLead(state, spaceId, inventory);
  const self = visitor.asked && entities.get(visitor.personaId as string as ObjectId);
  if (visitor.resident && self) {
    if (staysInRoom(policy, self)) return refuse("space-only", "You cannot leave this room.");
    const denied = exit && climbDenial(policy, self, exit);
    if (denied) return refuse("will-not-climb", denied);
  }
  const walkers = self ? [self, ...led] : led;
  const cargo = (walker: WorldEntity): readonly ObjectId[] => [
    ...(children.get(walker.objectId) ?? []),
    ...(walker === self ? inventory : heldByCharacter(possessions, walker.objectId)),
  ];
  // The lead may be picked up by someone who never found the animal, which is then not named.
  const called = ({ objectId }: WorldEntity) =>
    knows(objectId) ? personName(policy, objectId) : "What you lead";
  const borne = walkers.flatMap(cargo);
  if (
    exit?.way?.emptyHanded &&
    (inventory.length || shared.length || borne.length || visitor.alongside?.length)
  )
    return refuse("policy-denied", "You must carry nothing to go that way.");
  if (policy.carrying && exit) {
    const travel = carrierDenial(
      policy,
      state,
      visitorBody,
      inventory,
      visitor.alongside ?? [],
      action.spaceId,
      supportedExit(policy, state, spaceId, exit).way,
    );
    if (travel) return refuse(travel.code, travel.reason);
    const denied = wayDenial(
      policy,
      state,
      visitorBody,
      inventory,
      exit,
      { from: spaceId, to: action.spaceId },
      (id) => permits(id),
      shared,
      [...(visitor.alongside ?? []), ...borne],
    );
    if (denied) return refuse(denied.code, denied.reason);
  }
  if (led.some((animal) => staysInRoom(policy, animal)))
    return refuse(
      "space-only",
      "What you lead must stay in this room. You could let go of the lead.",
    );
  if (exit)
    for (const animal of led) {
      const denied = climbDenial(policy, animal, exit, called(animal));
      if (denied)
        return refuse(
          "will-not-climb",
          `${denied} You could let go of the lead, stay here, or look for another way.`,
        );
    }
  if (policy.carrying && exit)
    for (const walker of walkers) {
      // They bear it already, on their back if not in their hands, so only the way is judged.
      const body = { ...bodyOf(policy, bodyKind(walker)), hands: Number.POSITIVE_INFINITY };
      const ways = { from: spaceId, to: action.spaceId };
      const denied = wayDenial(policy, state, body, cargo(walker), exit, ways, () => false);
      if (denied)
        return refuse(
          denied.code,
          `${called(walker)} cannot take ${exit.name} with what they carry. You could let go of the lead.`,
        );
    }
  const things = new Set([...moving, ...(withContents(state.entities, borne) as Set<ObjectId>)]);
  const { refusal, objects: carried, evidence } = examine(things);
  if (refusal)
    return self
      ? refusal
      : { ...refusal, reason: `${refusal.reason} You could let go of the lead.` };
  if (carried.some((entity) => entity.movement?.status === "active"))
    return refuse("invalid-crossing", "The carried objects cannot enter this room.");
  const going = new Set<string>([...things, ...walkers.map(({ objectId }) => objectId)]);
  const kept = ({ containment }: WorldEntity) =>
    containment?.containerId !== undefined && !going.has(containment.containerId);
  if (walkers.some(kept))
    return refuse(
      "invalid-crossing",
      "What you lead is inside something that stays here. You could let go of the lead.",
    );
  const pose = { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin };
  const result = accept(
    state.entities.map((entity) =>
      going.has(entity.objectId) ? goneTo(entity, action.spaceId, pose) : entity,
    ),
    possessions,
  );
  // Actors left behind may still occupy a carried shelter or target a departing object.
  try {
    validateWorldState(result.state);
  } catch {
    return refuse("invalid-crossing", "The carried objects cannot enter this room.");
  }
  return { ...result, ...evidence, objectIds: [...going] as typeof result.objectIds };
}

declare module "../family.js" {
  interface VisitorFamilies {
    moving: true;
  }
}

export const movingFamily: VisitorFamily<"moving"> = {
  id: "moving",
  lengths: { join: 0, leave: 0, move: 60_000 },
  possessions: { crossSpace },
};
