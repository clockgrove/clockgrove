import { previewVisitorMove } from "@clockgrove/application";
import type { SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { decideVisitorAction, visitorRoute, visitorSpace, visitorsOf } from "@clockgrove/kernel";
import type { SightedRead } from "./family.js";

interface Step {
  from: SpaceId;
  exit: string;
  reason?: string;
}

/** Search only the caller's map. A guessed id cannot distinguish an unseen place from a missing one. */
export function wayBack(
  { authorization, visitor, state, sight, installed, roles }: SightedRead,
  backTo: string,
) {
  const { anchor, policy, observer, possessions } = sight;
  const refused = {
    ok: false,
    code: "no-route",
    reason: "You don't know a way back there.",
  } as const;
  if (!anchor) return refused;
  const body = visitorsOf(state).body({ ...visitor, principalId: authorization.principalId });
  const visited = visitorRoute(body);
  if (!visited.has(backTo) || !visited.has(anchor)) return refused;
  const actor = { ...observer, possessions, roles };
  const map = { ...installed, policy };

  function search(start: SpaceId, allowBlocked: boolean) {
    // Insertion order keeps ties in pack order. Release each projection as its room is expanded.
    const queue = new Map<SpaceId, WorldState | undefined>([[start, state]]);
    const reached = new Map<string, Step>();
    for (const [from, projected] of queue) {
      queue.delete(from);
      if (from === backTo) {
        const steps: Step[] = [];
        for (let step = reached.get(from); step; step = reached.get(step.from)) steps.push(step);
        steps.reverse();
        const exits = steps.map((step) => step.exit);
        const text = steps
          .map(({ exit, reason }) => (reason ? `${exit} (${reason})` : exit))
          .join(" → ");
        return {
          ok: true as const,
          hint: { backTo, exits, text: text || "You are already there." },
        };
      }
      const room = visitorSpace(policy, from);
      if (!room || room.denyEntry !== undefined) continue;
      for (const { name, to } of room.exits) {
        if (!visited.has(to) || to === start || reached.has(to)) continue;
        // Beyond a refusal we know the map, but cannot predict how the player will get past it.
        if (!projected) {
          const step = decideVisitorAction(
            policy,
            from,
            { kind: "move", exit: name },
            { ...actor, state },
          );
          if (!step.ok) continue;
          reached.set(to, { from, exit: name });
          queue.set(step.spaceId, undefined);
          continue;
        }
        const step = previewVisitorMove(map, actor, projected, from, name);
        if (!step || (!allowBlocked && step.reason !== undefined)) continue;
        reached.set(to, {
          from,
          exit: name,
          ...(step.reason !== undefined && { reason: step.reason }),
        });
        queue.set(step.spaceId, step.state);
      }
    }
    return undefined;
  }
  return search(anchor, false) ?? search(anchor, true) ?? refused;
}
