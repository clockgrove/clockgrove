import { decodeOpaqueId } from "@clockgrove/contracts";
import { remembersPassage, type VisitorObserver } from "./knowledge.js";
import type { VisitorMap } from "./map.js";
import { op, visit } from "./steps.js";

export type VisitorRefusal = {
  readonly ok: false;
  readonly code: "not-joined" | "unknown-space" | "no-exit" | "too-dark" | "entry-denied";
  readonly reason: string;
};

export const notJoined = {
  ok: false,
  code: "not-joined",
  reason: "Join as a visitor first.",
} as const;

export const unknownSpace = {
  ok: false,
  code: "unknown-space",
  reason: "This space is unavailable to visitors.",
} as const;

export function entryDenial(reason: string): VisitorRefusal {
  return { ok: false, code: "entry-denied", reason };
}

type Room = VisitorMap["spaces"][number];

function reverseExit(policy: VisitorMap, room: Room, exit: Room["exits"][number]) {
  const returns =
    policy.spaces.find((s) => s.id === exit.to)?.exits.filter((e) => e.to === room.id) ?? [];
  if (exit.reverse !== undefined) return exit.reverse;
  const named = returns.filter((e) => e.reverse === exit.name);
  if (named.length === 1) return named[0]?.name;
  if (
    returns.length === 1 &&
    returns[0]?.reverse === undefined &&
    room.exits.filter((e) => e.to === exit.to).length === 1
  )
    return returns[0]?.name;
  return;
}

// package-export
export function remembersVisitorExit(
  policy: VisitorMap,
  visitor: VisitorObserver,
  room: Room,
  exit: Room["exits"][number],
) {
  return remembersPassage(
    visitor,
    decodeOpaqueId(room.id, "SpaceId"),
    exit.to,
    exit.name,
    reverseExit(policy, room, exit),
  );
}
type Space = VisitorMap["spaces"][number];
const spaceIndexes = new WeakMap<VisitorMap["spaces"], ReadonlyMap<string, Space>>();

export function indexedSpaces({ spaces }: Pick<VisitorMap, "spaces">): ReadonlyMap<string, Space> {
  const index = op(spaceIndexes.get(spaces));
  if (index) return index;
  const built = new Map<string, Space>();
  for (const space of spaces) {
    visit();
    if (!op(built.has(space.id))) op(built.set(space.id, space));
  }
  op(spaceIndexes.set(spaces, built));
  return built;
}

/** The pack's space `id`, found through the pack's index. */
// package-export
export function visitorSpace(
  policy: VisitorMap,
  id: string,
): VisitorMap["spaces"][number] | undefined {
  return op(indexedSpaces(policy).get(id));
}

export function enterable(policy: VisitorMap, spaceId: string) {
  const room = op(indexedSpaces(policy).get(spaceId));
  return room !== undefined && room.denyEntry === undefined;
}
