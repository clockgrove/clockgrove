import type { WorldEntity, WorldState } from "@clockgrove/domain";
import { ashMass } from "../elements.js";

/** Burnout leaves the entity in place, but none of its original uses survive. */
export function isAsh(state: WorldState, id: string) {
  return state.elements?.things[id]?.ash === true;
}

export const ashReason = "Only ash remains.";

export function ashUseDenial(state: WorldState, first: string, second?: string) {
  if (isAsh(state, first) || (second !== undefined && isAsh(state, second)))
    return { ok: false, code: "unusable", reason: ashReason } as const;
  return undefined;
}

/** Only the fuel contributes to the residue. Stored units and contents do not. */
export function residueMass(fuel: WorldEntity | undefined, authoredMass: unknown) {
  const grams = fuel?.damage?.mass ?? authoredMass ?? fuel?.physics?.mass;
  return typeof grams === "number" ? ashMass(grams) : 0;
}
