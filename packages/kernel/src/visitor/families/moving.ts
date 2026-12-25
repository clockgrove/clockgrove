import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import { validateWorldState, type WorldState } from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";
import {
  placeAfter,
  placeBefore,
  type VisitorObserver,
  type VisitorTransition,
} from "../knowledge.js";
import { visitorDark } from "../light.js";
import { wayDenial } from "../loads.js";
import type { VisitorMap } from "../map.js";
import type { PossessionAct } from "../possession-acts.js";
import type { MobilityAction } from "../possessions.js";
import {
  entryDenial,
  notJoined,
  remembersVisitorExit,
  unknownSpace,
  type VisitorRefusal,
} from "../rooms.js";

/** Resolve an authorized action against the latest anchor. Resuming emits no transition. */
export function decideVisitorAction(
  policy: VisitorMap,
  anchor: SpaceId | null,
  action:
    | { readonly kind: "join" }
    | { readonly kind: "leave" }
    | { readonly kind: "move"; readonly exit: string },
  visitor?: VisitorObserver & { readonly state: WorldState },
):
  | VisitorRefusal
  | {
      readonly ok: true;
      readonly spaceId: SpaceId;
      readonly transition: VisitorTransition | null;
    } {
  if (anchor === null) {
    if (action.kind !== "join") return notJoined;
    const spaceId = decodeOpaqueId(policy.entrySpaceId, "SpaceId");
    return { ok: true, spaceId, transition: { kind: "joined", spaceId } };
  }
  if (action.kind === "leave")
    return { ok: true, spaceId: anchor, transition: { kind: "left", spaceId: anchor } };
  const current = policy.spaces.find(({ id }) => id === anchor);
  if (!current) return unknownSpace;
  if (action.kind === "join") {
    if (current.denyEntry !== undefined) return entryDenial(current.denyEntry);
    return { ok: true, spaceId: anchor, transition: null };
  }
  const exit = current.exits.find(({ name }) => name === action.exit);
  if (
    visitorDark(policy, anchor, visitor?.state, visitor?.senses) &&
    !exit?.lit &&
    !(visitor && exit && remembersVisitorExit(policy, visitor, current, exit))
  )
    return { ok: false, code: "too-dark", reason: "It is too dark to find that way." };
  if (!exit) return { ok: false, code: "no-exit", reason: "There is no such exit here." };
  const destination = policy.spaces.find(({ id }) => id === exit.to);
  if (!destination) return unknownSpace;
  if (destination.denyEntry !== undefined) return entryDenial(destination.denyEntry);
  const spaceId = decodeOpaqueId(destination.id, "SpaceId");
  return {
    ok: true,
    spaceId,
    transition: { kind: "moved", fromSpaceId: anchor, exit: exit.name, spaceId },
  };
}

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

/** What a visitor carries goes with them into the next room. */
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
  const pose = { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin };
  const result = accept(
    state.entities.map((entity) => {
      if (!moving.has(entity.objectId)) return entity;
      const { locationId: _location, movement: _route, ...item } = entity;
      return { ...item, spaceId: action.spaceId, pose };
    }),
    possessions,
  );
  // Actors left behind may still occupy a carried shelter or target a departing object.
  try {
    validateWorldState(result.state);
  } catch {
    return refuse("invalid-crossing", "The carried objects cannot enter this room.");
  }
  return result;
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
