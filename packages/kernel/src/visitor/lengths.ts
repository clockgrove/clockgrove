import type { VisitorFamily, VisitorFamilyId } from "./family.js";
import type { VisitorMap } from "./map.js";
import { visitorFamilies } from "./registered.js";

/** Check each declaration against its own family before sharing the timing rules. */
export function collectActLengths(families: readonly VisitorFamily<VisitorFamilyId>[]) {
  const defaults = new Map<string, number>();
  const timeless = new Set<string>();
  for (const { id, lengths, timeless: fixed } of families) {
    for (const [kind, length] of Object.entries(lengths)) {
      if (defaults.has(kind)) throw new TypeError(`${id} gives ${kind} a second length`);
      defaults.set(kind, length);
    }
    for (const kind of fixed ?? []) {
      if (!Object.hasOwn(lengths, kind) || lengths[kind] !== 0)
        throw new TypeError(`${id} marks ${kind} timeless without declaring a zero length`);
      timeless.add(kind);
    }
  }
  return { defaults, timeless };
}

const { defaults, timeless } = collectActLengths(visitorFamilies());

/** Every kind of visitor act that has a length. */
// package-export
export const VISITOR_ACT_KINDS: readonly string[] = Object.freeze([...defaults.keys()].sort());

/** The kinds whose length a pack may change. */
// package-export
export const TIMED_ACT_KINDS: readonly string[] = Object.freeze(
  VISITOR_ACT_KINDS.filter((kind) => !timeless.has(kind)),
);

/** How long an act of this kind takes in the world, in milliseconds of its time. */
// package-export
export function visitorActLength(policy: Pick<VisitorMap, "actLengths">, kind: string): number {
  const own = timeless.has(kind) ? undefined : policy.actLengths?.[kind];
  const length = own ?? defaults.get(kind);
  if (length === undefined) throw new TypeError(`no length for the visitor act ${kind}`);
  return length;
}

/** Standing instructions cannot issue controls or confirm tearing up media. */
// package-export
export function canRepeatAct(policy: Pick<VisitorMap, "actLengths">, kind: string): boolean {
  return (
    TIMED_ACT_KINDS.includes(kind) &&
    !["stand", "join", "leave", "referee", "bring", "withdraw", "tear"].includes(kind) &&
    visitorActLength(policy, kind) > 0
  );
}
