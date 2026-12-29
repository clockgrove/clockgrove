import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
import { residentWay } from "./characters.js";
import { walkMarks } from "./footprints.js";
import { bodyKind, type CarryingMap } from "./loads.js";

/** A destination-only walk takes the first usable way there. */
export function residentTracks(
  policy: CarryingMap | undefined,
  state: WorldState,
  actor: WorldEntity | undefined,
  spaceId: SpaceId,
  inventory: readonly ObjectId[],
  { crossing, exit }: { crossing?: "departs" | "arrives"; exit?: string | undefined } = {},
) {
  if (!policy?.facts || !actor) return {};
  const fromSpaceId = actor.spaceId;
  const way =
    exit ??
    residentWay(
      policy,
      state,
      actor,
      spaceId,
      [{ body: actor, cargo: inventory.filter((id) => id !== actor.objectId) }],
      { arriving: crossing === "arrives" },
    )?.name;
  return way
    ? walkMarks(
        policy,
        state,
        { kind: "moved", fromSpaceId, spaceId, exit: way, ...(crossing && { crossing }) },
        bodyKind(actor),
        inventory,
      )
    : {};
}
