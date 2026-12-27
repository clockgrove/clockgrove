import type { SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { visitorRoute, visitorSpace, visitorsOf } from "@clockgrove/kernel";
import type { SightedRead } from "./family.js";

interface Step {
  from: SpaceId;
  exit: string;
  reason: string | undefined;
  obstacles: number;
}

/** Search only the caller's map. A guessed id cannot distinguish an unseen place from a missing one. */
export async function wayBack(
  { authorization, visitor, state, sight, withMoves }: SightedRead,
  backTo: string,
) {
  const { anchor, policy } = sight;
  const refused = {
    ok: false,
    code: "no-route",
    reason: "You don't know a way back there.",
  } as const;
  if (!anchor) return refused;
  const body = visitorsOf(state).body({ ...visitor, principalId: authorization.principalId });
  const visited = visitorRoute(body);
  if (!visited.has(backTo) || !visited.has(anchor)) return refused;
  function answer(steps: Step[]) {
    const exits = steps.map((step) => step.exit);
    const text = steps
      .map(({ exit, reason }) => (reason ? `${exit} (${reason})` : exit))
      .join(" → ");
    return { ok: true as const, hint: { backTo, exits, text: text || "You are already there." } };
  }
  if (anchor === backTo) return answer([]);
  const first = visitorSpace(policy, anchor)?.exits.find(({ to }) => visited.has(to));
  if (!first) return refused;
  return (
    (await withMoves(first.name, (judge) => {
      function search(start: SpaceId, allowBlocked: boolean) {
        const reached = new Map<string, Step>();
        let frontier = new Map<SpaceId, WorldState | undefined>([[start, state]]);
        while (frontier.size) {
          const next = new Map<SpaceId, WorldState | undefined>();
          const sameDistance = new Set<string>();
          for (const [from, projected] of frontier) {
            const room = visitorSpace(policy, from);
            if (!room || room.denyEntry !== undefined) continue;
            for (const { name, to } of room.exits) {
              const previous = reached.get(to);
              if (!visited.has(to) || to === start || (previous && !sameDistance.has(to))) continue;
              const step = judge(from, name, projected);
              if (!step || step.spaceId !== to || (!allowBlocked && step.reason !== undefined))
                continue;
              const obstacles =
                (reached.get(from)?.obstacles ?? 0) + Number(step.reason !== undefined);
              // Finish this distance before expanding it. A later path may need fewer changes.
              if (previous && previous.obstacles <= obstacles) continue;
              reached.set(to, { from, exit: name, reason: step.reason, obstacles });
              sameDistance.add(to);
              next.delete(step.spaceId);
              next.set(step.spaceId, step.state);
            }
          }
          if (reached.has(backTo)) {
            const steps: Step[] = [];
            for (let step = reached.get(backTo); step; step = reached.get(step.from))
              steps.push(step);
            return answer(steps.reverse());
          }
          frontier = next;
        }
        return undefined;
      }
      return search(anchor, false) ?? search(anchor, true);
    })) ?? refused
  );
}
