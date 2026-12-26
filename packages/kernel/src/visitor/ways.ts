// package-export: *

import { passageHeld } from "./fastenings.js";

import { decodeOpaqueId, type SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import type { VisitorObserver, VisitorTransition } from "./knowledge.js";
import { visitorDark } from "./light.js";
import type { VisitorMap } from "./map.js";
import {
  entryDenial,
  notJoined,
  remembersVisitorExit,
  unknownSpace,
  type VisitorRefusal,
} from "./rooms.js";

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
  if (visitor && passageHeld(policy, visitor.state, anchor, exit.name))
    return { ok: false, code: "fastened", reason: "That way is held shut." };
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
