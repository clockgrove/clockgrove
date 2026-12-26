import { ownerOf, parseStallFact, sameOwner } from "@clockgrove/domain";
import {
  applyStallFact,
  decideStall,
  resolveVisitorTarget,
  type StallAction,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { handsMap } from "../mobility.js";
import { offer, type VisitorOffer } from "../offers.js";
import { decodeAction, holdsOnly, joined } from "../reading.js";

declare module "../family.js" {
  interface VisitorFamilies {
    shops: { readonly stall: StallAction };
  }
}

const fields = {
  "stall-post": ["stockId", "tillId", "unitPrice"],
  "stall-buy": ["stockId", "purseId", "receiveId", "unitPrice"],
  "stall-withdraw": [],
};

function decide(act: VisitorAct, action: StallAction) {
  const judge = (asked: StallAction) =>
    decideStall(act.behavior.policy, handsMap(act.installed), act.current, act, asked);
  if (action.kind === "stall-withdraw") return judge(action);
  const resolve = (id: string) => resolveVisitorTarget(act.policy, act.current, act, id);
  const stock = resolve(action.stockId);
  if (!stock.ok) return stock;
  const stockId = stock.objectId;
  if (action.kind === "stall-post") {
    const till = resolve(action.tillId);
    return till.ok ? judge({ ...action, stockId, tillId: till.objectId }) : till;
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
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const stall = decodeAction<StallAction>(fields, payload.action, (key, value) =>
      key === "unitPrice"
        ? Number.isSafeInteger(value) && Number(value) > 0
        : typeof value === "string" && value.length > 0,
    );
    return stall && joined({ stall });
  },
  offers({ act, things, behavior, state, personaId }) {
    if (!behavior.shops) return [];
    const { money } = behavior.shops;
    const offers: VisitorOffer[] = [];
    if (state.stalls?.some((row) => row.personaId === personaId)) {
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
      (t) => t.loose && !t.held && t.entity.resource?.kind === money && mine(t.objectId),
    );
    const purses = things.filter((t) => t.held && t.entity.resource?.kind === money);
    for (const stock of things) {
      if (
        stock.held ||
        !stock.loose ||
        !stock.entity.resource ||
        stock.entity.resource.kind === money
      )
        continue;
      const stockId = stock.id;
      if (till && mine(stock.objectId)) {
        const action = { kind: "stall-post", stockId, tillId: till.id } as const;
        if (decide(act, { ...action, unitPrice: 1 }).ok) {
          offers.push(
            offer(
              action,
              `post ${stock.name} for sale with ${till.name} as till`,
              VISITOR_COMMONS,
              { action },
              {
                unitPrice: {
                  kind: "amount",
                  says: `price per unit in ${money}`,
                  most: Number.MAX_SAFE_INTEGER,
                },
              },
            ),
          );
        }
      }
      const row = state.stalls?.find((s) => s.stockId === stock.objectId);
      if (!row || row.personaId === personaId) continue;
      const into = things.filter((t) => t.held && t.entity.resource?.kind === row.kind);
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
                `buy one ${row.kind} from ${stock.name} for ${row.unitPrice} ${money} from ${purse.name} into ${receive.name}`,
                VISITOR_COMMONS,
                { action },
              ),
            );
            break purchase;
          }
        }
    }
    return offers;
  },
  run: (act, { stall }) => recordFact(act, decide(act, stall)),
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, parseStallFact, applyStallFact),
  },
};
