import type { WorldState } from "@clockgrove/domain";
import { tradeLapse, tradeLost, type WorldSemanticEvent } from "@clockgrove/kernel";
import type { VisitorAct } from "./act.js";
import { causedEvents } from "./causing.js";

/**
 * The end of each open offer that an act left without its goods: what it named was given, used up or
 * put down, or the plot it was from given up. `before` may be only the place of the world the act
 * read, of whose other things nothing is said.
 */
export function lostOffers(
  by: Pick<VisitorAct, "commandId" | "attribution" | "behavior">,
  before: WorldState,
  after: WorldState,
): readonly WorldSemanticEvent[] {
  if (!after.trades?.length) return [];
  const { policy } = by.behavior;
  const known = new Set<string>(before.entities.map(({ objectId }) => objectId));
  const lost = after.trades.filter((open) =>
    tradeLost(policy, after, open, (id) => !known.has(id)),
  );
  return causedEvents(
    by,
    after,
    lost.map((open) => ({ type: "trade.lapsed", payload: tradeLapse(open, "goods") }) as const),
  );
}
