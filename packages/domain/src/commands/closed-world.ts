// package-export: *

import type { ContainmentCommandType } from "./containment-commands.js";

type Refusal = (payload: unknown) => string | undefined;

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

/**
 * Every containment command and whether it can make food or water appear. `null` conserves
 * quantity (moves, consumes, retires, or exchanges through a modelled boundary); a function
 * returns the payload path that creates quantity from nothing. Listing every command forces a
 * decision when the catalog grows.
 */
const CREATES_RESOURCE: Readonly<Record<ContainmentCommandType, Refusal | null>> = {
  "boundary.exchange": null,
  "object.create": (payload) => {
    const quantity = record(record(record(payload)?.object)?.resource)?.quantity;
    return quantity === undefined || quantity === 0
      ? undefined
      : "payload.object.resource.quantity";
  },
  "object.move_within_space": null,
  "object.retire": null,
  "object.restore": null,
  "object.allow": null,
  "containment.put": null,
  "containment.remove": null,
  "containment.transfer": null,
  "resource.offer": () => "payload.quantity",
  "resource.consume": null,
  "object.give": null,
  "resource.transfer": null,
  // Dividing, joining and leaving conserve; making uses up what the pack's recipe says; a rule's turn
  // is a declared cause the journal records.
  "amount.divide": null,
  "amount.join": null,
  "amount.single": null,
  "shop.pay": null,
  "amount.make": null,
  "amount.settle": null,
  "surface.interact": null,
  "surface.repair": null,
  // A purchase's grant is an outside cause the journal records; a refund removes.
  // Watering removes water; harvesting is an ordinary transfer out of the plant.
  "plot.grant": null,
  "plot.water": null,
  "plot.harvest": null,
  // Clearing and planting move no resource; a draw is an ordinary transfer.
  "plot.clear": null,
  "plot.plant": null,
  // A claim moves nothing; giving one up may only remove the food on its crop.
  "plot.claim": null,
  "plot.release": null,
  "water.draw": null,
  // Offers move nothing; a settled trade is two ordinary transfers.
  "delivery.act": null,
  "trade.offer": null,
  "trade.accept": null,
  "trade.decline": null,
  "trade.withdraw": null,
  "purchase.grant": null,
  "purchase.refund": null,
};

/**
 * The closed-world rule: food, water and declared amounts enter a world only through a modelled cause (a
 * boundary exchange, or initial inventory in actor components), never by a command that
 * creates quantity. Returns the payload path of the offending quantity, else undefined.
 */
export function closedWorldRefusal(command: {
  type: string;
  payload: unknown;
}): string | undefined {
  if (!Object.hasOwn(CREATES_RESOURCE, command.type)) return undefined;
  return CREATES_RESOURCE[command.type as ContainmentCommandType]?.(command.payload);
}
