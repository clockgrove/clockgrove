import { previewVisitorMove } from "@clockgrove/application";
import type { SpaceId } from "@clockgrove/contracts";
import { borneBy, personaHolder, type WorldState } from "@clockgrove/domain";
import { decideVisitorAction, visitorRoute, visitorSpace, visitorsOf } from "@clockgrove/kernel";
import { visitorRoles, withClientTransaction } from "@clockgrove/persistence";
import type { SightedRead } from "./family.js";

interface Step {
  from: SpaceId;
  exit: string;
  reason?: string;
}

/** Search only the caller's map. A guessed id cannot distinguish an unseen place from a missing one. */
export async function wayBack(
  { authorization, client, visitor, state, sight, installed, roles }: SightedRead,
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
  const lift = borneBy(state, personaHolder(visitor.personaId), anchor);
  const bearers =
    lift?.bearers.flatMap((one) =>
      one.kind === "persona" ? visitorsOf(state).using(one.personaId) : [],
    ) ?? [];
  const bearerRoles = bearers.length
    ? await withClientTransaction(client, { authorization }, () =>
        visitorRoles(client, visitor, bearers),
      )
    : {};
  const actor = { ...observer, possessions, roles, bearerRoles };
  const map = { ...installed, policy };

  function search(start: SpaceId, allowBlocked: boolean) {
    const queue: { from: SpaceId; projected: WorldState | undefined }[] = [
      { from: start, projected: state },
    ];
    const reached = new Map<string, Step>();
    for (const { from, projected } of queue) {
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
          queue.push({ from: step.spaceId, projected: undefined });
          continue;
        }
        const step = previewVisitorMove(map, actor, projected, from, name);
        if (!step || (!allowBlocked && step.reason !== undefined)) continue;
        reached.set(to, {
          from,
          exit: name,
          ...(step.reason !== undefined && { reason: step.reason }),
        });
        queue.push({ from: step.spaceId, projected: step.state });
      }
    }
    return undefined;
  }
  return search(anchor, false) ?? search(anchor, true) ?? refused;
}
