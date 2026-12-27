import type { SpaceId } from "@clockgrove/contracts";
import { decideVisitorAction, visitorRoute, visitorSpace, visitorsOf } from "@clockgrove/kernel";
import type { SightedRead } from "./family.js";

/** Search only the caller's map. A guessed id cannot distinguish an unseen place from a missing one. */
export function wayBack({ authorization, visitor, state, sight }: SightedRead, backTo: string) {
  const { anchor, policy, observer } = sight;
  const refused = {
    ok: false,
    code: "no-route",
    reason: "You don't know a way back there.",
  } as const;
  if (!anchor) return refused;
  const body = visitorsOf(state).body({ ...visitor, principalId: authorization.principalId });
  const visited = visitorRoute(body);
  if (!visited.has(backTo) || !visited.has(anchor)) return refused;
  const actor = { ...observer, state };

  // In breadth-first order the first arrival needs the fewest moves.
  const queue: SpaceId[] = [anchor];
  const reached = new Map<string, { from: SpaceId; exit: string }>();
  for (const from of queue) {
    if (from === backTo) {
      const exits: string[] = [];
      for (let step = reached.get(from); step; step = reached.get(step.from)) exits.push(step.exit);
      exits.reverse();
      return {
        ok: true as const,
        hint: { backTo, exits, text: exits.length ? exits.join(" → ") : "You are already there." },
      };
    }
    // The visible map omits even remembered passages in darkness.
    const room = visitorSpace(policy, from);
    if (!room || room.denyEntry !== undefined) continue;
    for (const { name, to } of room.exits) {
      if (!visited.has(to) || to === anchor || reached.has(to)) continue;
      const move = decideVisitorAction(policy, from, { kind: "move", exit: name }, actor);
      if (!move.ok) continue;
      reached.set(move.spaceId, { from, exit: name });
      queue.push(move.spaceId);
    }
  }
  return refused;
}
