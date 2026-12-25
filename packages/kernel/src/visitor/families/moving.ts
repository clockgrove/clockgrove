import type { SpaceId } from "@clockgrove/contracts";
import { goneTo, validateWorldState, withContents } from "@clockgrove/domain";
import { climbDenial, heldByCharacter, onLead, staysInRoom } from "../characters.js";
import type { VisitorFamily } from "../family.js";
import { placeAfter, placeBefore, type VisitorTransition } from "../knowledge.js";
import { wayDenial } from "../loads.js";
import type { PossessionAct } from "../possession-acts.js";
import type { MobilityAction } from "../possessions.js";

/** Fold a recorded fact without reapplying today's pack policy. */
export function replayVisitorTransition(
  anchor: SpaceId | null,
  transition: VisitorTransition,
):
  | { readonly ok: true; readonly spaceId: SpaceId | null }
  | { readonly ok: false; readonly code: "discontinuous-history" } {
  return anchor === placeBefore(transition)
    ? { ok: true, spaceId: placeAfter(transition) }
    : { ok: false, code: "discontinuous-history" };
}

/** What a visitor carries goes with them into the next room, as do the animals they lead. */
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
    objects,
    visitorBody,
    refuse,
    accept,
    permits,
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
  if (policy.carrying && exit) {
    const denied = wayDenial(
      policy,
      state,
      visitorBody,
      inventory,
      exit,
      { from: spaceId, to: action.spaceId },
      (id) => permits(id),
      shared,
      visitor.alongside,
    );
    if (denied) return refuse(denied.code, denied.reason);
  }
  const led = onLead(state, spaceId, inventory);
  if (led.some((animal) => staysInRoom(policy, animal)))
    return refuse(
      "space-only",
      "What you lead must stay in this room. You could let go of the lead.",
    );
  if (exit)
    for (const animal of led) {
      const denied = climbDenial(policy, animal, exit);
      if (denied)
        return refuse(
          "will-not-climb",
          `${denied} You could let go of the lead, stay here, or look for another way.`,
        );
    }
  const going = new Set<string>([
    ...moving,
    ...withContents(
      state.entities,
      led.flatMap(({ objectId }) => [objectId, ...heldByCharacter(possessions, objectId)]),
    ),
  ]);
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
  return { ...result, objectIds: [...going] as typeof result.objectIds };
}

declare module "../family.js" {
  interface VisitorFamilies {
    moving: true;
  }
}

export const movingFamily: VisitorFamily<"moving"> = { id: "moving", possessions: { crossSpace } };
