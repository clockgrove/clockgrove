import type { WorldEvent } from "@clockgrove/domain";
import type { WorkCommand } from "../systems/utility/work.js";

/** Ordinary commands may only emit their own events in the selecting decision. */
const WORK_EVENT_TYPES: Readonly<Record<WorkCommand["type"], readonly string[]>> = Object.freeze({
  "amount.make": ["amount.made"],
  "plot.claim": ["plot.claimed", "claim.tended"],
  "shop.pay": ["shop.paid"],
  "trade.accept": ["trade.settled"],
  "trade.decline": ["trade.declined"],
  "trade.offer": ["trade.offered"],
  "trade.withdraw": ["trade.withdrawn"],
  "plot.clear": ["growth.integrated", "plot.cleared", "claim.tended"],
  "water.draw": ["resource.transferred"],
  "plot.harvest": ["resource.transferred", "plot.seeds-gathered", "claim.tended"],
  "plot.plant": ["growth.integrated", "plot.planted", "claim.tended"],
  "resource.transfer": ["resource.transferred"],
  "plot.water": ["growth.integrated", "plot.watered", "claim.tended"],
});
/** The most events one act of work journals: a harvest's transfer, seed and tending. */
export const MAX_WORK_EVENTS = 3;
/**
 * Whether an event is an act of the work its actor has just selected, at the same instant: of a
 * type that work journals, and from the thing the action names (a crop or a well) or into it (a
 * store).
 */
export function isWorkEvent(events: readonly WorldEvent[], index: number): boolean {
  const event = events[index]!;
  let at = index - 1;
  while (at >= 0 && events[at]!.type !== "routine.selected") at -= 1;
  const chosen = events[at];
  if (
    chosen?.type !== "routine.selected" ||
    chosen.simulationTime !== event.simulationTime ||
    chosen.payload.objectId !== event.attribution.effectiveActorId
  )
    return false;
  const { workAct: kind, targetObjectId } = chosen.payload.action;
  if (
    !kind ||
    !Object.hasOwn(WORK_EVENT_TYPES, kind) ||
    !WORK_EVENT_TYPES[kind as WorkCommand["type"]].includes(event.type)
  )
    return false;
  if (event.type === "shop.paid")
    return event.payload.purpose === "sale" && event.payload.goods.fromObjectId === targetObjectId;
  if (event.type !== "resource.transferred") return true;
  const { fromObjectId, toObjectId } = event.payload;
  return (
    fromObjectId === targetObjectId ||
    (kind === "resource.transfer" && toObjectId === targetObjectId)
  );
}
