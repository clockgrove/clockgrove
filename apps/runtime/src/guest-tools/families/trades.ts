import type { GuestFamily } from "../family.js";
import { text } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    trades: true;
  }
}

const quantity = { type: "integer", minimum: 1 } as const;

export const tradesGuestFamily: GuestFamily<"trades"> = {
  id: "trades",
  commons: {
    order: 30,
    actions: {
      "trade-offer": {
        fields: ["to", "give", "want"],
        optional: ["giveQuantity", "wantQuantity"],
      },
      "trade-accept": { fields: ["tradeId"] },
      "trade-decline": { fields: ["tradeId"] },
      "trade-withdraw": { fields: ["tradeId"] },
    },
    schemas: { give: text, giveQuantity: quantity, want: text, wantQuantity: quantity },
    description:
      "; or trade anything you have: offer a resident or a visitor (`to`) your `give` for their `want`, and accept or decline an offer made to you, or withdraw your own (`tradeId`, listed by `shared_plot`). A side is some of a kind with its quantity (your plot's `water` or `food`, or a kind in hand such as `log`; or the id of the thing it is to come from, such as a satchel of cakes), or a whole thing in someone's hands by its id, with no quantity. An offer lapses after a day of the world's time, or once a side cannot deliver",
  },
};
