import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  type AmountChange,
  amountKind,
  applyTradeMoves,
  goesWhole,
  type Holder,
  handedOver,
  heldForSomeone,
  isBuiltInKind,
  isTradeAmount,
  isVisitorTradeOffer,
  type OwnershipPass,
  offererStore,
  ownerOf,
  passedAlong,
  passTo,
  sameHolder,
  type TradeLapsedPayload,
  type TradeMoves,
  type TradeOffer,
  type TradeSide,
  tradeParties,
  visitorTradeHolder,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import { canCarry, loosens, partFor } from "../visitor/amounts.js";
import { isAsh } from "../visitor/ash.js";
import { possessionOf, sensesOf, visitorsOf } from "../visitor/bodies.js";
import { heldByCharacter } from "../visitor/characters.js";
import { tiedToAnother } from "../visitor/fastenings.js";
import { bodyKind, carryingFor } from "../visitor/loads.js";
import { keptFromTrade } from "../visitor/owning.js";

import { ceilingOf, givingDenial, type InstalledMap } from "../visitor/possessions.js";
import { visitorItemById } from "../visitor/things.js";
import { passAmountPath } from "./amount-rules.js";
import { executing } from "./executing.js";
import { active, availableForExchange, carriedHolder, heldBy } from "./things.js";
import { transferAvailablePath, transferBatchPath } from "./transfers.js";

const thingIn = (state: WorldState, id: string): WorldEntity | undefined =>
  state.entities.find(({ objectId }) => objectId === id);

/** Whose hands everything is in, as the things themselves say. */
const possessionsIn = (state: WorldState) => state.entities.flatMap(possessionOf);

/** A thing the pack gives a part in its plots or stores, which stays where that part is played. */
function isFixture(policy: WorldBehaviorPolicy, id: string): boolean {
  const { plots, utility } = policy;
  return (
    plots?.entries.some((plot) =>
      [plot.plantId, plot.waterObjectId, plot.foodObjectId].includes(id),
    ) === true ||
    plots?.water?.sources.includes(id) === true ||
    plots?.water?.vessels.some((vessel) => vessel.objectId === id) === true ||
    utility?.work?.residents.some((resident) => resident.storeObjectId === id) === true
  );
}

/** Whether `who` has `thing` on them: in a visitor's hands, or in or on a character at any depth. */
function hasOnThem(state: WorldState, who: Holder, thing: WorldEntity): boolean {
  if (thing.heldBy !== undefined) return sameHolder(thing.heldBy, who);
  if (who.kind === "persona") return false;
  return heldBy(state, thing.objectId, who.objectId) !== undefined;
}

/**
 * What `who` could hand over for `side`, whatever its quantity: a whole thing or an amount they have on
 * them, or the food or water of the plot a visitor holds. Never a plant, nor anyone who acts.
 */
export function tradeGoods(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  who: Holder,
  side: TradeSide,
): WorldEntity | undefined {
  const thing = thingIn(state, side.objectId);
  if (thing === undefined || !availableForExchange(thing)) return undefined;
  if (state.ecology?.plants.some(({ objectId }) => objectId === thing.objectId)) return undefined;
  if (isTradeAmount(side)) {
    if (isAsh(state, thing.objectId) || thing.resource?.kind !== side.kind) return undefined;
    if (
      who.kind === "persona" &&
      visitorTradeHolder(policy, state, who.personaId, side.kind)?.objectId === thing.objectId
    )
      return thing;
  } else if (
    thing.actor !== undefined ||
    thing.conversationMode !== undefined ||
    isFixture(policy, thing.objectId)
  )
    return undefined;
  return hasOnThem(state, who, thing) ? thing : undefined;
}

/** The store or amount of `kind` that `who` has on them, the most of it in a visitor's hands. */
export function carriedStore(
  state: WorldState,
  who: Holder,
  kind: string,
  fits?: (resource: NonNullable<WorldEntity["resource"]>) => boolean,
): WorldEntity | undefined {
  if (who.kind === "character" && isBuiltInKind(kind)) {
    const own = carriedHolder(state, who.objectId, kind);
    const store = own !== undefined && thingIn(state, own);
    if (store && store.resource && (!fits || fits(store.resource))) return store;
  }
  const plants = new Set<string>(state.ecology?.plants.map(({ objectId }) => objectId));
  return state.entities
    .filter(
      (thing) =>
        !isAsh(state, thing.objectId) &&
        thing.resource?.kind === kind &&
        (!fits || fits(thing.resource)) &&
        thing.individual === undefined &&
        thing.actor === undefined &&
        !plants.has(thing.objectId) &&
        availableForExchange(thing) &&
        hasOnThem(state, who, thing),
    )
    .sort(
      (a, b) => b.resource!.quantity - a.resource!.quantity || (a.objectId < b.objectId ? -1 : 1),
    )[0];
}

/** Whether an offer, whoever accepts it, moves what is in someone's hands. */
function offersHands(state: WorldState, open: TradeOffer): boolean {
  const { give, want } = open;
  const into = offererStore(open);
  return (
    !isTradeAmount(give) ||
    !isTradeAmount(want) ||
    into === undefined ||
    [give.objectId, want.objectId, into].some((id) => thingIn(state, id)?.heldBy !== undefined)
  );
}

/**
 * Whether settling an offer moves what is in someone's hands. If not, both sides are poured from store
 * to store, as the food and water of plots and residents are.
 */
export function movesHands(
  state: WorldState,
  open: TradeOffer,
  receiveObjectId: string | undefined,
): boolean {
  return (
    receiveObjectId === undefined ||
    thingIn(state, receiveObjectId)?.heldBy !== undefined ||
    offersHands(state, open)
  );
}

export interface HandsRefusal {
  readonly ok: false;
  readonly code: "short" | "not-yours" | "out-of-reach" | "full" | "too-much" | "policy-denied";
  readonly reason: string;
  /** The side of the offer it is about. */
  readonly side: "give" | "want";
}

interface Exchange {
  readonly gift?: boolean;
  readonly recipientKey?: string | undefined;
  readonly policy: WorldBehaviorPolicy;
  readonly state: WorldState;

  /** The store of theirs that whoever accepts takes `give` into; by hand without one. */
  readonly receiveObjectId: string | undefined;
  /** Where whoever accepts stands: both sides' goods must be there. */
  readonly spaceId: string;
  /** The map hands move and are weighed by, where the world has one. */
  readonly map?: InstalledMap | undefined;
  /** The roles of a visitor who accepts; of an offerer, who is not acting, none is known. */
  readonly roles?: readonly string[];
}

export interface HandsTradeAsked extends Exchange {
  readonly open: TradeOffer;
}

/** Why `from` may not hand `id` to `to`, by the rules of a gift. */
function handingDenial(
  { map, state, spaceId, self, roles = [] }: Exchange & { self: Holder },
  id: ObjectId,
  from: Holder,
  to: Holder,
): string | undefined {
  if (map === undefined) return undefined;
  if (tiedToAnother(map, state, id)) return "That is fastened to something else.";
  if (from.kind === "persona") {
    const giver = {
      personaId: from.personaId,
      spaceId: spaceId as SpaceId,
      roles: sameHolder(from, self) ? roles : [],
      senses: sensesOf(visitorsOf(state), undefined),
      presentPersonas: [],
    };
    return givingDenial(map, state, giver, id, to);
  }
  const fixed = withContents(state.entities, [id]);
  return map.mobility &&
    state.entities.some(
      ({ objectId, archetypeId }) =>
        fixed.has(objectId) && ceilingOf(map, archetypeId) === "anchored",
    )
    ? "That object is fixed in place."
    : undefined;
}

export function carries(map: InstalledMap | undefined, state: WorldState, who: Holder): boolean {
  if (!map) return true;
  const possessions = possessionsIn(state);
  if (who.kind === "persona") return canCarry(map, { state, possessions }, who.personaId);
  const body = thingIn(state, who.objectId);
  if (!body) return true;
  const capacity = carryingFor(map, state, who, bodyKind(body));
  if (!capacity.checked) return true;
  const held = heldByCharacter(possessions, who.objectId);
  for (const thing of state.entities)
    if (thing.containment?.containerId === who.objectId) held.push(thing.objectId);
  return capacity.load(held).band !== "too-much";
}

/** A purchase or payment poured into an untitled pile in the player's hands. */
export function receiptTitle(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  id: string,
  to: Holder,
) {
  const found = ownerOf(state, policy.ownership, id);
  if (found?.owner || found?.by === "pack") return;
  return passTo(state, policy.ownership, id as ObjectId, to, "trade");
}

/**
 * All that settling `open` moves when a hand gives or takes, each side judged by what it held before,
 * or why it cannot settle. `open` is judged as `tradeParties(open).to` accepts it.
 */
export function settleByHand(
  asked: HandsTradeAsked,
): { readonly ok: true; readonly moves: TradeMoves; readonly state: WorldState } | HandsRefusal {
  const { open, receiveObjectId } = asked;
  const { from: offerer, to: self } = tradeParties(open);
  return settleExchange({
    ...asked,
    self,
    offerer,
    sides: [
      { name: "give", side: open.give, from: offerer, to: self, into: receiveObjectId },
      {
        name: "want",
        side: open.want,
        from: self,
        to: offerer,
        into: offererStore(open),
        learn: isVisitorTradeOffer(open) ? open.learnWant : undefined,
      },
    ],
  });
}

interface ExchangeSide {
  name: "give" | "want";
  side: TradeSide;
  from: Holder;
  to: Holder;
  into: string | undefined;
  learn?: string | undefined;
}

/** A single leg moves either immediate consideration or a resident’s promised gift. */
export function settleReturn(
  asked: Exchange & {
    self: Holder;
    offerer: Holder;
    side: TradeSide;
    payer: Holder;
    learnReturn?: string | undefined;
  },
) {
  const { self, offerer, side, payer, receiveObjectId: into } = asked;
  const mine = sameHolder(payer, self);
  return settleExchange({
    ...asked,
    sides: [
      {
        name: mine ? "want" : "give",
        side,
        from: mine ? self : offerer,
        to: mine ? offerer : self,
        learn: asked.learnReturn,
        into,
      },
    ],
  });
}

function settleExchange(
  asked: Exchange & { self: Holder; offerer: Holder; sides: ExchangeSide[] },
): { readonly ok: true; readonly moves: TradeMoves; readonly state: WorldState } | HandsRefusal {
  const { policy, state, spaceId, map, self, offerer, sides } = asked;
  const changes: AmountChange[] = [];
  const receipts: OwnershipPass[] = [];
  const given: { readonly objectId: ObjectId; readonly from: Holder; readonly to: Holder }[] = [];
  /** The things that leave `who` themselves, and not only some of what they hold. */
  const leaving = (who: Holder) =>
    sides.flatMap(({ side, from, into }) =>
      sameHolder(from, who) && goesWhole(state, side, into) ? [side.objectId as ObjectId] : [],
    );
  let at = state;
  for (const { name, side, from, to, into } of sides) {
    const refuse = (code: HandsRefusal["code"], reason: string): HandsRefusal => ({
      ok: false,
      code,
      reason,
      side: name,
    });
    if (heldForSomeone(state, side.objectId))
      return refuse("short", "That is being held for someone. End the holding first.");
    const mine = from === self;
    const thing = tradeGoods(policy, state, from, side);
    if (thing === undefined)
      return refuse("short", "The goods this offer names are no longer where they were.");
    const kind = isTradeAmount(side) ? side.kind : "thing";
    if (isTradeAmount(side) && thing.resource!.quantity < side.quantity)
      return refuse(
        "short",
        `${mine ? "You" : "They"} no longer have ${side.quantity} ${kind} to give.`,
      );
    if (thing.spaceId !== spaceId)
      return refuse("out-of-reach", "They and what they trade are no longer here.");
    const kept = handedOver(state, side, into).find((id) =>
      keptFromTrade(map, state, id, from, to),
    );
    if (kept !== undefined) {
      // For contents, let the gift rule say what the giver can see. Side title can still bar a trade.
      if (kept !== side.objectId && from.kind === "persona") {
        const denied = handingDenial(asked, thing.objectId, from, to);
        if (denied) return refuse("not-yours", denied);
      }
      return refuse(
        "not-yours",
        mine
          ? `The ${kind} you hold is another's, who has not said you may.`
          : `The ${kind} is not theirs to trade.`,
      );
    }
    if (isTradeAmount(side) && into !== undefined) {
      const { quantity } = side;
      const store = tradeGoods(policy, state, to, { objectId: into, kind, quantity });
      // Nothing is poured into what its receiver is handing over.
      if (store === undefined || withContents(state.entities, leaving(to)).has(store.objectId))
        return refuse(
          "full",
          to === self
            ? `You have nothing to put the ${kind} in.`
            : `They have nowhere to put the ${kind}.`,
        );
      if (store.spaceId !== spaceId)
        return refuse("out-of-reach", "Their goods and yours are in different places.");
      const payload = {
        fromObjectId: thing.objectId,
        toObjectId: store.objectId,
        kind,
        quantity,
      };
      const transfer = { schemaVersion: 1 as const, ...payload };
      const passed = { from: thing.objectId, to: store.objectId, quantity };
      const fields = { from: "from", to: "to", quantity: "quantity" } as const;
      if (
        transferAvailablePath(state, transfer) ??
        transferBatchPath(state, transfer) ??
        transferAvailablePath(at, transfer) ??
        transferBatchPath(at, transfer) ??
        passAmountPath(policy, state, passed, fields)
      )
        return refuse("full", `The ${kind} cannot go there now.`);
      const change = { type: "resource.transferred", payload } as const;
      if (store.heldBy && to.kind === "persona") {
        const title = receiptTitle(state, policy, store.objectId, to);
        if (title) receipts.push(title);
      }
      changes.push(change);
      at = applyTradeMoves(at, { changes: [change], hands: [] });
      continue;
    }
    // Only a declared kind is a thing of its own once some of it is taken.
    if (isTradeAmount(side) && amountKind(policy, kind) === undefined)
      return refuse("full", `There is nothing to put the ${kind} in.`);
    // What may not be given is not divided either, or a part of it would get around the rule.
    const denied = handingDenial(asked, thing.objectId, from, to);
    if (denied) return refuse("policy-denied", denied);
    let objectId = thing.objectId;
    if (isTradeAmount(side)) {
      // Each side's part is made from the state both agreed on, so it needs an id and room of its own.
      const parts = changes.filter(({ type }) => type === "amount.divided").length;
      const part = partFor(policy, state, thing, side.quantity, parts);
      if (!part.ok) return refuse("short", part.reason);
      objectId = part.objectId;
      changes.push(...part.changes);
      at = applyTradeMoves(at, { changes: part.changes, hands: [] });
    }
    given.push({ objectId, from, to });
  }
  if (map !== undefined && loosens(map, state, changes))
    return {
      ok: false,
      code: "policy-denied",
      reason: "Those must stay where they are.",
      side: "give",
    };
  // A part has the archetype its kind declares, which may have a rule of its own.
  for (const { objectId, from, to } of given) {
    const denied = handingDenial({ ...asked, state: at }, objectId, from, to);
    if (denied)
      return {
        ok: false,
        code: "policy-denied",
        reason: denied,
        side: from === self ? "want" : "give",
      };
  }
  // What was each side's own is the other's now, by the trade.
  const passes = given.flatMap(({ objectId, from, to }) =>
    passedAlong(at, policy.ownership, objectId, from, to, asked.gift ? "gift" : "trade"),
  );
  passes.push(...receipts);
  const moves: TradeMoves = {
    changes,
    hands: given.map(({ objectId, to }) => {
      const item = map && visitorItemById(map, objectId);
      const learn =
        to === offerer
          ? sides.find(({ side }) => side.objectId === objectId)?.learn
          : to === self && (item?.discoverBy || item?.group)
            ? asked.recipientKey
            : undefined;
      return { objectId, to, ...(learn && { learn }) };
    }),
    ...(passes.length > 0 && { passes }),
  };
  const next = applyTradeMoves(state, moves);
  for (const who of [self, offerer])
    if (!carries(map, next, who))
      return {
        ok: false,
        code: "too-much",
        reason:
          who === self
            ? "That would be more than you can carry."
            : "That would be more than they can carry.",
        side: who === self ? "give" : "want",
      };
  return { ok: true, moves, state: next };
}

/**
 * Whether a side of an open offer can no longer be delivered: what it names is no longer that side's,
 * there is less of an amount in hand than was offered, what it is to go into is no longer theirs, or a
 * resident it is between has died. Food and water poured from store to store come and go by the hour, so
 * too little there refuses an acceptance and ends nothing, unless a hand gives or takes the other side.
 * `elsewhere` says whether a thing the state lacks is only out of the part of the world it holds, of
 * which nothing is then said.
 */
// package-export
export function tradeLost(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  open: TradeOffer,
  elsewhere: (id: string) => boolean = (id) => executing.place?.elsewhere.names(id) ?? false,
): boolean {
  const { from, to } = tradeParties(open);
  const byHand = offersHands(state, open);
  /** Whether part of what holds the thing is out of sight, so that nobody can say whose it is. */
  const unseen = (id: string): boolean => {
    for (let at: string | undefined = id; at !== undefined; ) {
      const thing: WorldEntity | undefined = thingIn(state, at);
      if (thing === undefined) return elsewhere(at);
      if (thing.heldBy !== undefined || thing.actor !== undefined) return false;
      at = thing.containment?.containerId;
    }
    return false;
  };
  const gone = (who: Holder, side: TradeSide): boolean => {
    if (unseen(side.objectId)) return false;
    const thing = tradeGoods(policy, state, who, side);
    if (thing === undefined) return true;
    const comesAndGoes = !byHand && isBuiltInKind(thing.resource?.kind ?? "");
    return isTradeAmount(side) && !comesAndGoes && thing.resource!.quantity < side.quantity;
  };
  const dead = (who: Holder): boolean => {
    if (who.kind === "persona") {
      // Someone may have had several bodies: they are gone once all of them have died.
      const bodies = (state.visitors ?? []).filter(({ personaId }) => personaId === who.personaId);
      return bodies.length > 0 && bodies.every(({ needs }) => needs?.diedBy !== undefined);
    }
    const body = thingIn(state, who.objectId);
    return body === undefined ? !elsewhere(who.objectId) : !active(body);
  };
  const { give, want } = open;
  const store = offererStore(open);
  return (
    dead(from) ||
    dead(to) ||
    gone(from, give) ||
    gone(to, want) ||
    (store !== undefined &&
      isTradeAmount(want) &&
      gone(from, { objectId: store, kind: want.kind, quantity: 0 }))
  );
}

/** How an offer ended unanswered, for both who were party to it. */
// package-export
export function tradeLapse(
  open: TradeOffer,
  reason: TradeLapsedPayload["reason"],
): TradeLapsedPayload {
  const { tradeId, give, want } = open;
  return { tradeId, reason, ...tradeParties(open), give, want };
}

/** The offers of `state` that end now, in order: their time is up, or a side is lost. */
export function tradesEnding(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  at: bigint = state.simulationTime,
): readonly TradeLapsedPayload[] {
  return (state.trades ?? []).flatMap((open) =>
    open.deadline <= at
      ? [tradeLapse(open, "time")]
      : tradeLost(policy, state, open)
        ? [tradeLapse(open, "goods")]
        : [],
  );
}
