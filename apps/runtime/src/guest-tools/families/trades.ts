import type { GuestFamily } from "../family.js";
import { kind } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    trades: true;
  }
}

const goods = kind("food", "water");
const quantity = { type: "integer", minimum: 1 } as const;

export const tradesGuestFamily: GuestFamily<"trades"> = {
  id: "trades",
  commons: {
    actions: {
      "trade-offer": { order: 170, fields: ["to", "give", "giveQuantity", "want", "wantQuantity"] },
      "trade-accept": { order: 180, fields: ["tradeId"] },
      "trade-decline": { order: 190, fields: ["tradeId"] },
      "trade-withdraw": { order: 200, fields: ["tradeId"] },
    },
    schemas: { give: goods, giveQuantity: quantity, want: goods, wantQuantity: quantity },
    description: {
      order: 30,
      text: "; or trade your plot's water and food: offer a grower or a neighbour holding a plot (`to`) some `give` for some `want`, and accept or decline an offer made to you, or withdraw your own (`tradeId`, listed by `shared_plot`)",
    },
  },
};
