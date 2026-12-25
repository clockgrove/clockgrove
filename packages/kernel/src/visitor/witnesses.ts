import type { SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";

/** The characters who can see a visitor act in `spaceId`, and any they left behind in `fromSpaceId`. */
export function visitorWitnesses(state: WorldState, spaceId: SpaceId, fromSpaceId?: SpaceId) {
  const arrivals: string[] = [];
  const departures: string[] = [];
  for (const actor of state.entities) {
    if (!actor.conversationMode || (actor.lifecycle && actor.lifecycle.status !== "active"))
      continue;
    if (actor.spaceId === spaceId) arrivals.push(actor.objectId);
    if (fromSpaceId && actor.spaceId === fromSpaceId) departures.push(actor.objectId);
  }
  return { arrivals: arrivals.sort(), departures: departures.sort() };
}
