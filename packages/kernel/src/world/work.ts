import { isWorkAction, type WorkActionKind, type WorldEvent } from "@clockgrove/domain";

/** The ordinary events each kind of work may journal, after its `routine.selected`. */
const WORK_EVENT_TYPES: Readonly<Record<WorkActionKind, readonly string[]>> = Object.freeze({
  "clear-plot": ["growth.integrated", "plot.cleared", "claim.tended"],
  "draw-water": ["resource.transferred"],
  "harvest-plot": ["resource.transferred", "plot.seeds-gathered", "claim.tended"],
  "plant-plot": ["growth.integrated", "plot.planted", "claim.tended"],
  "store-food": ["resource.transferred"],
  trade: [
    "resource.transferred",
    "trade.settled",
    "trade.declined",
    "trade.offered",
    "trade.withdrawn",
  ],
  "water-plot": ["growth.integrated", "plot.watered", "claim.tended"],
});
/** The most events one act of work journals: a settled trade's two transfers and its settlement, or a
 * harvest's transfer, seed and tending. */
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
  const { kind, targetObjectId } = chosen.payload.action;
  if (!isWorkAction(kind) || !WORK_EVENT_TYPES[kind].includes(event.type)) return false;
  if (event.type !== "resource.transferred" || kind === "trade") return true;
  const { fromObjectId, toObjectId } = event.payload;
  return (kind === "store-food" ? toObjectId : fromObjectId) === targetObjectId;
}
