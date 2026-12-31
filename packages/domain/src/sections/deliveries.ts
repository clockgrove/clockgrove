import type { ObjectId } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import {
  applyDeliveryFact,
  type Delivery,
  type DeliveryEventData,
  type DeliveryFact,
  deliverObject,
  deliveryDue,
  settleDelivery,
  validateDeliveries,
  validateDeliveriesAt,
} from "../deliveries.js";
import { declare } from "../events/declaration.js";
import { sameHolder } from "../people.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";
import { applyTradeMoves, type TradeMoves } from "../trades.js";
import type { Holder } from "../visitor-body.js";

declare module "../section.js" {
  interface WorldSections {
    deliveries: {
      state: "deliveries";
      command: "deliveries";
      events:
        | DeliveryEventData
        | {
            readonly type: "delivery.acted";
            readonly payload: DeliveryFact & { readonly actorId: ObjectId };
          }
        | {
            readonly type: "delivery.given";
            readonly payload: {
              readonly actorId: ObjectId;
              readonly creditor: Holder;
              readonly moves: TradeMoves;
            };
          };
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly deliveries?: readonly Delivery[];
  }
}

export const deliveriesSection: WorldSection<"deliveries"> = {
  id: "deliveries",
  state: {
    deliveries: {
      ends: true,
      check(state) {
        validateOwnedPart(state.deliveries!, validateDeliveries);
        validateDeliveriesAt(state.deliveries!, state.simulationTime);
      },
      change(before, next) {
        if (next.deliveries && next.deliveries !== before.deliveries)
          validateOwnedPart(next.deliveries, validateDeliveries);
        if (
          next.deliveries &&
          (next.deliveries !== before.deliveries || next.simulationTime !== before.simulationTime)
        )
          validateDeliveriesAt(next.deliveries, next.simulationTime);
      },
    },
  },
  events: {
    "delivery.acted": declare(1, ["payload", "actorId"], null, null),
    "delivery.due": declare(1, null, null, null),
    "delivery.given": declare(1, ["payload", "actorId"], null, null),
  },
  reduce(state, event, advanced) {
    if (event.type === "delivery.acted") {
      const { actorId, ...fact } = event.payload;
      if (fact.by.kind !== "character" || fact.by.objectId !== actorId)
        throw new DomainValidationError("event.actorId", "wrong delivery actor");
      return applyDeliveryFact(advanced, fact);
    }
    if (event.type === "delivery.given") {
      const { actorId, creditor, moves } = event.payload;
      const from = { kind: "character", objectId: actorId } as const;
      const moved = applyTradeMoves(advanced, moves);
      const [hand] = moves.hands;
      const [change] = moves.changes;
      let next = moved;
      if (
        moves.changes.length <= 1 &&
        moves.hands.length === 1 &&
        hand &&
        sameHolder(hand.to, creditor) &&
        (!change || (change.type === "amount.divided" && change.payload.objectId === hand.objectId))
      )
        next = deliverObject(moved, from, creditor, hand.objectId);
      else if (!hand && moves.changes.length === 1 && change?.type === "resource.transferred")
        next = settleDelivery(moved, { from, to: creditor, amount: change.payload });
      if (next.deliveries === moved.deliveries)
        throw new DomainValidationError("event.moves", "gift does not settle a delivery");
      return next;
    }
    const { deliveryId, outcome } = event.payload;
    const d = state.deliveries?.find((one) => one.deliveryId === deliveryId);
    if (!d || d.nextAt !== event.simulationTime || deliveryDue(d).outcome !== outcome)
      throw new DomainValidationError("event.deliveryId", "delivery is not due");
    const { deliveries, ...rest } = advanced;
    const next =
      outcome === "warning"
        ? deliveries!.map((one) => (one === d ? { ...one, nextAt: d.deadline } : one))
        : deliveries!.filter((one) => one !== d);
    return next.length ? { ...rest, deliveries: next } : rest;
  },
};
