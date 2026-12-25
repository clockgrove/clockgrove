import { type KnownOrder, knownOrders } from "@clockgrove/kernel";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    ordering: true;
  }
  interface LookFields {
    /** The orders the looker gave, with the word of each that reached them; no order, no field. */
    readonly orders: readonly KnownOrder[];
  }
}

export const orderingLookFamily: LookFamily<"ordering"> = {
  id: "ordering",
  looks: [
    {
      order: 75,
      show({ view, state, watching, visitor, sight: { policy } }) {
        if (watching) return {};
        const orders = knownOrders(policy, state, visitor.personaId, view.spaceId);
        return orders.length > 0 ? { orders } : {};
      },
    },
  ],
};
