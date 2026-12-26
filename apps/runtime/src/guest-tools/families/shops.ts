import type { GuestFamily } from "../family.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    shops: true;
  }
  interface GuestLook {
    readonly quotes?: readonly {
      stockId: unknown;
      money: unknown;
      unitPrice: unknown;
      speakers: unknown;
    }[];
    readonly stalls?: readonly { stockId: unknown; money: unknown; unitPrice: unknown }[];
  }
}
export const shopsGuestFamily: GuestFamily<"shops"> = {
  id: "shops",
  look: {
    fields: {
      quotes: {
        order: 55,
        value: ({ quotes }) =>
          Array.isArray(quotes)
            ? list(quotes).map(({ stockId, money, unitPrice, speakers }) => ({
                stockId,
                money,
                unitPrice,
                speakers: list(speakers).map(({ id, reason }) => ({ id, reason })),
              }))
            : undefined,
      },
      stalls: {
        order: 53,
        value: ({ stalls }) =>
          Array.isArray(stalls)
            ? list(stalls).map(({ stockId, money, unitPrice }) => ({ stockId, money, unitPrice }))
            : undefined,
      },
    },
  },
  commons: {
    order: 35,
    actions: {
      "stall-post": { fields: ["stockId", "tillId", "unitPrice"] },
      "stall-buy": { fields: ["stockId", "purseId", "receiveId", "unitPrice"] },
      "stall-withdraw": { fields: [] },
    },
    schemas: { unitPrice: { type: "integer", minimum: 1 } },
    description:
      "; or post your own loose stock and money till at a unit price, withdraw your stall, or buy one unit from a stall listed in the look at its posted price with a held purse and matching receiving pile",
  },
};
