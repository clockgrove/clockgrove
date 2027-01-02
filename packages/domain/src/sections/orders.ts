import { BY_ATTRIBUTION, declare } from "../events/declaration.js";
import {
  MAX_ORDERS,
  type OrderEventData,
  reduceOrderEvent,
  validateOrders,
  validateOrdersAt,
  type WorldOrder,
} from "../orders.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { listPart, validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    orders: {
      state: "orders";
      command: "orders";
      events: OrderEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    /** Orders players gave characters, in id order; absent until the first. */
    readonly orders?: readonly WorldOrder[];
  }
}

const ordersChange = listPart("orders", validateOrders, (r: WorldOrder) => r.orderId, MAX_ORDERS);

const reduce: SectionReducer<"orders"> = (state, event, advanced) => ({
  ...advanced,
  ...reduceOrderEvent(state, event),
});

export const ordersSection: WorldSection<"orders"> = {
  id: "orders",
  state: {
    orders: {
      order: 65,
      check(state) {
        validateOwnedPart(state.orders, validateOrders);
        validateOrdersAt(state.orders!, state.simulationTime);
      },
      change(before, next) {
        if (next.orders !== before.orders || next.simulationTime !== before.simulationTime)
          validateOrdersAt(next.orders ?? [], next.simulationTime);
        ordersChange(before, next);
      },
    },
  },
  // Never told to observers of the world: the player learns of an order only from what comes back.
  events: {
    "order.given": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
    "order.moved": declare(1, ["payload", "objectId"], null, null),
    "order.told": declare(1, ["payload", "objectId"], ["payload", "recipientId"], null),
    "order.tried": declare(1, ["payload", "objectId"], ["payload", "targetId"], null),
    "order.held": declare(1, null, ["payload", "objectId"], null),
    "order.stopped": declare(1, null, ["payload", "objectId"], null),
    "order.arrived": declare(1, ["payload", "objectId"], null, null),
    "order.reported": declare(1, ["payload", "objectId"], null, null),
  },
  reduce,
};
