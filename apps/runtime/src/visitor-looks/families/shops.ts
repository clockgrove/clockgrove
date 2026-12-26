import {
  knownVisitorItem,
  shopPrice,
  standingStall,
  visitorDark,
  visitorInView,
  visitorItemById,
} from "@clockgrove/kernel";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    shops: true;
  }
  interface LookFields {
    readonly quotes: readonly {
      stockId: string;
      money: string;
      unitPrice: number;
      speakers: readonly { id: string; reason: string }[];
    }[];
    readonly stalls: readonly { stockId: string; money: string; unitPrice: number }[];
  }
}
export const shopsLookFamily: LookFamily<"shops"> = {
  id: "shops",
  acts: ({ installed: { policy } }) =>
    policy.stallMoney ? actsOf("stall-post", "stall-buy", "stall-withdraw") : [],
  looks: [
    {
      order: 21,
      show({ state, view: { spaceId }, sight: { policy, possessions, observer } }) {
        if (
          (!state.stalls?.length && !policy.shops?.listings.length) ||
          visitorDark(policy, spaceId, state, observer.senses)
        )
          return {};
        const visible = visitorInView(policy, { state, possessions }, observer, spaceId);
        const known = (id: string) => {
          const item = visible?.has(id) && visitorItemById(policy, id);
          return item ? knownVisitorItem(policy, observer, item)?.id : undefined;
        };
        const shops = policy.shops;
        const quotes = shops?.listings.flatMap((listing) => {
          const stockId = known(listing.stockId);
          const seller = known(listing.actorId);
          if (!stockId || !seller) return [];
          const quote = shopPrice({ shops }, state, listing.stockId);
          if (!quote?.available) return [];
          const speakers = [{ id: seller, reason: quote.reason }];
          const dissent = listing.pricing?.dissent;
          if ("premium" in quote && quote.premium && dissent) {
            const id = known(dissent.actorId);
            if (id) speakers.push({ id, reason: dissent.reason });
          }
          return [{ stockId, money: shops.money, unitPrice: quote.unitPrice, speakers }];
        });
        const stalls = state.stalls?.flatMap((row) => {
          if (
            row.spaceId !== spaceId ||
            row.money !== policy.stallMoney ||
            !visible?.has(row.stockId) ||
            !standingStall(state, policy.ownership, row)
          )
            return [];
          const item = visitorItemById(policy, row.stockId);
          const seen = item && knownVisitorItem(policy, observer, item);
          return seen ? [{ stockId: seen.id, money: row.money, unitPrice: row.unitPrice }] : [];
        });
        return { ...(stalls?.length && { stalls }), ...(quotes?.length && { quotes }) };
      },
    },
  ],
};
