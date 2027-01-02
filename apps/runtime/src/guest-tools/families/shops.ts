import type { GuestFamily } from "../family.js";
import { list, message } from "../schema.js";

interface Price {
  money: unknown;
  unitPrice: unknown;
  remaining?: unknown;
  renewsAt?: unknown;
}

function price({ money, unitPrice, remaining, renewsAt }: Record<string, unknown>) {
  return {
    money,
    unitPrice,
    ...(typeof remaining === "number" && typeof renewsAt === "string" && { remaining, renewsAt }),
  };
}

declare module "../family.js" {
  interface GuestFamilies {
    shops: true;
  }
  interface GuestLook {
    readonly saleStories?: readonly { id: unknown; words: unknown }[];
    readonly shopRefusals?: readonly {
      residentId: unknown;
      reason: unknown;
      stockId?: unknown;
      offerId?: unknown;
    }[];
    readonly shopOffers?: readonly (Price & {
      residentId: unknown;
      offerId: unknown;
      reason?: unknown;
      purpose: unknown;
      name: unknown;
      goods?: unknown;
      service?: unknown;
      targetId?: unknown;
    })[];
    readonly quotes?: readonly (Price & {
      stockTag?: unknown;
      stockId: unknown;
      speakers: unknown;
    })[];
    readonly stallFee?: {
      amount: unknown;
      money: unknown;
      paid: unknown;
      durationMs?: unknown;
      until?: unknown;
      notice?: unknown;
    };
    readonly stalls?: readonly (Price & { stockId: unknown })[];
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
      shopRefusals: {
        order: 62,
        value: ({ shopRefusals }) =>
          Array.isArray(shopRefusals)
            ? list(shopRefusals).map(({ residentId, reason, stockId, offerId }) => ({
                residentId,
                reason,
                ...(typeof stockId === "string" && { stockId }),
                ...(typeof offerId === "string" && { offerId }),
              }))
            : undefined,
      },
      shopOffers: {
        order: 57,
        value: ({ shopOffers }) =>
          Array.isArray(shopOffers)
            ? list(shopOffers).map((row) => {
                const { residentId, offerId, purpose, name, goods, service, targetId } = row;
                return {
                  residentId,
                  offerId,
                  purpose,
                  name,
                  ...price(row),
                  ...(typeof row.reason === "string" && { reason: row.reason }),
                  ...(typeof service === "string" && { service }),
                  ...(typeof targetId === "string" && { targetId }),
                  ...(typeof goods === "string" && { goods }),
                };
              })
            : undefined,
      },
      quotes: {
        order: 55,
        value: ({ quotes }) =>
          Array.isArray(quotes)
            ? list(quotes).map(({ stockId, speakers, stockTag, ...terms }) => ({
                ...(typeof stockTag === "string" && { stockTag }),
                stockId,
                ...price(terms),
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
            ? list(stalls).map((row) => ({ stockId: row.stockId, ...price(row) }))
            : undefined,
      },
    },
  },
  commons: {
    order: 35,
    actions: {
      "stall-post": {
        fields: ["stockId", "tillId", "unitPrice"],
        optional: ["purseId", "fee", "renewFee", "limit"],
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
      limit: { type: "integer", minimum: 1 },
      unitPrice: { type: "integer", minimum: 1 },
    },
    description:
      "; or post your own loose stock and money till at a unit price (for goods with a purchase limit, pass limit to set a lower cap per buyer at your stall. When stallFee is unpaid include its amount as fee and a held purseId. When paid, repost freely or pass renewFee and purseId to extend a timed payment), withdraw your stall, or buy one unit from a stall listed in the look at its posted price with a held purse and matching receiving pile; or use a held purse and the unitPrice shown here. To buy one from quotes, pass stockId, stockTag and a held matching pile as goodsId. For a service in shopOffers, hold a purse and perform the named act to earn the wage. For other shopOffers pass offerId and, except for rent, a held goodsId to sell one unit or deliver one piece of work",
  },
};
