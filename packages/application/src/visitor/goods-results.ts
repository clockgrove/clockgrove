import {
  amountKind,
  type DeliveryFact,
  guestLabel,
  type StallFact,
  type VisitorPlotFact,
  type VisitorTradeFact,
} from "@clockgrove/domain";
import type { VisitorAct } from "./act.js";
import { namedApart, visitorSight } from "./offers.js";

type Amount = { kind: string; quantity: number };
type Goods = Amount | { objectId: string };

function known(act: VisitorAct, id: string) {
  return namedApart(
    act.policy,
    act,
    id,
    visitorSight(act.policy, act.state, act).lit,
    act.current.possessions.some(
      (p) =>
        p.objectId === id && p.holder.kind === "persona" && p.holder.personaId === act.personaId,
    ),
  )?.name;
}

/** Use the pack’s unit names, and name whole items only as this visitor knows them. */
export function goodsName(act: VisitorAct, goods: Goods) {
  if (!("quantity" in goods)) return known(act, goods.objectId) ?? "one item";
  const unit = amountKind(act.behavior.policy, goods.kind);
  return `${goods.quantity} ${unit ? (goods.quantity === 1 ? unit.one : unit.many) : goods.kind}`;
}

function person(act: VisitorAct, id: string) {
  return (
    act.state.visitors?.find((v) => v.personaId === id)?.playerName ??
    guestLabel(id) ??
    "another visitor"
  );
}

export function recipientName(
  act: VisitorAct,
  recipient: { kind: "persona"; personaId: string } | { kind: "character"; objectId: string },
) {
  return recipient.kind === "persona"
    ? person(act, recipient.personaId)
    : (known(act, recipient.objectId) ?? "someone");
}

export function plotResult(act: VisitorAct, fact: VisitorPlotFact) {
  const name = act.behavior.policy
    .plots!.entries.find((p) => p.id === fact.plotId)!
    .name.split(", ")[0]!
    .replace(/^The /u, "the ");
  if (fact.action === "plot-allow") {
    const helper =
      "helperActorId" in fact
        ? (known(act, fact.helperActorId) ?? "a grower")
        : person(act, fact.helperPersonaId);
    return goodsResults[fact.action](name, helper, fact.uses);
  }
  return goodsResults[fact.action](
    name,
    "quantity" in fact ? fact.quantity : 0,
    "seeds" in fact ? fact.seeds : undefined,
  );
}

export function tradeResult(act: VisitorAct, fact: VisitorTradeFact) {
  const offer =
    fact.action === "trade-offer"
      ? fact.offer
      : act.state.trades!.find((t) => t.tradeId === fact.tradeId)!;
  return goodsResults[fact.action](goodsName(act, offer.give), goodsName(act, offer.want));
}

export function deliveryResult(act: VisitorAct, fact: DeliveryFact) {
  const terms =
    fact.action === "delivery-offer"
      ? fact.terms
      : act.state.deliveries!.find((d) => d.deliveryId === fact.deliveryId)!;
  const goods =
    goodsName(act, terms.give) +
    (terms.inReturn ? ` in exchange for ${goodsName(act, terms.inReturn)}` : "");
  const owing = terms.debtor.kind === "persona" && terms.debtor.personaId === act.personaId;
  return goodsResults[fact.action](
    goods,
    owing,
    fact.action === "delivery-offer" && !!fact.acceptedBy,
  );
}

export function shopResult(act: VisitorAct, fact: StallFact) {
  if (fact.action === "shop-service") return;
  const row =
    fact.action === "stall-withdraw"
      ? act.state.stalls!.find((s) => s.personaId === fact.personaId)!
      : "stall" in fact
        ? fact.stall
        : fact;
  const price = goodsName(act, { kind: row.money, quantity: row.unitPrice });
  if (fact.action === "shop-rent")
    return goodsResults[fact.action](
      act.behavior.policy.shops!.playerOffers!.find((o) => o.id === fact.offerId)!.name,
      price,
    );
  if (!("kind" in row)) return;
  const fee =
    fact.action === "stall-post" && fact.payment
      ? goodsName(act, { kind: row.money, quantity: fact.payment.amount })
      : undefined;
  if (fact.action === "stall-post" || fact.action === "stall-withdraw") {
    const goods = amountKind(act.behavior.policy, row.kind)?.many ?? row.kind;
    return goodsResults[fact.action](goods, price, fee);
  }
  return goodsResults[fact.action](goodsName(act, { kind: row.kind, quantity: 1 }), price);
}

const buy = (goods: string, price: string) => `You bought ${goods} for ${price}.`;

/** Sentences for the acting visitor, from the decided facts and their public names. */
export const goodsResults = {
  "plot-claim": (name: string) => `You claimed ${name}.`,
  "plot-release": (name: string) => `You gave up ${name}.`,
  "plot-allow": (name: string, helper: string, uses: readonly string[]) =>
    uses.length
      ? `You allowed ${helper} to ${uses.join(", ").replace(/, ([^,]+)$/u, " and $1")} ${name}.`
      : `You withdrew ${helper}’s permission to tend ${name}.`,
  "plot-water": (name: string, n: number) => `You watered ${name} with ${n} water.`,
  "plot-fill": (name: string, n: number) => `You added ${n} water to the watering can for ${name}.`,
  "plot-harvest": (name: string, n: number, seeds?: number) =>
    `You harvested ${n} food${seeds ? ` and ${seeds} seed${seeds === 1 ? "" : "s"}` : ""} from ${name}.`,
  "plot-clear": (name: string) => `You cleared ${name}.`,
  "plot-plant": (name: string) => `You planted 1 seed in ${name}.`,
  "trade-offer": (give: string, want: string) => `You offered ${give} for ${want}.`,
  "trade-accept": (give: string, want: string) => `You traded ${want} for ${give}.`,
  "trade-withdraw": (give: string, want: string) =>
    `You withdrew your offer of ${give} for ${want}.`,
  "trade-decline": (give: string, want: string) => `You declined the offer of ${give} for ${want}.`,
  "amount-join": (goods: string) => `You combined ${goods} with the rest.`,
  "amount-divide": (goods?: string, rest?: string) =>
    goods && rest ? `You split off ${goods}, leaving ${rest}.` : "You divide some off.",
  "amount-single": (goods: string, name?: string) =>
    `You singled out ${goods}${name ? ` named ${name}` : ""}.`,
  "amount-make": (goods: string) => `You made ${goods}.`,
  "amount-give": (goods: string, offered: boolean, recipient: string) =>
    `You ${offered ? "offered" : "gave"} ${goods} to ${recipient}.`,
  "amount-clash": (left: string, right: string) =>
    `You sent the groups into battle and they lost ${left} and ${right} respectively.`,
  "stall-post": (goods: string, price: string, fee?: string) =>
    `You listed ${goods} for ${price} per unit${fee ? ` and paid a stall fee of ${fee}` : ""}.`,
  "stall-withdraw": (goods: string, price: string) =>
    `You withdrew your listing of ${goods} for ${price} per unit.`,
  "stall-buy": buy,
  "shop-buy": buy,
  "shop-sell": (goods: string, price: string) => `You sold ${goods} for ${price}.`,
  "shop-work": (goods: string, price: string) => `You delivered ${goods} and earned ${price}.`,
  "shop-rent": (name: string, price: string) => `You paid ${price} to rent ${name}.`,
  "delivery-offer": (goods: string, owing: boolean, accepted: boolean) =>
    `You ${accepted ? "agreed" : owing ? "offered" : "asked"} to ${owing ? "deliver" : "receive"} ${goods}.`,
  "delivery-accept": (goods: string, owing: boolean) =>
    `You agreed to ${owing ? "deliver" : "receive"} ${goods}.`,
  "delivery-decline": (goods: string) => `You declined the proposed delivery of ${goods}.`,
  "delivery-withdraw": (goods: string) => `You withdrew your proposal for delivery of ${goods}.`,
  "delivery-release": (goods: string) => `You released the other party from delivering ${goods}.`,
};
