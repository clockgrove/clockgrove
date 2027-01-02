import { amountKind, shopAllowance } from "@clockgrove/domain";
import {
  isSightless,
  knownVisitorItem,
  personalAmount,
  shopPrice,
  shopStockTag,
  stallTerms,
  standingStall,
  visitorDark,
  visitorInView,
  visitorItemById,
  withDealEvidence,
} from "@clockgrove/kernel";
import { readResidentDeeds } from "@clockgrove/persistence";
import { actsOf, type LookFamily } from "../family.js";
import { shopTrust } from "../shop-trust.js";

interface Price {
  money: string;
  unitPrice: number;
  remaining?: number;
  renewsAt?: string;
}

interface Refusal {
  residentId: string;
  reason: string;
  stockId?: string;
  offerId?: string;
}

declare module "../family.js" {
  interface LookFamilies {
    shops: true;
  }
  interface LookFields {
    readonly shopRefusals: readonly Refusal[];
    readonly shopOffers: readonly (Price & {
      offerId: string;
      reason?: string;
      residentId: string;
      purpose: string;
      name: string;
      goods?: string;
      service?: string;
      targetId?: string;
    })[];
    readonly saleStories: readonly { id: string; words: string }[];
    readonly quotes: readonly (Price & {
      stockTag?: string;
      stockId: string;
      speakers: readonly { id: string; reason: string }[];
    })[];
    readonly stallFee: {
      amount: number;
      money: string;
      paid: boolean;
      durationMs?: number;
      until?: string;
      notice?: string;
    };
    readonly stalls: readonly (Price & { stockId: string })[];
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
      async show({
        state,
        visitor,
        resources,
        client,
        authorization,
        requests,
        watching,
        view: { spaceId },
        sight: { policy, possessions, observer },
      }) {
        const { personaId } = visitor;
        const { shopQuoteSalt } = resources;
        const shops = policy.shops;
        const terms = shops && stallTerms(state, shops, personaId);
        const notice = terms?.closed
          ? "Your stall closed when its paid time ended."
          : terms?.warning && terms.until !== undefined
            ? `Your stall closes in ${terms.until - state.simulationTime} world milliseconds unless you renew.`
            : undefined;
        const fee =
          terms && shops
            ? {
                stallFee: {
                  amount: terms.amount,
                  money: shops.money,
                  paid: terms.paid,
                  ...(terms.durationMs !== undefined && { durationMs: terms.durationMs }),
                  ...(terms.until !== undefined && { until: terms.until.toString() }),
                  ...(notice && { notice }),
                },
              }
            : {};
        if (
          (!state.stalls?.length &&
            !policy.shops?.listings.length &&
            !policy.shops?.playerOffers?.length &&
            !state.saleStories?.length) ||
          isSightless(policy) ||
          visitorDark(policy, spaceId, state, observer.senses)
        )
          return fee;
        const visible = visitorInView(policy, { state, possessions }, observer, spaceId);
        const known = (id: string) => {
          const item = visible?.has(id) && visitorItemById(policy, id);
          return item ? knownVisitorItem(policy, observer, item)?.id : undefined;
        };
        const trust = !watching && shopTrust(policy, resources, personaId);
        const held =
          trust &&
          (requests
            ? requests.shopDeeds
            : await readResidentDeeds(client, authorization, visitor, trust.request));
        if (held === "malformed-row") throw new Error("Invalid resident evidence");
        const pricing =
          shops && trust && held
            ? withDealEvidence({ shops }, { ...held, ...trust.rules })
            : shops
              ? { shops }
              : {};
        const deals = watching && shops?.trustTerms?.length ? undefined : shops;
        const shopRefusals: Refusal[] = [];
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
          if (id && shops?.trustTerms?.length)
            return [{ id, words: `I ${row.side} ${goods}${row.side === "saw" ? " sold" : ""}.` }];
          return id
            ? [
                {
                  id,
                  words: `I ${row.side} ${goods}${row.side === "saw" ? " sold" : ""} for ${row.unitPrice} ${unit}${quantity === 1 ? "" : " each"}.`,
                },
              ]
            : [];
        });
        const allowance = (target: Parameters<typeof shopAllowance>[3]) => {
          const limit = shops && shopAllowance(state, shops, { personaId }, target);
          return limit && { remaining: limit.remaining, renewsAt: limit.renewsAt };
        };
        const shopOffers = deals?.playerOffers?.flatMap((row) => {
          const residentId = known(row.actorId);
          if (!residentId) return [];
          const when = "when" in row ? row.when : undefined;
          // Describe work in public words. Never send the condition tree or hidden ids.
          const target = when && "thing" in when ? when.thing : undefined;
          const targetId = target && known(target);
          if (target && !targetId) return [];
          const { amount, reason } = personalAmount(pricing, state, row, personaId);
          if (amount === undefined) {
            shopRefusals.push({ residentId, offerId: row.id, reason });
            return [];
          }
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
              money: deals.money,
              unitPrice: amount,
              ...(reason && { reason }),
              ...(row.purpose === "purchase" && allowance({ offerId: row.id })),
              ...(when && { service: when.is === "acted" ? when.act : row.name }),
              ...(targetId && { targetId }),
              ...(goods && { goods }),
            },
          ];
        });
        const quotes = deals?.listings.flatMap((listing) => {
          const stockId = known(listing.stockId);
          const seller = known(listing.actorId);
          if (!stockId || !seller) return [];
          const quote = shopPrice(pricing, state, listing.stockId, personaId);
          if (!quote && trust) {
            const { amount, reason } = personalAmount(pricing, state, listing, personaId);
            if (amount === undefined) shopRefusals.push({ residentId: seller, stockId, reason });
          }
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
              money: deals.money,
              unitPrice: quote.unitPrice,
              ...allowance({ stockId: listing.stockId }),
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
          if (!seen) return [];
          return [
            {
              stockId: seen.id,
              money: row.money,
              unitPrice: row.unitPrice,
              ...allowance({ stall: row }),
            },
          ];
        });
        return {
          ...fee,
          ...(saleStories?.length && { saleStories }),
          ...(shopRefusals.length && { shopRefusals }),
          ...(shopOffers?.length && { shopOffers }),
          ...(stalls?.length && { stalls }),
          ...(quotes?.length && { quotes }),
        };
      },
    },
  ],
};
