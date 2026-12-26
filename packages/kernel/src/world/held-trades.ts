import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  type AmountChange,
  amountKind,
  applyTradeMoves,
  HANDS,
  type Holder,
  isBuiltInKind,
  isTradeAmount,
  passedAlong,
  sameHolder,
  type TradeLapsedPayload,
  type TradeMoves,
  type TradeOffer,
  type TradeSide,
  tradeParties,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import { canCarry, loosens, partFor } from "../visitor/amounts.js";
import { possessionOf } from "../visitor/bodies.js";
import { heldByCharacter } from "../visitor/characters.js";
import { tiedToAnother } from "../visitor/fastenings.js";
import { bodyKind, bodyOf, carriedLoad } from "../visitor/loads.js";
import { keptFromTrade } from "../visitor/owning.js";
import { sharedBy } from "../visitor/possession-acts.js";
import { ceilingOf, givingDenial, type InstalledMap } from "../visitor/possessions.js";
import { passAmountPath } from "./amount-rules.js";
import { executing } from "./executing.js";
import { active, carriedHolder, heldBy } from "./things.js";
import { transferAvailablePath, transferBatchPath } from "./transfers.js";

const thingIn = (state: WorldState, id: string): WorldEntity | undefined =>
  state.entities.find(({ objectId }) => objectId === id);

/** Whose hands everything is in, as the things themselves say. */
const possessionsIn = (state: WorldState) => state.entities.flatMap(possessionOf);

/** The open plot store of `personaId` that `id` is: the can or basket of the plot they hold. */
function isPlotStore(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  personaId: string,
  id: string,
): boolean {
  const held = state.plots?.find((plot) => plot.holderPersonaId === personaId)?.plotId;
  const plot = policy.plots?.entries.find((entry) => entry.id === held);
  return plot !== undefined && (plot.waterObjectId === id || plot.foodObjectId === id);
}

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
  if (thing === undefined || !active(thing) || thing.useCondition?.consumed) return undefined;
  if (state.ecology?.plants.some(({ objectId }) => objectId === thing.objectId)) return undefined;
  if (isTradeAmount(side)) {
    if (thing.resource?.kind !== side.kind) return undefined;
    if (who.kind === "persona" && isPlotStore(policy, state, who.personaId, thing.objectId))
      return thing;
  } else if (
    thing.needs !== undefined ||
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
): WorldEntity | undefined {
  if (who.kind === "character" && isBuiltInKind(kind)) {
    const own = carriedHolder(state, who.objectId, kind);
    if (own !== undefined) return thingIn(state, own);
  }
  const plants = new Set<string>(state.ecology?.plants.map(({ objectId }) => objectId));
  return state.entities
    .filter(
      (thing) =>
        thing.resource?.kind === kind &&
        thing.individual === undefined &&
        thing.needs === undefined &&
        !thing.useCondition?.consumed &&
        !plants.has(thing.objectId) &&
        active(thing) &&
        hasOnThem(state, who, thing),
    )
    .sort(
      (a, b) => b.resource!.quantity - a.resource!.quantity || (a.objectId < b.objectId ? -1 : 1),
    )[0];
}

/**
 * Whether settling an offer moves what is in someone's hands. If not, both sides are poured from store
 * to store, as the food and water of plots and residents are.
 */
export function movesHands(
  state: WorldState,
  open: Pick<TradeOffer, "give" | "want" | "receiveObjectId">,
  receiveObjectId: string,
): boolean {
  const { give, want, receiveObjectId: into } = open;
  return (
    !isTradeAmount(give) ||
    !isTradeAmount(want) ||
    [into, receiveObjectId].includes(HANDS) ||
    [give.objectId, want.objectId, into, receiveObjectId].some(
      (id) => thingIn(state, id)?.heldBy !== undefined,
    )
  );
}

export interface HandsRefusal {
  readonly ok: false;
  readonly code: "short" | "not-yours" | "out-of-reach" | "full" | "too-much" | "policy-denied";
  readonly reason: string;
  /** The side of the offer it is about. */
  readonly side: "give" | "want";
}

export interface HandsTradeAsked {
  readonly policy: WorldBehaviorPolicy;
  readonly state: WorldState;
  readonly open: TradeOffer;
  /** Where whoever accepts receives `give`: a store of theirs, or `HANDS`. */
  readonly receiveObjectId: string;
  /** Where whoever accepts stands: both sides' goods must be there. */
  readonly spaceId: string;
  /** The map hands move and are weighed by, where the world has one. */
  readonly map?: InstalledMap | undefined;
  /** The roles of a visitor who accepts; of an offerer, who is not acting, none is known. */
  readonly roles?: readonly string[];
}

/** Why `from` may not hand `id` to `to`, by the rules of a gift. */
function handingDenial(
  { map, state, spaceId, open, roles = [] }: HandsTradeAsked,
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
      roles: sameHolder(from, tradeParties(open).to) ? roles : [],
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

function carries(map: InstalledMap | undefined, state: WorldState, who: Holder): boolean {
  if (!map?.carrying) return true;
  const possessions = possessionsIn(state);
  if (who.kind === "persona") return canCarry(map, { state, possessions }, who.personaId);
  const body = thingIn(state, who.objectId);
  const held = heldByCharacter(possessions, who.objectId);
  return (
    body === undefined ||
    carriedLoad(map, state, bodyOf(map, bodyKind(body)), held, sharedBy(state, who)).band !==
      "too-much"
  );
}

/**
 * All that settling `open` moves when a hand gives or takes, each side judged by what it held before,
 * or why it cannot settle. `open` is judged as `tradeParties(open).to` accepts it.
 */
export function settleByHand(
  asked: HandsTradeAsked,
): { readonly ok: true; readonly moves: TradeMoves; readonly state: WorldState } | HandsRefusal {
  const { policy, state, open, receiveObjectId, spaceId, map } = asked;
  const { from: offerer, to: self } = tradeParties(open);
  const changes: AmountChange[] = [];
  const given: { readonly objectId: ObjectId; readonly from: Holder; readonly to: Holder }[] = [];
  const sides = [
    { name: "give", side: open.give, from: offerer, to: self, into: receiveObjectId },
    { name: "want", side: open.want, from: self, to: offerer, into: open.receiveObjectId },
  ] as const;
  const whole = (who: Holder) =>
    sides.flatMap(({ side, from }) =>
      sameHolder(from, who) && !isTradeAmount(side) ? [side.objectId as ObjectId] : [],
    );
  let at = state;
  for (const { name, side, from, to, into } of sides) {
    const refuse = (code: HandsRefusal["code"], reason: string): HandsRefusal => ({
      ok: false,
      code,
      reason,
      side: name,
    });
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
    if (keptFromTrade(map, state, thing.objectId, from, to))
      return refuse(
        "not-yours",
        mine
          ? `The ${kind} you hold is another's, who has not said you may.`
          : `The ${kind} is not theirs to trade.`,
      );
    if (isTradeAmount(side) && into !== HANDS) {
      const { quantity } = side;
      const store = tradeGoods(policy, state, to, { objectId: into, kind, quantity });
      // Nothing is poured into what its receiver is handing over.
      if (store === undefined || withContents(state.entities, whole(to)).has(store.objectId))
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
    passedAlong(at, policy.ownership, objectId, from, to, "trade"),
  );
  const moves: TradeMoves = {
    changes,
    hands: given.map(({ objectId, to }) => ({ objectId, to })),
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
 * resident it is between has died. The food and water of a plot or a resident's own store come and go,
 * so too little there refuses an acceptance and ends nothing. `elsewhere` says whether a thing the
 * state lacks is only out of the part of the world it holds, of which nothing is then said.
 */
// package-export
export function tradeLost(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  open: TradeOffer,
  elsewhere: (id: string) => boolean = (id) => executing.place?.elsewhere.names(id) ?? false,
): boolean {
  const { from, to } = tradeParties(open);
  /** Whether part of what holds the thing is out of sight, so that nobody can say whose it is. */
  const unseen = (id: string): boolean => {
    for (let at: string | undefined = id; at !== undefined; ) {
      const thing: WorldEntity | undefined = thingIn(state, at);
      if (thing === undefined) return elsewhere(at);
      if (thing.heldBy !== undefined || thing.needs !== undefined) return false;
      at = thing.containment?.containerId;
    }
    return false;
  };
  const gone = (who: Holder, side: TradeSide): boolean => {
    if (unseen(side.objectId)) return false;
    const thing = tradeGoods(policy, state, who, side);
    if (thing === undefined) return true;
    const store = thing.heldBy === undefined && isBuiltInKind(thing.resource?.kind ?? "");
    return isTradeAmount(side) && !store && thing.resource!.quantity < side.quantity;
  };
  const dead = (who: Holder): boolean => {
    if (who.kind === "persona") return false;
    const body = thingIn(state, who.objectId);
    return body === undefined ? !elsewhere(who.objectId) : !active(body);
  };
  const { give, want, receiveObjectId } = open;
  return (
    dead(from) ||
    dead(to) ||
    gone(from, give) ||
    gone(to, want) ||
    (receiveObjectId !== HANDS &&
      isTradeAmount(want) &&
      gone(from, { objectId: receiveObjectId, kind: want.kind, quantity: 0 }))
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
