import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    carrying: true;
  }
  interface GuestLook {
    readonly abilities?: unknown;
    readonly gifts?: unknown;
    readonly loadGrams?: unknown;
    readonly carried?: unknown;
    readonly load?: unknown;
    /** What the looker holds, by the ids an act names. */
    readonly inventory?: readonly unknown[];
  }
}

export const carryingGuestFamily: GuestFamily<"carrying"> = {
  id: "carrying",
  look: {
    fields: {
      abilities: { order: 34, value: (seen) => seen.abilities },
      gifts: { order: 35, value: (seen) => seen.gifts },
      carried: { order: 35, value: (seen) => seen.carried },
      loadGrams: { order: 34, value: (seen) => seen.loadGrams },
      load: { order: 34, value: (seen) => seen.load },
      inventory: {
        order: 35,
        value: ({ inventory }) =>
          Array.isArray(inventory) && inventory.length > 0 ? inventory : undefined,
      },
    },
  },
  commands: {
    "visitor.mobility": {
      partitionRevision: true,
      performed({ payload }) {
        const action = message(payload?.action);
        if (typeof action?.objectId !== "string") return undefined;
        if (action.kind === "pickup" || action.kind === "drop")
          return { kind: action.kind, target: action.objectId };
        if (action.kind === "placeInContainer") return { kind: "put", target: action.objectId };
        return undefined;
      },
    },
  },
};
