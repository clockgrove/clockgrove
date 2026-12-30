import type { WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import { ambientDark } from "../visitor/light.js";
import type { VisitorMap } from "../visitor/map.js";
import { openings } from "../visitor/spans.js";

export function passageSenses({ spaces }: Pick<VisitorMap, "spaces">, state?: WorldState) {
  const open = spaces.filter((space) => space.denyEntry === undefined);
  const accessible = new Set(open.map((space) => space.id));
  const darkRooms = new Map<string, string[]>();
  for (const room of spaces) if (ambientDark(room, state)) darkRooms.set(room.id, [room.id]);
  for (const room of spaces) for (const id of room.lights ?? []) darkRooms.get(id)?.push(room.id);
  return {
    ...(darkRooms.size && { darkRooms: Object.fromEntries(darkRooms) }),
    soundExits: Object.fromEntries(
      open.map(({ id, exits }) => [
        id,
        exits.map(({ to }) => to).filter((to) => accessible.has(to)),
      ]),
    ),
  };
}

/** Reuse the installed graph unless a physical cover currently seals a passage. */
export function currentSenses(policy: WorldPerceptionPolicy, state?: WorldState) {
  const map = policy.coveredMap;
  if (!map) return policy;
  const current = openings(map, state);
  return current === map && !map.spaces.some((room) => room.darkWhen)
    ? policy
    : passageSenses(current, state);
}
