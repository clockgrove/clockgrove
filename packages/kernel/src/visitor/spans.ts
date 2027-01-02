import { returnExit, type WorldState } from "@clockgrove/domain";
import type { VisitorMap } from "./map.js";

type MapOfWays = Pick<VisitorMap, "spaces">;
type Placement = Pick<WorldState, "fastenings">;
type Exit = VisitorMap["spaces"][number]["exits"][number];

const gaps = new WeakMap<MapOfWays["spaces"], boolean>();

/** A gap can be declared on either face. Both banks contribute to the same span. */
export function gapAt(policy: MapOfWays, from: string, name: string) {
  const { spaces } = policy;
  let any = gaps.get(spaces);
  if (any === undefined) {
    any = spaces.some((room) => room.exits.some((exit) => exit.way?.gapMm));
    gaps.set(spaces, any);
  }
  if (!any) return;
  const exit = spaces.find((room) => room.id === from)?.exits.find((e) => e.name === name);
  if (!exit) return;
  const back = returnExit(spaces, from, name);
  const reverse = spaces.find((room) => room.id === exit.to)?.exits.find((e) => e.name === back);
  const gap = Math.max(exit.way?.gapMm ?? 0, reverse?.way?.gapMm ?? 0);
  return gap ? { gap, to: exit.to, back } : undefined;
}

/** End-to-end supports carry no more than the weakest link. */
export function spanCapacity(policy: MapOfWays, state: Placement, from: string, name: string) {
  const gap = gapAt(policy, from, name);
  if (!gap) return;
  let remaining = gap.gap;
  let bears = Number.MAX_SAFE_INTEGER;
  for (const placement of state.fastenings?.braces ?? []) {
    const { spaceId, exit, support } = placement;
    if (
      !support ||
      !((spaceId === from && exit === name) || (spaceId === gap.to && exit === gap.back))
    )
      continue;
    remaining = Math.max(0, remaining - support.spanMm);
    bears = Math.min(bears, support.bears);
  }
  return remaining ? 0 : bears;
}

export function supportedExit(policy: MapOfWays, state: Placement, from: string, exit: Exit) {
  const capacity = spanCapacity(policy, state, from, exit.name);
  return capacity === undefined
    ? exit
    : { ...exit, way: { ...exit.way, bears: Math.min(capacity, exit.way?.bears ?? capacity) } };
}

/** Floor covers seal air and light. An unsupported gap still passes both. */
export function openings<P extends MapOfWays>(policy: P, state?: Placement): P {
  const braces = state?.fastenings?.braces;
  if (!braces?.length) return policy;
  const closed = new Map<string, Set<string>>();
  function close(id: string, name: string) {
    const names = closed.get(id) ?? new Set();
    names.add(name);
    closed.set(id, names);
  }
  for (const { spaceId, exit, objectId, support } of braces) {
    if (support) continue;
    const face = policy.spaces
      .find((room) => room.id === spaceId)
      ?.exits.find((e) => e.name === exit);
    if (!face?.way?.covers?.includes(objectId)) continue;
    close(spaceId, exit);
    const back = returnExit(policy.spaces, spaceId, exit);
    if (back) close(face.to, back);
  }
  if (!closed.size) return policy;
  return {
    ...policy,
    spaces: policy.spaces.map((room) => {
      const names = closed.get(room.id);
      if (!names) return room;
      const exits = room.exits.filter((exit) => !names.has(exit.name));
      const lights = room.lights?.filter(
        (to) => !room.exits.some((exit) => exit.to === to) || exits.some((exit) => exit.to === to),
      );
      return { ...room, exits, ...(lights && { lights }) };
    }),
  };
}
