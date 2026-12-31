import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  amountKind,
  applyOwnershipPass,
  changeAmounts,
  characterHolder,
  DomainValidationError,
  findEntity,
  type GamePerson,
  MAX_STALLS,
  ownerOf,
  recordLimitUse,
  type StallFact,
  sameOwner,
  shopAllowance,
  type VisitorIdentity,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
  withheldFrom,
} from "@clockgrove/domain";
import { canonicalBytes } from "../../canonical.js";
import { sha256Hex } from "../../perception/sha256.js";
import { passAmountPath } from "../../world/amount-rules.js";
import { carries, receiptTitle } from "../../world/held-trades.js";
import { personalAmount, shopPrice } from "../../world/prices.js";
import { stallTerms } from "../../world/stall-fees.js";
import { pile, standingStall } from "../../world/stalls.js";
import { active, samePose } from "../../world/things.js";
import { transferAvailablePath, transferBatchPath } from "../../world/transfers.js";
import { canCarry } from "../amounts.js";
import { usableResource } from "../ash.js";
import { isPlaced, visitorsOf } from "../bodies.js";
import { type ConditionWorld, physicalCondition } from "../conditions.js";
import type { VisitorFamily } from "../family.js";
import { type InstalledMap, type MobilityState, visitorInventory } from "../possessions.js";

export { standingStall };

declare module "../family.js" {
  interface VisitorFamilies {
    shops: true;
  }
}

type PlayerPayment = { purseId: string; unitPrice: number } & (
  | { kind: "shop-buy"; stockId: string; stockTag: string; goodsId: string }
  | { kind: "shop-sell" | "shop-work"; offerId: string; goodsId: string }
  | { kind: "shop-rent"; offerId: string }
);

export type StallAction =
  | PlayerPayment
  | {
      kind: "stall-post";
      limit?: number;
      stockId: string;
      tillId: string;
      unitPrice: number;
      purseId?: string;
      fee?: number;
      renewFee?: number;
    }
  | { kind: "stall-withdraw" }
  | { kind: "stall-buy"; stockId: string; purseId: string; receiveId: string; unitPrice: number };

type Stall = NonNullable<WorldState["stalls"]>[number];

type ServicePayment = { kind: "shop-service"; offerId: string; purseId: string; unitPrice: number };
type PaymentFact = Extract<StallFact, { action: PlayerPayment["kind"] | "shop-service" }>;
const move = (from: string, to: string, kind: Stall["kind"], quantity: number) => ({
  fromObjectId: from as ObjectId,
  toObjectId: to as ObjectId,
  kind,
  quantity,
});

function canTransfer(policy: WorldBehaviorPolicy, state: WorldState, leg: ReturnType<typeof move>) {
  const transfer = { schemaVersion: 1 as const, ...leg };
  return (
    !transferAvailablePath(state, transfer) &&
    !transferBatchPath(state, transfer) &&
    !passAmountPath(
      policy,
      state,
      { from: leg.fromObjectId, to: leg.toObjectId, quantity: leg.quantity },
      { from: "from", to: "to", quantity: "quantity" },
    )
  );
}

type Purchase =
  | Exclude<PaymentFact, { action: "shop-rent" }>
  | Extract<StallFact, { action: "stall-buy" }>;

function receivingPile(fact: Purchase) {
  return fact.action === "stall-buy"
    ? fact.receiveId
    : fact.action === "shop-buy"
      ? fact.goodsId
      : fact.purseId;
}

function legs(fact: Extract<StallFact, { action: "stall-buy" }> | PaymentFact) {
  if (fact.action !== "stall-buy") {
    const { purseId, tillId, money, unitPrice } = fact;
    if (fact.action === "shop-service") return [move(tillId, purseId, money, unitPrice)];
    const pays = move(purseId, tillId, money, unitPrice);
    if (fact.action === "shop-rent") return [pays];
    const { goodsId, residentGoodsId, kind } = fact;
    return fact.action === "shop-buy"
      ? [pays, move(residentGoodsId, goodsId, kind, 1)]
      : [move(tillId, purseId, money, unitPrice), move(goodsId, residentGoodsId, kind, 1)];
  }
  const { stall, purseId, receiveId } = fact;
  return [
    move(purseId, stall.tillId, stall.money, stall.unitPrice),
    move(stall.stockId, receiveId, stall.kind, 1),
  ];
}

function openStalls(state: WorldState) {
  return (state.stalls ?? []).filter(
    (row) => !row.until || BigInt(row.until) > state.simulationTime,
  );
}

export function applyStallFact(state: WorldState, fact: StallFact): WorldState {
  if ("charge" in fact && fact.charge)
    state = recordLimitUse(
      state,
      { personaId: fact.action === "stall-buy" ? fact.buyerId : fact.personaId },
      fact.charge,
      1,
    );
  const { stalls: _rows, ...rest } = state;
  const stalls = openStalls(state);
  const without = (who: string) => stalls.filter((row) => row.personaId !== who);
  if (fact.action === "stall-post") {
    const other = without(fact.stall.personaId).filter((row) => row.stockId !== fact.stall.stockId);
    const { payment, stall } = fact;
    if (payment) {
      state = changeAmounts(state, {
        type: "resource.transferred",
        payload: move(payment.purseId, payment.tillId, stall.money, payment.amount),
      });
    }
    if (payment || stall.until) {
      if (!state.visitors?.some((body) => body.personaId === stall.personaId))
        throw new DomainValidationError("stall", "no keeper for this payment");
      state = {
        ...state,
        visitors: state.visitors.map((body) =>
          body.personaId !== stall.personaId
            ? body
            : stall.until
              ? { ...body, stallTerm: { until: BigInt(stall.until), posted: true } }
              : { ...body, stallPaidOnce: true as const },
        ),
      };
    }
    return { ...state, stalls: [...other, stall] };
  }
  if ("receipt" in fact && fact.receipt) {
    const { owner, objectId, by, from } = fact.receipt;
    const buyer = fact.action === "stall-buy" ? fact.buyerId : fact.personaId;
    if (
      owner?.kind !== "persona" ||
      owner.personaId !== buyer ||
      by !== "trade" ||
      from !== null ||
      objectId !== receivingPile(fact)
    )
      throw new DomainValidationError("receipt", "only the player's receiving pile may pass");
    state = applyOwnershipPass(state, fact.receipt);
  }
  if ("actorId" in fact) {
    const after = legs(fact).reduce(
      (at, payload) => changeAmounts(at, { type: "resource.transferred", payload }),
      state,
    );
    if (
      fact.action === "shop-rent" ||
      fact.action === "shop-work" ||
      fact.action === "shop-service"
    )
      return after;
    const { actorId, kind, money, unitPrice } = fact;
    const prior = state.saleStories?.filter((row) => row.actorId !== actorId) ?? [];
    return {
      ...after,
      saleStories: [
        ...prior,
        { actorId, kind, money, unitPrice, side: fact.action === "shop-buy" ? "sold" : "bought" },
      ],
    };
  }
  if (fact.action === "stall-buy") {
    const { stall } = fact;
    if (
      !stalls.some(
        (row) =>
          row.personaId === stall.personaId &&
          row.stockId === stall.stockId &&
          row.limit === stall.limit &&
          row.unitPrice === stall.unitPrice &&
          row.tillId === stall.tillId &&
          row.kind === stall.kind &&
          row.money === stall.money &&
          row.spaceId === stall.spaceId,
      ) ||
      fact.buyerId === stall.personaId
    )
      throw new DomainValidationError("stall", "no matching terms");
    const after = legs(fact).reduce(
      (at, payload) => changeAmounts(at, { type: "resource.transferred", payload }),
      state,
    );
    if (
      usableResource(
        after,
        after.entities.find((row) => row.objectId === stall.stockId),
      )?.quantity
    )
      return after;
    return applyStallFact(after, { action: "stall-withdraw", personaId: stall.personaId });
  }
  const kept = without(fact.personaId);
  if (kept.length === stalls.length) throw new DomainValidationError("stall", "no posting");
  const after = kept.length ? { ...rest, stalls: kept } : rest;
  if (!state.visitors || !stalls.find((row) => row.personaId === fact.personaId)?.until)
    return after;
  return {
    ...after,
    visitors: state.visitors.map((body) =>
      body.personaId === fact.personaId && body.stallTerm
        ? { ...body, stallTerm: { ...body.stallTerm, posted: false } }
        : body,
    ),
  };
}

// A non-holder can prove which quote they saw without learning the count or revision.
export const shopStockTag = (
  salt: string,
  stockId: string,
  available: number,
  revisions?: WorldState["quoteRevisions"],
) =>
  sha256Hex(
    canonicalBytes([
      salt,
      stockId,
      available,
      revisions?.find((row) => row.stockId === stockId)?.revision ?? "0",
    ]),
  );

/** Players pay and receive in hand. A resident may also use a pile at their feet. */
function usablePile(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  spaceId: SpaceId,
  id: string,
  user: WorldPersonaId | WorldEntity,
) {
  const thing = pile(state, id, spaceId);
  if (!thing || thing.movement?.status === "active") return;
  const holder =
    typeof user === "string"
      ? { kind: "persona" as const, personaId: user }
      : characterHolder(user.objectId);
  if (withheldFrom(state, policy.ownership, id, holder)) return;
  if (thing.heldBy)
    return sameOwner(thing.heldBy, holder) ? usableResource(state, thing) : undefined;
  if (
    typeof user !== "string" &&
    thing.locationId === user.locationId &&
    (user.locationId || samePose(thing, user))
  )
    return usableResource(state, thing);
  return undefined;
}

function residentPayment(
  policy: WorldBehaviorPolicy,
  { state }: MobilityState,
  spaceId: SpaceId,
  personaId: WorldPersonaId,
  action: PlayerPayment | ServicePayment,
  shopQuoteSalt: string | undefined,
): PaymentFact | string {
  const missing = "Those terms are no longer available.";
  const { shops } = policy;
  if (!shops) return missing;
  const terms =
    action.kind === "shop-buy"
      ? shops.listings.find((row) => row.stockId === action.stockId)
      : shops.playerOffers?.find((row) => row.id === action.offerId);
  if (!terms) return missing;
  const { actorId } = terms;
  const resident = state.entities.find((row) => row.objectId === actorId);
  if (
    !resident ||
    !active(resident) ||
    resident.spaceId !== spaceId ||
    resident.movement?.status === "active"
  )
    return missing;
  const { purseId, unitPrice } = action;
  const playerPile = (id: string) => usablePile(policy, state, spaceId, id, personaId);
  const residentPile = (id: string) => usablePile(policy, state, spaceId, id, resident);
  if ("stockId" in terms) {
    if (action.kind !== "shop-buy" || !shopQuoteSalt) return missing;
    const quote = shopPrice(policy, state, terms.stockId, personaId);
    if (!quote) return personalAmount(policy, state, terms, personaId).reason || missing;
    if (
      !quote.available ||
      quote.unitPrice !== unitPrice ||
      shopStockTag(shopQuoteSalt, terms.stockId, quote.available, state.quoteRevisions) !==
        action.stockTag
    )
      return `The stock or price changed. The posted price is now ${quote.unitPrice} ${shops.money}.${quote.available ? "" : " Sold out."}`;
  } else {
    if (
      action.kind !==
      ("when" in terms
        ? "shop-service"
        : ({ purchase: "shop-sell", wages: "shop-work", rent: "shop-rent" } as const)[
            terms.purpose
          ])
    )
      return missing;
    const { amount, reason } = personalAmount(policy, state, terms, personaId);
    if (amount === undefined) return reason;
    if (amount !== unitPrice) return `The posted amount is now ${amount} ${shops.money}.`;
  }
  if (playerPile(purseId)?.kind !== shops.money) return "Use a held purse and an available till.";
  // Permission to use someone else's pile does not make it the seller's account.
  const tillId =
    terms.tillId ??
    policy.ownership?.belongings?.find(({ objectId, owner }) => {
      if (owner?.kind !== "character" || owner.objectId !== actorId) return false;
      const money = residentPile(objectId);
      return (
        money?.kind === shops.money &&
        sameOwner(ownerOf(state, policy.ownership, objectId)?.owner ?? null, owner) &&
        canTransfer(policy, state, move(purseId, objectId, shops.money, unitPrice))
      );
    })?.objectId;
  if (!tillId || residentPile(tillId)?.kind !== shops.money)
    return "Use a held purse and an available till.";
  const base = { personaId, spaceId, actorId, tillId, purseId, money: shops.money, unitPrice };
  if (action.kind === "shop-service")
    return { ...base, action: action.kind, offerId: action.offerId };
  if (action.kind === "shop-rent") return { ...base, action: action.kind, offerId: action.offerId };
  const residentGoodsId =
    "stockId" in terms ? terms.stockId : "receiveId" in terms ? terms.receiveId : undefined;
  if (!residentGoodsId) return missing;
  const kind = residentPile(residentGoodsId)?.kind;
  if (!kind || kind === shops.money || playerPile(action.goodsId)?.kind !== kind)
    return "Use a matching pile in your hands.";
  const goods = { ...base, kind, residentGoodsId, goodsId: action.goodsId };
  return action.kind === "shop-buy"
    ? { ...goods, action: action.kind }
    : { ...goods, action: action.kind, offerId: action.offerId };
}

const refuse = (reason: string) => ({ ok: false, code: "stall-unavailable", reason }) as const;
function settlePayment(
  policy: WorldBehaviorPolicy,
  map: InstalledMap,
  current: MobilityState,
  personaId: WorldPersonaId,
  fact: PaymentFact | Extract<StallFact, { action: "stall-buy" }>,
) {
  const { state } = current;
  if (
    policy.shops &&
    (fact.action === "shop-buy" || fact.action === "shop-sell" || fact.action === "stall-buy")
  ) {
    const target =
      fact.action === "shop-buy"
        ? { stockId: fact.residentGoodsId }
        : fact.action === "stall-buy"
          ? { stall: fact.stall }
          : { offerId: fact.offerId };
    const allowance = shopAllowance(state, policy.shops, { personaId }, target);
    if (allowance) {
      if (!allowance.remaining)
        return refuse(`Your limit renews at ${allowance.renewsAt} world milliseconds.`);
      fact = { ...fact, charge: allowance.charge };
    }
  }
  for (const move of legs(fact)) {
    if (!canTransfer(policy, state, move))
      return refuse("The goods or payment cannot be transferred.");
  }
  if (fact.action !== "shop-rent") {
    const receipt = receiptTitle(state, policy, receivingPile(fact), {
      kind: "persona",
      personaId,
    });
    if (receipt) fact = { ...fact, receipt };
  }
  const decision = { ok: true, fact, state: applyStallFact(state, fact) } as const;
  if ("actorId" in fact && !carries(map, decision.state, characterHolder(fact.actorId as ObjectId)))
    return refuse("They cannot carry that much.");
  return canCarry(map, { ...current, state: decision.state }, personaId)
    ? decision
    : refuse("You cannot carry that much.");
}

type WageOffer = Extract<
  NonNullable<NonNullable<WorldBehaviorPolicy["shops"]>["playerOffers"]>[number],
  { when: unknown }
>;

function matches(when: WageOffer["when"], world: ConditionWorld, player: GamePerson): boolean {
  switch (when.is) {
    case "all":
      return when.of.every((part) => matches(part, world, player));
    case "any":
      return when.of.some((part) => matches(part, world, player));
    case "not":
      return !matches(when.of, world, player);
    default:
      return physicalCondition(when, world, player);
  }
}

/** An act supplies transient evidence. A standing condition must become true in this act. */
export function payForService(
  policy: WorldBehaviorPolicy,
  map: InstalledMap,
  before: WorldState,
  state: WorldState,
  player: VisitorIdentity,
  evidence: NonNullable<ConditionWorld["evidence"]>,
) {
  const { personaId } = player;
  const view = (at: WorldState, facts: ConditionWorld["evidence"] = []): ConditionWorld => {
    const bodies = visitorsOf(at);
    const body = bodies.body(player);
    return {
      elements: at.elements,
      time: at.simulationTime,
      thing: (id) => findEntity(at.entities, id),
      visitors: body && isPlaced(body) ? [body] : [],
      holds: (who, id) =>
        who === personaId && visitorInventory(bodies.held(), personaId).some((item) => item === id),
      evidence: facts,
    };
  };
  const after = view(state, evidence);
  const prior = view(before);
  const spaceId = visitorsOf(state).body(player)?.spaceId;
  const offer = policy.shops?.playerOffers?.find(
    (row) =>
      "when" in row &&
      after.thing(row.actorId)?.spaceId === spaceId &&
      matches(row.when, after, player) &&
      !matches(row.when, prior, player),
  );
  if (!offer || !spaceId) return { ok: true, state } as const;
  const { amount, reason } = personalAmount(policy, before, offer, personaId);
  if (amount === undefined) return refuse(reason);
  const current = { state, possessions: visitorsOf(state).held() };
  for (const purseId of visitorInventory(current.possessions, personaId)) {
    const fact = residentPayment(
      policy,
      current,
      spaceId,
      personaId,
      { kind: "shop-service", offerId: offer.id, purseId, unitPrice: amount },
      undefined,
    );
    if (typeof fact === "string") continue;
    const payment = settlePayment(policy, map, current, personaId, fact);
    if (payment.ok && payment.fact.action === "shop-service")
      return { ok: true, state: payment.state, wage: payment.fact } as const;
  }
  return refuse("The wage cannot be paid. Check the till and hold a purse with room.");
}

export function decideStall(
  policy: WorldBehaviorPolicy,
  map: InstalledMap,
  current: MobilityState,
  { personaId, spaceId }: { personaId: WorldPersonaId; spaceId: SpaceId },
  action: StallAction,
  shopQuoteSalt?: string,
) {
  const { state } = current;
  const { shops } = policy;
  const rows = openStalls(state);
  const accept = (fact: StallFact) =>
    ({ ok: true, fact, state: applyStallFact(state, fact) }) as const;
  if (!shops) return refuse("There are no shops here.");
  const settle = (fact: PaymentFact | Extract<StallFact, { action: "stall-buy" }>) =>
    settlePayment(policy, map, current, personaId, fact);
  if ("goodsId" in action || action.kind === "shop-rent") {
    const terms = residentPayment(policy, current, spaceId, personaId, action, shopQuoteSalt);
    return typeof terms === "string" ? refuse(terms) : settle(terms);
  }
  const mine = rows.find((row) => row.personaId === personaId);
  if (action.kind === "stall-withdraw")
    return mine ? accept({ action: action.kind, personaId }) : refuse("You have no stall.");
  const { stockId, unitPrice } = action;
  if (!Number.isSafeInteger(unitPrice) || unitPrice < 1)
    return refuse("Choose a positive whole price.");
  if (action.kind === "stall-post") {
    const kind = usableResource(state, pile(state, stockId, spaceId))?.kind;
    if (
      !kind ||
      kind === shops.money ||
      !amountKind(policy, kind)?.splits ||
      shops.listings.some((row) => row.stockId === stockId)
    )
      return refuse("Choose a divisible pile of goods.");
    const limit = action.limit;
    if (limit !== undefined) {
      const cap = shops.stallLimits?.find((row) => row.kind === kind);
      if (!cap || !Number.isSafeInteger(limit) || limit < 1 || limit > cap.units)
        return refuse("Choose a positive limit within the pack limit for these goods.");
    }
    const stall = {
      ...(limit !== undefined && { limit }),
      personaId,
      spaceId,
      stockId,
      tillId: action.tillId,
      kind,
      money: shops.money,
      unitPrice,
    };
    if (!standingStall(state, policy.ownership, stall))
      return refuse("Put down your own stock and till here.");
    if (!mine && rows.length >= MAX_STALLS && !rows.some((row) => row.stockId === stockId))
      return refuse("No room for another stall.");
    const terms = stallTerms(state, shops, personaId);
    if (!terms || (terms.paid && action.renewFee === undefined)) {
      if (action.fee !== undefined || action.renewFee !== undefined || action.purseId !== undefined)
        return refuse("No fee is due for this posting.");
      return accept({
        action: action.kind,
        stall: { ...stall, ...(terms?.until && { until: String(terms.until) }) },
      });
    }
    const { amount, tillId, durationMs, paid, until } = terms;
    const cost = `The stall fee is ${amount} ${shops.money}.`;
    if (
      paid
        ? !durationMs || action.renewFee !== amount || action.fee !== undefined
        : action.fee !== amount || action.renewFee !== undefined
    )
      return refuse(cost);
    const { purseId } = action;
    const account = findEntity(state.entities, tillId);
    if (
      !account ||
      account.heldBy ||
      !pile(state, tillId, account.spaceId) ||
      !purseId ||
      usablePile(policy, state, spaceId, purseId, personaId)?.kind !== shops.money ||
      !canTransfer(policy, state, move(purseId, tillId, shops.money, amount))
    )
      return refuse(`${cost} Use a held purse with enough money and an available fee pile.`);
    const end = durationMs && (paid && until ? until : state.simulationTime) + BigInt(durationMs);
    return accept({
      action: action.kind,
      stall: { ...stall, ...(end && { until: String(end) }) },
      payment: { purseId, tillId, amount },
    });
  }
  const stall = rows.find((row) => row.stockId === stockId);
  if (
    !stall ||
    stall.personaId === personaId ||
    stall.spaceId !== spaceId ||
    stall.money !== shops.money ||
    stall.unitPrice !== unitPrice ||
    !standingStall(state, policy.ownership, stall)
  )
    return refuse("Those terms are no longer available.");
  const { purseId, receiveId } = action;
  for (const id of [purseId, receiveId]) {
    if (!usablePile(policy, state, spaceId, id, personaId))
      return refuse("Use a purse and receiving pile in your hands that you may use.");
  }
  const fact = { action: action.kind, stall, buyerId: personaId, purseId, receiveId } as const;
  return settle(fact);
}

export const shopsFamily: VisitorFamily<"shops"> = {
  id: "shops",
  // Same minute as posting, accepting or withdrawing a trade.
  lengths: {
    "shop-buy": 60_000,
    "shop-sell": 60_000,
    "shop-work": 60_000,
    "shop-rent": 60_000,
    "stall-post": 60_000,
    "stall-buy": 60_000,
    "stall-withdraw": 60_000,
  },
};
