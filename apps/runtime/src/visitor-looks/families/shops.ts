import { amountKind } from "@clockgrove/domain";
import {
  isSightless,
  knownVisitorItem,
  shopPrice,
  shopStockTag,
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
    readonly shopOffers: readonly {
      offerId: string;
      residentId: string;
      purpose: string;
      name: string;
      unitPrice: number;
      money: string;
      goods?: string;
      service?: string;
      targetId?: string;
    }[];
    readonly saleStories: readonly { id: string; words: string }[];
    readonly quotes: readonly {
      stockTag?: string;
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
    policy.stallMoney
      ? actsOf(
          "stall-post",
          "stall-buy",
          "stall-withdraw",
          ...(policy.shops?.listings.length ? ["shop-buy"] : []),
          ...new Set(
            policy.shops?.playerOffers
              ?.filter((row) => !("when" in row))
              .map(
                (row) =>
                  ({ rent: "shop-rent", purchase: "shop-sell", wages: "shop-work" })[row.purpose],
              ),
          ),
        )
      : [],
  looks: [
    {
      order: 21,
      show({
        state,
        resources: { shopQuoteSalt },
        view: { spaceId },
        sight: { policy, possessions, observer },
      }) {
        if (
          (!state.stalls?.length &&
            !policy.shops?.listings.length &&
            !policy.shops?.playerOffers?.length &&
            !state.saleStories?.length) ||
          isSightless(policy) ||
          visitorDark(policy, spaceId, state, observer.senses)
        )
          return {};
        const visible = visitorInView(policy, { state, possessions }, observer, spaceId);
        const known = (id: string) => {
          const item = visible?.has(id) && visitorItemById(policy, id);
          return item ? knownVisitorItem(policy, observer, item)?.id : undefined;
        };
        const shops = policy.shops;
        const saleStories = state.saleStories?.flatMap((row) => {
          const id = known(row.actorId);
          const kind = amountKind(policy, row.kind);
          const quantity = row.quantity ?? 1;
          const goods =
            quantity === 1
              ? `one ${kind?.one ?? row.kind}`
              : `${quantity} ${kind?.many ?? row.kind}`;
          const money = amountKind(policy, row.money);
          const unit = (row.unitPrice === 1 ? money?.one : money?.many) ?? row.money;
          return id
            ? [
                {
                  id,
                  words: `I ${row.side} ${goods}${row.side === "saw" ? " sold" : ""} for ${row.unitPrice} ${unit}${quantity === 1 ? "" : " each"}.`,
                },
              ]
            : [];
        });
        const shopOffers = shops?.playerOffers?.flatMap((row) => {
          const residentId = known(row.actorId);
          if (!residentId) return [];
          const when = "when" in row ? row.when : undefined;
          // Describe work in public words. Never send the condition tree or hidden ids.
          const target = when && "thing" in when ? when.thing : undefined;
          const targetId = target && known(target);
          if (target && !targetId) return [];
          const goods =
            "receiveId" in row
              ? state.entities.find((e) => e.objectId === row.receiveId)?.resource?.kind
              : undefined;
          return [
            {
              residentId,
              offerId: row.id,
              purpose: row.purpose,
              name: row.name,
              money: shops.money,
              unitPrice: row.amount,
              ...(when && { service: when.is === "acted" ? when.act : row.name }),
              ...(targetId && { targetId }),
              ...(goods && { goods }),
            },
          ];
        });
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
          return [
            {
              stockId,
              ...(shopQuoteSalt && {
                stockTag: shopStockTag(
                  shopQuoteSalt,
                  listing.stockId,
                  quote.available,
                  state.quoteRevisions,
                ),
              }),
              money: shops.money,
              unitPrice: quote.unitPrice,
              speakers,
            },
          ];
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
        return {
          ...(saleStories?.length && { saleStories }),
          ...(shopOffers?.length && { shopOffers }),
          ...(stalls?.length && { stalls }),
          ...(quotes?.length && { quotes }),
        };
      },
    },
  ],
};
