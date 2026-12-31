// package-export: *

import type { SimTimeMs } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { isCharacter } from "./characters.js";
import { materialQuantitySchema, resourceKindSchema } from "./components/catalog/index.js";
import { findEntity } from "./entity-list.js";
import { MAX_ORDERS, MAX_PLAYER_ORDERS } from "./orders.js";
import { sameHolder } from "./people.js";
import { MAX_SIM_TIME } from "./state-checks.js";
import { applyTradeMoves, type TradeMoves, tradeMovesSchema } from "./trades.js";
import { type Holder, holderSchema } from "./visitor-body.js";
import type { WorldEvent, WorldState } from "./world.js";

// Use the trade name limit for offer and object identifiers.
const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const time = z.bigint().min(0n).max(MAX_SIM_TIME);
const quantity = materialQuantitySchema.refine((n) => n > 0);
const goods = z.union([
  z.strictObject({ objectId: id }),
  z.strictObject({ kind: resourceKindSchema, quantity }),
]);
const terms = z.strictObject({
  deliveryId: id,
  debtor: holderSchema,
  creditor: holderSchema,
  give: goods,
  storeId: id.optional(),
  inReturn: goods.optional(),
  learnReturn: z.string().min(1).optional(),
  deadline: time,
});
const audience = {
  witnesses: z.array(id).optional(),
  playerWitnesses: z.array(id).optional(),
};
const entry = terms.extend({
  ...audience,
  offeredBy: z.enum(["debtor", "creditor"]),
  offeredAt: time,
  acceptedAt: time.optional(),
  remaining: quantity,
  nextAt: time,
});

type Parties = { readonly debtor: Holder; readonly creditor: Holder };
export type DeliveryTerms = Readonly<Omit<z.infer<typeof terms>, keyof Parties>> &
  Parties & {
    readonly deadline: SimTimeMs;
  };
export type Delivery = DeliveryTerms & {
  readonly witnesses?: readonly string[];
  readonly playerWitnesses?: readonly string[];
  readonly offeredBy: "debtor" | "creditor";
  readonly offeredAt: SimTimeMs;
  readonly acceptedAt?: SimTimeMs;
  readonly remaining: number;
  readonly nextAt: SimTimeMs;
};
export type DeliveryEventData = {
  readonly type: "delivery.due";
  readonly payload: {
    readonly deliveryId: string;
    readonly outcome: "warning" | "lapsed" | "broken";
  };
};

const units = ({ give }: DeliveryTerms) => ("quantity" in give ? give.quantity : 1);
function warning(at: bigint, deadline: bigint): SimTimeMs {
  // The last quarter, rounded up to a tick, capped at one simulation hour.
  const lead = (deadline - at + 3n) / 4n;
  return (deadline - (lead > 3_600_000n ? 3_600_000n : lead)) as SimTimeMs;
}

function valid(d: Delivery): boolean {
  return (
    entry.safeParse(d).success &&
    !sameHolder(d.debtor, d.creditor) &&
    d.offeredAt < d.deadline &&
    d.remaining <= units(d) &&
    (d.acceptedAt === undefined
      ? d.nextAt === d.deadline && d.remaining === units(d)
      : d.acceptedAt >= d.offeredAt &&
        d.acceptedAt < d.deadline &&
        (d.nextAt === d.deadline || d.nextAt === warning(d.acceptedAt, d.deadline)))
  );
}

export function validateDeliveriesAt(list: readonly Delivery[], at: SimTimeMs): void {
  for (const d of list)
    if (
      (d.acceptedAt ?? d.offeredAt) > at ||
      d.nextAt < at ||
      (d.acceptedAt !== undefined &&
        d.nextAt === d.deadline &&
        warning(d.acceptedAt, d.deadline) > at)
    )
      throw new DomainValidationError("state.deliveries.nextAt", "invalid delivery time");
}

export function validateDeliveries(list: readonly Delivery[]): void {
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.length > MAX_ORDERS ||
    list.some((d, i) => !valid(d) || (i > 0 && list[i - 1]!.deliveryId >= d.deliveryId))
  )
    throw new DomainValidationError("state.deliveries", "invalid delivery");
}

/** Only an offer. The caller resolves both parties and any store in their place. */
export function offerDelivery(
  list: readonly Delivery[],
  proposal: DeliveryTerms,
  by: Holder,
  at: SimTimeMs,
): readonly Delivery[] | undefined {
  if (list.length >= MAX_ORDERS || !terms.safeParse(proposal).success) return;
  let pending = 0;
  for (const d of list) {
    if (d.deliveryId === proposal.deliveryId) return;
    if (d.acceptedAt === undefined && sameHolder(by, d[d.offeredBy])) {
      pending++;
      if (pending >= MAX_PLAYER_ORDERS) return;
    }
  }
  const offeredBy = sameHolder(by, proposal.debtor) ? "debtor" : "creditor";
  if (!sameHolder(by, proposal[offeredBy])) return;
  const d: Delivery = {
    ...proposal,
    offeredBy,
    offeredAt: at,
    remaining: units(proposal),
    nextAt: proposal.deadline,
  };
  if (!valid(d)) return;
  return [...list, d].sort((a, b) => (a.deliveryId < b.deliveryId ? -1 : 1));
}

/** The other party accepts or declines, the proposer can withdraw, and only a creditor releases. */
export function answerDelivery(
  list: readonly Delivery[],
  deliveryId: string,
  by: Holder,
  action: "accept" | "decline" | "withdraw" | "release",
  at: SimTimeMs,
  heard: Pick<Delivery, "witnesses" | "playerWitnesses"> = {},
): readonly Delivery[] | undefined {
  const d = list.find((one) => one.deliveryId === deliveryId);
  if (!d || at < (d.acceptedAt ?? d.offeredAt) || at >= d.deadline) return;
  if (action === "release") {
    if (d.acceptedAt === undefined || !sameHolder(by, d.creditor)) return;
  } else {
    const proposer = d[d.offeredBy];
    const other = d.offeredBy === "debtor" ? d.creditor : d.debtor;
    if (d.acceptedAt !== undefined || !sameHolder(by, action === "withdraw" ? proposer : other))
      return;
    if (action === "accept") {
      const { learnReturn: _private, ...agreement } = d;
      return list.map((one) =>
        one === d
          ? { ...agreement, ...heard, acceptedAt: at, nextAt: warning(at, d.deadline) }
          : one,
      );
    }
  }
  return list.filter((one) => one !== d);
}

/** A committed gift or deposit. A split transfers units but not the named source object. */
export type DeliveredGoods = {
  readonly from: Holder;
  readonly to: Holder | { readonly storeId: string };
  readonly wholeObjectId?: string;
  readonly amount?: { readonly kind: string; readonly quantity: number };
};

export function creditDelivery(list: readonly Delivery[], move: DeliveredGoods, at: SimTimeMs) {
  const { from, to, wholeObjectId, amount } = move;
  if (amount && !quantity.safeParse(amount.quantity).success)
    throw new DomainValidationError("delivery.quantity", "invalid quantity");
  let left = amount?.quantity ?? 0;
  const eligible = list
    .filter(
      (d) =>
        d.acceptedAt !== undefined &&
        at >= d.acceptedAt &&
        at < d.deadline &&
        sameHolder(d.debtor, from) &&
        ("storeId" in to ? d.storeId === to.storeId : sameHolder(d.creditor, to)),
    )
    .sort((a, b) => (a.deadline === b.deadline ? 0 : a.deadline < b.deadline ? -1 : 1));
  const credits = new Map<Delivery, number>();
  for (const d of eligible) {
    if ("objectId" in d.give) {
      if (d.give.objectId !== wholeObjectId || credits.size) continue;
      credits.set(d, 1);
      break;
    }
    if (d.give.kind !== amount?.kind || left <= 0) continue;
    const paid = Math.min(left, d.remaining);
    left -= paid;
    credits.set(d, paid);
  }
  const kept: Delivery[] = [];

  const deliveries = list.flatMap((d) => {
    const paid = credits.get(d);
    if (!paid) return [d];
    if (paid < d.remaining) return [{ ...d, remaining: d.remaining - paid }];
    kept.push(d);
    return [];
  });
  return { deliveries, kept };
}

/** Fold an actual handover into the same state as its movement, including on replay. */
export function settleDelivery(state: WorldState, move: DeliveredGoods): WorldState {
  if (!state.deliveries) return state;
  const { deliveries } = creditDelivery(state.deliveries, move, state.simulationTime);
  const before = state.deliveries;
  if (deliveries.length === before.length && deliveries.every((d, i) => d === before[i]))
    return state;
  return withDeliveries(state, deliveries);
}

export function withDeliveries(state: WorldState, deliveries: readonly Delivery[]): WorldState {
  const { deliveries: _before, ...rest } = state;
  return deliveries.length ? { ...rest, deliveries } : rest;
}

export function deliverObject(
  state: WorldState,
  from: Holder,
  to: DeliveredGoods["to"],
  wholeObjectId: string,
): WorldState {
  if (!state.deliveries) return state;
  const amount = findEntity(state.entities, wholeObjectId)?.resource;
  return settleDelivery(state, { from, to, wholeObjectId, ...(amount?.quantity && { amount }) });
}

/** Direct physical commands only. Automatic flows never carry a giver. */
export function settleHandover(state: WorldState, from: Holder, event: WorldEvent): WorldState {
  function destination(id: string): DeliveredGoods["to"] {
    const target = findEntity(state.entities, id);
    return isCharacter(target) ? { kind: "character", objectId: target.objectId } : { storeId: id };
  }
  switch (event.type) {
    case "containment.put":
    case "containment.transferred": {
      const into =
        event.type === "containment.transferred"
          ? event.payload.toContainerId
          : event.payload.containerId;
      return deliverObject(state, from, destination(into), event.payload.objectId);
    }
    case "amount.joined":
    case "resource.transferred": {
      const { toObjectId, kind, quantity } = event.payload;
      return settleDelivery(state, {
        from,
        to: destination(toObjectId),
        amount: { kind, quantity },
      });
    }
    default:
      return state;
  }
}

export function deliveryDue(d: Delivery): DeliveryEventData["payload"] {
  return {
    deliveryId: d.deliveryId,
    outcome: d.acceptedAt === undefined ? "lapsed" : d.nextAt < d.deadline ? "warning" : "broken",
  };
}

const writtenDeadline = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/u)
  .refine((s) => BigInt(s) <= MAX_SIM_TIME);
const answer = z.strictObject({
  kind: z.enum(["delivery-accept", "delivery-decline", "delivery-withdraw", "delivery-release"]),
  deliveryId: id,
});
const proposal = z.strictObject({
  kind: z.literal("delivery-offer"),
  other: holderSchema,
  role: z.enum(["debtor", "creditor"]),
  promised: goods,
  deadline: writtenDeadline,
  inReturn: goods.optional(),
  storeId: id.optional(),
});
export const deliveryActionSchema = z.union([proposal, answer]);
export type DeliveryAction = z.infer<typeof deliveryActionSchema>;
export function parseDeliveryAction(value: unknown) {
  return deliveryActionSchema.safeParse(value).data;
}

const factSchema = z.union([
  z.strictObject({
    action: z.literal("delivery-offer"),
    ...audience,
    by: holderSchema,
    terms: terms.extend({ deadline: writtenDeadline }),
    acceptedBy: id.optional(),
    moves: z.custom<TradeMoves>((moves) => tradeMovesSchema.safeParse(moves).success).optional(),
  }),
  answer.omit({ kind: true }).extend({
    action: answer.shape.kind,
    ...audience,
    by: holderSchema,
    moves: z.custom<TradeMoves>((moves) => tradeMovesSchema.safeParse(moves).success).optional(),
  }),
]);
export type DeliveryFact = z.infer<typeof factSchema>;
export function parseDeliveryFact(value: unknown) {
  return factSchema.safeParse(value).data;
}

export function deliveryAnswer(kind: z.infer<typeof answer>["kind"]) {
  return (
    {
      "delivery-accept": "accept",
      "delivery-decline": "decline",
      "delivery-withdraw": "withdraw",
      "delivery-release": "release",
    } as const
  )[kind];
}

function matchesReturn(state: WorldState, d: Delivery, moves: TradeMoves) {
  const goods = d.inReturn;
  if (!goods || moves.changes.length > 1) return false;
  const [change] = moves.changes;
  if (change?.type === "resource.transferred")
    return (
      !moves.hands.length &&
      "kind" in goods &&
      change.payload.kind === goods.kind &&
      change.payload.quantity === goods.quantity
    );
  const [hand] = moves.hands;
  if (!hand || moves.hands.length !== 1 || !sameHolder(hand.to, d.debtor)) return false;
  if (d.offeredBy === "debtor" && hand.learn !== d.learnReturn) return false;
  if ("objectId" in goods) return !change && hand.objectId === goods.objectId;
  if (change && (change.type !== "amount.divided" || change.payload.objectId !== hand.objectId))
    return false;
  const amount = change?.payload ?? findEntity(state.entities, hand.objectId)?.resource;
  return amount?.kind === goods.kind && amount.quantity === goods.quantity;
}

/** Replay the second assent and any payment together, without consulting today's policy. */
export function applyDeliveryFact(state: WorldState, fact: DeliveryFact): WorldState {
  const { deliveries = [], simulationTime: at } = state;
  const by = fact.by as Holder;
  let next: readonly Delivery[] | undefined;
  let moves: TradeMoves | undefined;
  if (fact.action === "delivery-offer") {
    next = offerDelivery(
      deliveries,
      { ...fact.terms, deadline: BigInt(fact.terms.deadline) } as DeliveryTerms,
      by,
      at,
    );
    if (next && fact.acceptedBy) {
      return applyDeliveryFact(withDeliveries(state, next), {
        action: "delivery-accept",
        deliveryId: fact.terms.deliveryId,
        ...deliveryAudience(fact),
        by: { kind: "character", objectId: fact.acceptedBy },
        ...(fact.moves && { moves: fact.moves }),
      });
    }
    if (fact.moves) throw new DomainValidationError("delivery.moves", "payment without agreement");
  } else {
    next = answerDelivery(
      deliveries,
      fact.deliveryId,
      by,
      deliveryAnswer(fact.action),
      at,
      deliveryAudience(fact),
    );
    const accepted =
      fact.action === "delivery-accept"
        ? deliveries.find((d) => d.deliveryId === fact.deliveryId)
        : undefined;
    moves = fact.moves;
    if (moves ? !accepted || !matchesReturn(state, accepted, moves) : !!accepted?.inReturn)
      throw new DomainValidationError("delivery.moves", "payment disagrees with agreement");
  }
  if (!next) throw new DomainValidationError("delivery.action", "invalid consent");
  return withDeliveries(moves ? applyTradeMoves(state, moves) : state, next);
}

function deliveryAudience(fact: DeliveryFact) {
  return {
    ...(fact.witnesses && { witnesses: fact.witnesses }),
    ...(fact.playerWitnesses && { playerWitnesses: fact.playerWitnesses }),
  };
}

/** Only a release can remove a live agreement without settlement before the deadline. */
export function deliveryChanges(before: WorldState, state: WorldState, release: boolean) {
  const changes: { delivery: Delivery; outcome: "promised" | "kept" | "defaulted" | "released" }[] =
    [];
  if (before.deliveries === state.deliveries) return changes;
  const active = (world: WorldState) =>
    new Map(
      world.deliveries?.filter((d) => d.acceptedAt !== undefined).map((d) => [d.deliveryId, d]),
    );
  const was = active(before),
    now = active(state);
  for (const [key, delivery] of now)
    if (!was.has(key)) changes.push({ delivery, outcome: "promised" });
  for (const [key, delivery] of was)
    if (!now.has(key))
      changes.push({
        delivery,
        outcome: release
          ? "released"
          : state.simulationTime >= delivery.deadline
            ? "defaulted"
            : "kept",
      });
  return changes;
}
