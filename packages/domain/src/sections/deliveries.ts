import { DomainValidationError } from "../actor-process.js";
import {
  type Delivery,
  type DeliveryEventData,
  deliveryDue,
  validateDeliveries,
  validateDeliveriesAt,
} from "../deliveries.js";
import { declare } from "../events/declaration.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    deliveries: {
      state: "deliveries";
      command: "deliveries";
      events: DeliveryEventData;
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
  events: { "delivery.due": declare(1, null, null, null) },
  reduce(state, event, advanced) {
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
