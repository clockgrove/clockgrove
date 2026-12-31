import type { GuestFamily } from "../family.js";
import { list, message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    shops: true;
  }
  interface GuestLook {
    readonly saleStories?: readonly { id: unknown; words: unknown }[];
    readonly shopOffers?: readonly {
      residentId: unknown;
      offerId: unknown;
      purpose: unknown;
      name: unknown;
      money: unknown;
      unitPrice: unknown;
      goods?: unknown;
      service?: unknown;
      targetId?: unknown;
    }[];
    readonly quotes?: readonly {
      stockTag?: unknown;
      stockId: unknown;
      money: unknown;
      unitPrice: unknown;
      speakers: unknown;
    }[];
    readonly stallFee?: {
      amount: unknown;
      money: unknown;
      paid: unknown;
      durationMs?: unknown;
      until?: unknown;
      notice?: unknown;
    };
    readonly stalls?: readonly { stockId: unknown; money: unknown; unitPrice: unknown }[];
  }
}
export const shopsGuestFamily: GuestFamily<"shops"> = {
  id: "shops",
  look: {
    fields: {
      saleStories: {
        order: 58,
        value: ({ saleStories }) =>
          Array.isArray(saleStories)
            ? list(saleStories).map(({ id, words }) => ({ id, words }))
            : undefined,
      },
      shopOffers: {
        order: 57,
        value: ({ shopOffers }) =>
          Array.isArray(shopOffers)
            ? list(shopOffers).map(
                ({
                  residentId,
                  offerId,
                  purpose,
                  name,
                  money,
                  unitPrice,
                  goods,
                  service,
                  targetId,
                }) => ({
                  residentId,
                  offerId,
                  purpose,
                  name,
                  money,
                  unitPrice,
                  ...(typeof service === "string" && { service }),
                  ...(typeof targetId === "string" && { targetId }),
                  ...(typeof goods === "string" && { goods }),
                }),
              )
            : undefined,
      },
      quotes: {
        order: 55,
        value: ({ quotes }) =>
          Array.isArray(quotes)
            ? list(quotes).map(({ stockId, money, unitPrice, speakers, stockTag }) => ({
                ...(typeof stockTag === "string" && { stockTag }),
                stockId,
                money,
                unitPrice,
                speakers: list(speakers).map(({ id, reason }) => ({ id, reason })),
              }))
            : undefined,
      },
      stallFee: {
        order: 51,
        value: ({ stallFee }) => {
          const fields = message(stallFee);
          if (!fields) return;
          const { amount, money, paid, durationMs, until, notice } = fields;
          return {
            amount,
            money,
            paid,
            ...(durationMs !== undefined && { durationMs }),
            ...(until !== undefined && { until }),
            ...(notice !== undefined && { notice }),
          };
        },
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
      "stall-post": {
        fields: ["stockId", "tillId", "unitPrice"],
        optional: ["purseId", "fee", "renewFee"],
      },
      "stall-buy": { fields: ["stockId", "purseId", "receiveId", "unitPrice"] },
      "stall-withdraw": { fields: [] },
      "shop-buy": { fields: ["stockId", "purseId", "goodsId", "unitPrice", "stockTag"] },
      "shop-sell": { fields: ["offerId", "purseId", "goodsId", "unitPrice"] },
      "shop-work": { fields: ["offerId", "purseId", "goodsId", "unitPrice"] },
      "shop-rent": { fields: ["offerId", "purseId", "unitPrice"] },
    },
    schemas: {
      fee: { type: "integer", minimum: 1 },
      renewFee: { type: "integer", minimum: 1 },
      unitPrice: { type: "integer", minimum: 1 },
    },
    description:
      "; or post your own loose stock and money till at a unit price (when stallFee is unpaid include its amount as fee and a held purseId. When paid, repost freely or pass renewFee and purseId to extend a timed payment), withdraw your stall, or buy one unit from a stall listed in the look at its posted price with a held purse and matching receiving pile; or use a held purse and the unitPrice shown here. To buy one from quotes, pass stockId, stockTag and a held matching pile as goodsId. For a service in shopOffers, hold a purse and perform the named act to earn the wage. For other shopOffers pass offerId and, except for rent, a held goodsId to sell one unit or deliver one piece of work",
  },
};
