import type { ObjectId } from "@clockgrove/contracts";
import {
  type ClaimLapsedPayload,
  type ClaimStanding,
  commonsStanding,
  ownerId,
  ownerOf,
  plotHolder,
  spaceOccupied,
  type WorldBehaviorPolicy,
  type WorldClaim,
  type WorldState,
} from "@clockgrove/domain";
import { needRoom } from "./executing.js";
import { active } from "./things.js";

export function plotNamed(policy: WorldBehaviorPolicy, plotId: string) {
  return policy.plots?.entries.find((entry) => entry.id === plotId);
}
/** The plot commands that may count as tending, and the act a pack names each by. */
export const TENDING_ACTS = {
  "plot.claim": "claim",
  "plot.grant": "allow",
  "plot.water": "water",
  "plot.harvest": "harvest",
  "plot.clear": "clear",
  "plot.plant": "plant",
} as const;
/** The events each tending act journals just before its `claim.tended`. */
export const TENDED_AFTER: Readonly<Record<string, readonly string[]>> = {
  claim: ["plot.claimed"],
  allow: ["plot.granted"],
  water: ["plot.watered"],
  harvest: ["resource.transferred", "plot.seeds-gathered"],
  clear: ["plot.cleared"],
  plant: ["plot.planted"],
};
/**
 * What becomes of a plot when its claim ends under `standing`: a crop restarts only while its plant
 * is active, and loses the food it holds.
 */
export function plotEnd(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  plotId: string,
  standing: ClaimStanding = "stays",
) {
  const objectId = plotNamed(policy, plotId)!.plantId as ObjectId;
  const plant = state.entities.find((entry) => entry.objectId === objectId);
  if (standing !== "restarts" || plant === undefined || !active(plant))
    return { plotId, objectId, standing: "stays" as const };
  const quantity = plant.resource?.quantity ?? 0;
  return {
    plotId,
    objectId,
    standing: "restarts" as const,
    ...(quantity === 0 ? {} : { lost: { quantity } }),
  };
}
/** The `claim.lapsed` payload of a claim nobody tended: who held it, its last tending, its end. */
export function claimLapse(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  { place, id, tendedAt, tendedBy, act, standing }: WorldClaim,
): ClaimLapsedPayload {
  const cause = { tendedAt, tendedBy, act };
  if (place === "plot") {
    const holder = plotHolder(policy, state, id);
    const holders = holder === undefined ? [] : Object.values(holder);
    return {
      place,
      holders,
      ...cause,
      ...plotEnd(state, policy, id, standing),
      ...(holder !== undefined && "personaId" in holder && { offersStand: true as const }),
    };
  }
  if (place === "thing") {
    const { owner } = ownerOf(state, policy.ownership, id) ?? {};
    const holders = owner ? [ownerId(owner)] : [];
    return { place, objectId: id, holders, ...cause, standing: "stays" };
  }
  const holders = state.commons?.owners.find((entry) => entry.spaceId === id)?.personaIds ?? [];
  const ends =
    state.commons === undefined || standing !== "clears"
      ? "stays"
      : commonsStanding(state.commons, id, standing, () => {
          needRoom(id);
          return spaceOccupied(state, id);
        });
  return { place, spaceId: id, holders: [...holders], ...cause, standing: ends };
}
