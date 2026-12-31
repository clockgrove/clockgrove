import type { WorldPersonaId } from "@clockgrove/contracts";
import {
  findEntity,
  hasCharacter,
  ownerOf,
  sameOwner,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { usableResource } from "../visitor/ash.js";
import { availableForExchange } from "./things.js";

type Stall = NonNullable<WorldState["stalls"]>[number];

export function pile(state: WorldState, id: string, space: string) {
  const thing = findEntity(state.entities, id);
  return thing &&
    availableForExchange(thing) &&
    !hasCharacter(thing) &&
    thing.spaceId === space &&
    !thing.containment?.containerId &&
    !state.ecology?.plants.some((row) => row.objectId === id) &&
    usableResource(state, thing)
    ? thing
    : undefined;
}

/** Departing drops everything in hand. A stall stands on the owner's own loose piles. */
export function standingStall(
  state: WorldState,
  policy: WorldBehaviorPolicy["ownership"],
  row: Stall,
) {
  if (row.until && BigInt(row.until) <= state.simulationTime) return false;
  const owner = { kind: "persona", personaId: row.personaId as WorldPersonaId } as const;
  return [row.stockId, row.tillId].every((id) => {
    const thing = pile(state, id, row.spaceId);
    const supply = usableResource(state, thing);
    if (!thing || thing.heldBy) return false;
    const found = ownerOf(state, policy, id);
    return (
      found?.on === id &&
      sameOwner(found.owner, owner) &&
      (id === row.stockId
        ? supply?.kind === row.kind && supply.quantity > 0
        : supply?.kind === row.money)
    );
  });
}
