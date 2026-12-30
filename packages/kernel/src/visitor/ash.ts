import type { WorldEntity, WorldState } from "@clockgrove/domain";
import { ashMass } from "../elements.js";
import type { Item } from "./things.js";

type MaterialState = { readonly elements?: WorldState["elements"] };

/** Burnout leaves the entity in place, but none of its original uses survive. */
// package-export
export function isAsh(state: MaterialState, id: string) {
  return state.elements?.things[id]?.ash === true;
}

/** Look up an authored use only after the caller resolves the perceived item. */
// package-export
export function usableProperty<Key extends keyof Item>(
  state: MaterialState,
  item: Item | undefined,
  key: Key,
) {
  return item && !isAsh(state, item.id) ? item[key] : undefined;
}

// package-export
export function usableCondition(state: MaterialState, thing: WorldEntity | undefined) {
  return thing && !isAsh(state, thing.objectId) ? thing.useCondition : undefined;
}

/** Only physical handling (including division) can still use the residue count. */
// package-export
export function usableResource(state: MaterialState, thing: WorldEntity | undefined) {
  return thing && !isAsh(state, thing.objectId) ? thing.resource : undefined;
}

// package-export
export const burnedReason = "It has burned to ash.";

export const ashReason = "Only ash remains.";

export function ashUseDenial(state: MaterialState, first: string, second?: string) {
  if (isAsh(state, first) || (second !== undefined && isAsh(state, second)))
    return { ok: false, code: "unusable", reason: ashReason } as const;
  return undefined;
}

/** Only the fuel contributes to the residue. Stored units and contents do not. */
export function residueMass(fuel: WorldEntity | undefined, authoredMass: unknown) {
  const grams = fuel?.damage?.mass ?? authoredMass ?? fuel?.physics?.mass;
  return typeof grams === "number" ? ashMass(grams) : 0;
}
