import { passageHeld, visitorDark, visitorRoute, visitorsOf } from "@clockgrove/kernel";
import { visitorPlaces } from "../visitors.js";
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
  const places = visitorPlaces(policy, visitorRoute(body), (id) =>
    visitorDark(policy, id, state, observer.senses),
  );
  const map = new Map(places.map((place) => [place.spaceId, place]));
  if (!map.has(backTo)) return refused;

  // In breadth-first order the first arrival needs the fewest moves.
  const queue: string[] = [anchor];
  const reached = new Map<string, { from: string; exit: string }>();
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
    for (const { name, to } of map.get(from)?.exits ?? []) {
      if (!to || to === anchor || reached.has(to) || passageHeld(policy, state, from, name))
        continue;
      reached.set(to, { from, exit: name });
      queue.push(to);
    }
  }
  return refused;
}
