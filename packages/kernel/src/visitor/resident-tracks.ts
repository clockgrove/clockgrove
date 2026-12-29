import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import { findEntity, type WorldEntity, type WorldState } from "@clockgrove/domain";
import { residentWay } from "./characters.js";
import { walkMarks } from "./footprints.js";
import { bodyKind, type CarryingMap } from "./loads.js";

// Order moves include descendants. Each cargo root already weighs everything inside it.
function cargoRoots(state: WorldState, actor: WorldEntity, inventory: readonly ObjectId[]) {
  const cargo = new Set<string>(inventory);
  cargo.delete(actor.objectId);
  return inventory.filter((id) => {
    if (id === actor.objectId) return false;
    const parent = findEntity(state.entities, id)?.containment?.containerId;
    return parent === undefined || !cargo.has(parent);
  });
}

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
  let way = exit;
  if (way === undefined) {
    const cargo = cargoRoots(state, actor, inventory);
    const own = cargo.filter(
      (id) => findEntity(state.entities, id)?.containment?.containerId !== actor.objectId,
    );
    way = residentWay(policy, state, actor, spaceId, [{ body: actor, cargo, own }], {
      arriving: crossing === "arrives",
    })?.name;
  }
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
