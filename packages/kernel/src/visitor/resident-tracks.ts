import type { SpaceId } from "@clockgrove/contracts";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
import { wayHelpDenial } from "../together.js";
import { passageHeld } from "./fastenings.js";
import { walkMarks } from "./footprints.js";
import { bodyKind, type CarryingMap } from "./loads.js";

/** A destination-only walk takes the first usable way there. */
export function residentTracks(
  policy: CarryingMap | undefined,
  state: WorldState,
  actor: WorldEntity | undefined,
  spaceId: SpaceId,
  inventory: readonly string[],
  crossing?: "departs" | "arrives",
) {
  if (!policy?.facts || !actor) return {};
  const fromSpaceId = actor.spaceId;
  const way = policy.spaces
    .find((room) => room.id === fromSpaceId)
    ?.exits.find(
      (exit) =>
        exit.to === spaceId &&
        !wayHelpDenial(exit) &&
        (crossing === "arrives" || !passageHeld(policy, state, fromSpaceId, exit.name)),
    );
  return way
    ? walkMarks(
        policy,
        state,
        { kind: "moved", fromSpaceId, spaceId, exit: way.name, ...(crossing && { crossing }) },
        bodyKind(actor),
        inventory,
      )
    : {};
}
