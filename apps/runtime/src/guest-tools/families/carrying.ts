import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    carrying: true;
  }
  interface GuestLook {
    /** What the looker holds, by the ids an act names. */
    readonly inventory?: readonly unknown[];
  }
}

export const carryingGuestFamily: GuestFamily<"carrying"> = {
  id: "carrying",
  look: {
    fields: {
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
        return action?.kind === "pickup" && typeof action.objectId === "string"
          ? { kind: "pickup", target: action.objectId }
          : undefined;
      },
    },
  },
};
