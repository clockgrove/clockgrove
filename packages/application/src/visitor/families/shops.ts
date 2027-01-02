import { ownerOf, parseStallFact, sameOwner, shopAllowance } from "@clockgrove/domain";
import {
  applyStallFact,
  decideStall,
  knownVisitorItem,
  perceiveVisitorSpeech,
  personalAmount,
  resolveVisitorTarget,
  type StallAction,
  shopPrice,
  shopStockTag,
  stallTerms,
  usableResource,
  visitorDark,
  visitorInView,
  visitorItemById,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { shopResult } from "../goods-results.js";
import { handsMap } from "../mobility.js";
import { offer, offersFrom, type VisitorOffer } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";

import { atRecordedTime } from "../recorded.js";

declare module "../family.js" {
  interface VisitorFamilies {
    shops: { readonly stall: StallAction };
  }
}

const fields = {
  "shop-buy": ["stockId", "purseId", "goodsId", "unitPrice", "stockTag"],
  "shop-sell": ["offerId", "purseId", "goodsId", "unitPrice"],
  "shop-work": ["offerId", "purseId", "goodsId", "unitPrice"],
  "shop-rent": ["offerId", "purseId", "unitPrice"],
  "stall-post": ["stockId", "tillId", "unitPrice"],
  "stall-buy": ["stockId", "purseId", "receiveId", "unitPrice"],
  "stall-withdraw": [],
};

function decide(act: VisitorAct, action: StallAction) {
  const judge = (asked: StallAction) =>
    decideStall(
      act.behavior.policy,
      handsMap(act.installed),
      act.current,
      act,
      asked,
      act.installed.shopQuoteSalt,
    );
  if (action.kind === "stall-withdraw") return judge(action);
  const resolve = (id: string) => resolveVisitorTarget(act.policy, act.current, act, id);
  if ("goodsId" in action || action.kind === "shop-rent") {
    const hidden = {
      ok: false,
      code: "stall-unavailable",
      reason: "No such offer in sight.",
    } as const;
    if (visitorDark(act.policy, act.spaceId, act.state, act.senses)) return hidden;
    const visible = visitorInView(act.policy, act.current, act, act.spaceId);
    const known = (id: string) => {
      const item = visible?.has(id) && visitorItemById(act.policy, id);
      return item && knownVisitorItem(act.policy, act, item);
    };
    const shops = act.behavior.policy.shops;
    const purse = resolve(action.purseId);
    if (!purse.ok) return purse;
    if (action.kind === "shop-buy") {
      const stock = resolve(action.stockId);
      if (!stock.ok || !known(stock.objectId)) return hidden;
      const listing = shops?.listings.find((row) => row.stockId === stock.objectId);
      if (!listing || !known(listing.actorId)) return hidden;
      const goods = resolve(action.goodsId);
      return goods.ok
        ? judge({
            ...action,
            stockId: stock.objectId,
            purseId: purse.objectId,
            goodsId: goods.objectId,
          })
        : goods;
    }
    const terms = shops?.playerOffers?.find((row) => row.id === action.offerId);
    if (!terms || !known(terms.actorId)) return hidden;
    if (action.kind === "shop-rent") return judge({ ...action, purseId: purse.objectId });
    const goods = resolve(action.goodsId);
    return goods.ok
      ? judge({ ...action, purseId: purse.objectId, goodsId: goods.objectId })
      : goods;
  }
  const stock = resolve(action.stockId);
  if (!stock.ok) return stock;
  const stockId = stock.objectId;
  if (action.kind === "stall-post") {
    const till = resolve(action.tillId);
    if (!till.ok) return till;
    const post = { ...action, stockId, tillId: till.objectId };
    if (!action.purseId) return judge(post);
    const purse = resolve(action.purseId);
    return purse.ok ? judge({ ...post, purseId: purse.objectId }) : purse;
  }
  const purse = resolve(action.purseId);
  if (!purse.ok) return purse;
  const receive = resolve(action.receiveId);
  return receive.ok
    ? judge({ ...action, stockId, purseId: purse.objectId, receiveId: receive.objectId })
    : receive;
}

export const shopsFamily: VisitorFamily<"shops"> = {
  id: "shops",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  perceived: true,
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const action = payload.action;
    const accepted =
      isRecord(action) && action.kind === "stall-post"
        ? {
            ...fields,
            "stall-post": [
              ...fields["stall-post"],
              ...["fee", "renewFee", "purseId", "limit"].filter((key) =>
                Object.hasOwn(action, key),
              ),
            ],
          }
        : fields;
    const stall = decodeAction<StallAction>(accepted, action, (key, value) =>
      key === "limit" || key === "unitPrice" || key === "fee" || key === "renewFee"
        ? Number.isSafeInteger(value) && Number(value) > 0
        : typeof value === "string" && value.length > 0,
    );
    return stall && joined({ stall });
  },
  offers: offersFrom(({ act, things, behavior, state, personaId }) => {
    if (!behavior.shops) return [];
    const { money } = behavior.shops;
    const shops = behavior.shops;
    const detail = (target: Parameters<typeof shopAllowance>[3]) => {
      const allowance = shopAllowance(state, shops, { personaId }, target);
      return allowance
        ? ` (${allowance.remaining} left, renews at simulation time ${allowance.renewsAt} ms)`
        : "";
    };
    const offers: VisitorOffer[] = [];
    if (
      state.stalls?.some(
        (row) =>
          row.personaId === personaId && (!row.until || BigInt(row.until) > state.simulationTime),
      )
    ) {
      const action = { kind: "stall-withdraw" } as const;
      offers.push(offer(action, "withdraw your stall", VISITOR_COMMONS, { action }));
    }
    const mine = (id: string) => {
      const found = ownerOf(state, behavior.ownership, id);
      return (
        found?.on === id && sameOwner(found.owner, { kind: "persona", personaId: act.personaId })
      );
    };
    const till = things.find(
      (t) =>
        t.loose && !t.held && usableResource(state, t.entity)?.kind === money && mine(t.objectId),
    );
    const purses = things.filter((t) => t.held && usableResource(state, t.entity)?.kind === money);
    const held = things.filter((t) => t.held);
    for (const terms of [...behavior.shops.listings, ...(behavior.shops.playerOffers ?? [])]) {
      if ("when" in terms) continue;
      const resident = things.find((t) => t.objectId === terms.actorId);
      if (!resident) continue;
      const stock =
        "stockId" in terms ? things.find((t) => t.objectId === terms.stockId) : undefined;
      const quote = stock && shopPrice(behavior, state, stock.objectId, personaId);
      const amount =
        "stockId" in terms
          ? quote?.unitPrice
          : personalAmount(behavior, state, terms, personaId).amount;
      if (amount === undefined) continue;
      const kind =
        usableResource(state, stock?.entity)?.kind ??
        ("receiveId" in terms
          ? usableResource(
              state,
              state.entities.find((e) => e.objectId === terms.receiveId),
            )?.kind
          : undefined);
      const piles = kind
        ? held.filter((t) => usableResource(state, t.entity)?.kind === kind)
        : [undefined];
      payment: for (const purse of purses)
        for (const pile of piles) {
          const purseId = purse.id;
          let action: StallAction;
          let says: string;
          if ("stockId" in terms) {
            if (!stock || !quote?.available || !pile || !act.installed.shopQuoteSalt) continue;
            action = {
              kind: "shop-buy",
              stockId: stock.id,
              purseId,
              goodsId: pile.id,
              unitPrice: quote.unitPrice,
              stockTag: shopStockTag(
                act.installed.shopQuoteSalt,
                terms.stockId,
                quote.available,
                state.quoteRevisions,
              ),
            };
            says = `buy one ${kind} from ${resident.name}`;
          } else {
            const base = { offerId: terms.id, purseId, unitPrice: amount };
            if (terms.purpose === "rent") {
              action = { ...base, kind: "shop-rent" };
              says = `pay ${resident.name} for ${terms.name}`;
            } else {
              if (!pile) continue;
              action = {
                ...base,
                kind: terms.purpose === "purchase" ? "shop-sell" : "shop-work",
                goodsId: pile.id,
              };
              says = `${terms.purpose === "purchase" ? "sell" : "deliver"} ${terms.name} to ${resident.name}`;
            }
          }
          if (decide(act, action).ok) {
            offers.push(
              offer(
                action,
                `${says} for ${action.unitPrice} ${money}${detail("stockId" in terms ? terms : { offerId: terms.id })}`,
                VISITOR_COMMONS,
                {
                  action,
                },
              ),
            );
            break payment;
          }
        }
    }
    const fee = stallTerms(state, behavior.shops, personaId);
    const postingChoices = [
      ...(!fee || fee.paid ? [{ payment: {}, cost: "" }] : []),
      ...(fee && (!fee.paid || fee.durationMs)
        ? purses.map((purse) => ({
            payment: {
              purseId: purse.id,
              ...(fee.paid ? { renewFee: fee.amount } : { fee: fee.amount }),
            },
            cost: ` and ${fee.paid ? "renew for" : "pay"} ${fee.amount} ${money} from ${purse.name}`,
          }))
        : []),
    ];
    for (const stock of things) {
      const supply = usableResource(state, stock.entity);
      if (stock.held || !stock.loose || !supply || supply.kind === money) continue;
      const stockId = stock.id;
      if (till && mine(stock.objectId)) {
        for (const { payment, cost } of postingChoices) {
          const action = { kind: "stall-post", stockId, tillId: till.id, ...payment } as const;
          if (!decide(act, { ...action, unitPrice: 1 }).ok) continue;
          offers.push(
            offer(
              action,
              `post ${stock.name} for sale with ${till.name} as till${cost}`,
              VISITOR_COMMONS,
              { action },
              {
                unitPrice: {
                  kind: "amount",
                  omitted: "ask",
                  label: `${money} per unit`,
                  says: `price per unit in ${money}`,
                  most: Number.MAX_SAFE_INTEGER,
                },
              },
            ),
          );
          if (cost) break;
        }
      }
      const row = state.stalls?.find((s) => s.stockId === stock.objectId);
      if (!row || row.personaId === personaId) continue;
      const into = things.filter(
        (t) => t.held && usableResource(state, t.entity)?.kind === row.kind,
      );
      purchase: for (const purse of purses)
        for (const receive of into) {
          const action = {
            kind: "stall-buy",
            stockId,
            purseId: purse.id,
            receiveId: receive.id,
            unitPrice: row.unitPrice,
          } as const;
          if (decide(act, action).ok) {
            offers.push(
              offer(
                action,
                `buy one ${row.kind} from ${stock.name} for ${row.unitPrice} ${money} from ${purse.name} into ${receive.name}${detail({ stall: row })}`,
                VISITOR_COMMONS,
                { action },
              ),
            );
            break purchase;
          }
        }
    }
    return offers;
  }),
  run(act, { stall }) {
    const decision = decide(act, stall);
    return recordFact(act, decision, {
      ...(decision.ok && { receipt: { actText: shopResult(act, decision.fact) } }),
      perceive: stall.kind === "shop-buy" || stall.kind === "shop-sell",
    });
  },
  recover(event) {
    const fact = isRecord(event.payload) && parseStallFact(event.payload.fact);
    if (!fact || (fact.action !== "shop-buy" && fact.action !== "shop-sell")) return;
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(
        state,
        {
          type: "visitor.sale",
          eventId: event.eventId,
          commandId: event.commandId,
          spaceId: fact.spaceId,
          targetId: fact.residentGoodsId,
          observers: [{ observerId: fact.actorId, modality: "sight", reasonCode: "direct-target" }],
        },
        policy,
        options,
      ),
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseStallFact, applyStallFact),
  },
};
