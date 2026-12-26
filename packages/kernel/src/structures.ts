// package-export: *
import type { StructurePart } from "@clockgrove/domain";

/**
 * The parts in the fixed order settling reads them: lowest first, by how many parts down to the
 * ground, then in the order the pack declares them. A pack's structure has no loops.
 */
export function settlingOrder(parts: readonly StructurePart[]): StructurePart[] {
  const byId = new Map(parts.map((part) => [part.id, part]));
  const depth = new Map<string, number>();
  const depthOf = (part: StructurePart): number => {
    const known = depth.get(part.id);
    if (known !== undefined) return known;
    const below = [...part.restsOn, ...part.joinedTo].map((id) => depthOf(byId.get(id)!));
    const found = below.length ? 1 + Math.max(...below) : 0;
    depth.set(part.id, found);
    return found;
  };
  return parts
    .map((part, index) => ({ part, index, depth: depthOf(part) }))
    .sort((a, b) => a.depth - b.depth || a.index - b.index)
    .map(({ part }) => part);
}

/** What holds a standing part up now: the standing parts it rests on, else those it hangs from. */
export function holdersOf(part: StructurePart, standing: (id: string) => boolean): string[] {
  const resting = part.restsOn.filter(standing);
  return resting.length ? resting : part.joinedTo.filter(standing);
}

/**
 * Each standing part's load in grams: its own mass and what the parts it holds pass down to it.
 * A part shares its load equally among what holds it, in whole grams, the remainder to the first.
 */
export function loadsOf(
  ordered: readonly StructurePart[],
  standing: (id: string) => boolean,
  mass: (id: string) => number,
): Map<string, number> {
  const loads = new Map<string, number>();
  for (const part of [...ordered].reverse()) {
    if (!standing(part.id)) continue;
    const load = (loads.get(part.id) ?? 0) + mass(part.id);
    loads.set(part.id, load);
    const holders = holdersOf(part, standing);
    holders.forEach((holder, index) => {
      const share = Math.floor(load / holders.length) + (index === 0 ? load % holders.length : 0);
      loads.set(holder, (loads.get(holder) ?? 0) + share);
    });
  }
  return loads;
}

/**
 * The next part to fall: the first standing part, in settling order, that has lost everything
 * holding it up or carries more than it bears. Undefined when every standing part holds.
 */
export function nextFall(
  ordered: readonly StructurePart[],
  standing: (id: string) => boolean,
  mass: (id: string) => number,
): StructurePart | undefined {
  const loads = loadsOf(ordered, standing, mass);
  return ordered.find((part) => {
    if (!standing(part.id)) return false;
    const held = part.restsOn.length + part.joinedTo.length === 0;
    if (!held && !holdersOf(part, standing).length) return true;
    return loads.get(part.id)! - mass(part.id) > part.bears;
  });
}

/**
 * The parts whose loss makes `part` fall: when nothing holds it up, those that did; when it is
 * overloaded, those that held what it now bears, at any height above it.
 */
export function lossesOf(
  ordered: readonly StructurePart[],
  part: StructurePart,
  standing: (id: string) => boolean,
): ReadonlySet<string> {
  const lost = ({ restsOn, joinedTo }: StructurePart) =>
    (restsOn.some(standing) ? restsOn : [...restsOn, ...joinedTo]).filter((id) => !standing(id));
  if (!holdersOf(part, standing).length && lost(part).length) return new Set(lost(part));
  const borne = new Set([part.id]);
  const losses = new Set<string>();
  for (const above of ordered) {
    if (!standing(above.id) || !holdersOf(above, standing).some((id) => borne.has(id))) continue;
    borne.add(above.id);
    for (const id of lost(above)) losses.add(id);
  }
  return losses;
}

/**
 * Where a falling part comes to rest: on the first standing part found down what held it, in
 * declared order (what it rests on, then what it hung from), or, with none, on the ground where
 * the last part down that way stood (`at`). A part with nothing under it falls where it stood.
 */
export function landing(
  ordered: readonly StructurePart[],
  id: string,
  standing: (id: string) => boolean,
): { readonly on?: string; readonly at: string } {
  const byId = new Map(ordered.map((part) => [part.id, part]));
  const passed = new Set<string>([id]);
  let at = id;
  const down = (from: string): string | undefined => {
    const part = byId.get(from)!;
    for (const next of [...part.restsOn, ...part.joinedTo]) {
      if (passed.has(next)) continue;
      passed.add(next);
      if (standing(next)) return next;
      at = next;
      const found = down(next);
      if (found) return found;
    }
    return undefined;
  };
  const on = down(id);
  return on ? { on, at: on } : { at };
}
