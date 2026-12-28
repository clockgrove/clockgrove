// package-export: *

import { entityIsActive } from "./ecology/ecology.js";
import { findEntity } from "./entity-list.js";
import { isBorne } from "./people.js";
import type { WorldState } from "./world.js";

/** What holds a door, a passage, a container's lid, or a thing to another thing. */
export const FASTENING_KINDS = ["lock", "latch", "bar", "wedge", "chain", "nail"] as const;
export type FasteningKind = (typeof FASTENING_KINDS)[number];

/** Where a fastening sits: on an exit (with its return), or on a thing. */
export type FasteningPlace =
  | { readonly spaceId: string; readonly exit: string }
  | { readonly entityId: string };

export interface Fastening {
  readonly id: string;
  readonly kind: FasteningKind;
  readonly on: FasteningPlace;
  /** The other thing a thing fastened by `on.entityId` is held to; absent, it fastens a container. */
  readonly to?: string;
  /** The thing whose carrying opens and fastens it, from either side. */
  readonly keyId?: string;
  readonly alternateKeys?: readonly string[];
  /** The word that opens and fastens it, from either side. */
  readonly word?: string;
  /** A living fastening also hears whispers when explicitly enabled. */
  readonly allowWhisper?: boolean;
  /** The force it stands before it breaks, in kilogram-force. */
  readonly withstands: number;
  /** Whether it starts fastened; default true. */
  readonly fastened: boolean;
  /** Only its key opens it: no word, no hand, no force. */
  readonly sealed?: true;
}

export type PassageMap = readonly {
  readonly id: string;
  readonly exits: readonly {
    readonly name: string;
    readonly to: string;
    readonly reverse?: string;
  }[];
}[];

/**
 * The exit of `exit`'s destination that leads back to `spaceId`, the door's other side: the one
 * `exit` names as its `reverse`, else the one that names `exit` as its own, else the only way back
 * when no other way joins the two places. Undefined when no return is paired with it.
 */
export function returnExit(spaces: PassageMap, spaceId: string, exit: string): string | undefined {
  const room = spaces.find((space) => space.id === spaceId);
  const way = room?.exits.find((e) => e.name === exit);
  if (!room || !way) return undefined;
  return pairedExit(spaces, room, way);
}

/** Also used where the visitor already resolved the passage. */
export function pairedExit(
  spaces: PassageMap,
  room: PassageMap[number],
  way: PassageMap[number]["exits"][number],
) {
  const spaceId = room.id;
  const exit = way.name;
  if (way.reverse !== undefined) return way.reverse;
  const returns =
    spaces.find((space) => space.id === way.to)?.exits.filter((e) => e.to === spaceId) ?? [];
  const named = returns.filter((e) => e.reverse === exit);
  if (named.length === 1) return named[0]!.name;
  if (
    returns.length === 1 &&
    returns[0]!.reverse === undefined &&
    room.exits.filter((e) => e.to === way.to).length === 1
  )
    return returns[0]!.name;
  return undefined;
}

/** A destroyed or removed end no longer anchors a fastening. */
export function solidEnd(state: WorldState, id: string) {
  const thing = findEntity(state.entities, id);
  return (
    !!thing &&
    entityIsActive(thing) &&
    !thing.useCondition?.broken &&
    !thing.useCondition?.consumed &&
    !state.elements?.things[id]?.ash
  );
}

/** A brace must still stand free at the passage after the act settles. */
export function canBraceAt(state: WorldState, objectId: string, spaceId: string) {
  const thing = findEntity(state.entities, objectId);
  return (
    !!thing &&
    solidEnd(state, objectId) &&
    thing.spaceId === spaceId &&
    thing.heldBy === undefined &&
    thing.containment?.containerId === undefined &&
    !isBorne(state, thing.objectId)
  );
}

/** A lost anchor breaks the tie even if the anchor is later put back. */
export function severTies(state: WorldState, ids: readonly string[]): WorldState {
  const { latches, ...holds } = state.fastenings ?? { latches: {}, braces: [] };
  return {
    ...state,
    fastenings: {
      ...holds,
      latches: { ...latches, ...Object.fromEntries(ids.map((id) => [id, "broken" as const])) },
    },
  };
}

/** Displacing a brace ends it permanently, even if the thing returns to the same room. */
export function bracesAfter(before: WorldState, next: WorldState): WorldState {
  if (
    before.entities === next.entities &&
    before.lifts === next.lifts &&
    before.elements === next.elements
  )
    return next;
  // Remember severed ties, so restoring the fuel does not fasten it again.
  const lost = (id: string) => !!findEntity(before.entities, id) && !solidEnd(next, id);
  const severed = next.elements?.ties?.filter(
    (tie) => (lost(tie.objectId) || lost(tie.to)) && next.fastenings?.latches[tie.id] !== "broken",
  );
  if (severed?.length)
    next = severTies(
      next,
      severed.map((tie) => tie.id),
    );
  const facts = next.fastenings;
  if (!facts || (!facts.braces.length && !facts.bars?.length)) return next;
  // Place reductions see all holds but only the entities loaded for this event.
  const stays = (id: string, spaceId: string) =>
    canBraceAt(next, id, spaceId) ||
    (!findEntity(next.entities, id) && !findEntity(before.entities, id));
  const braces = facts.braces.filter(({ objectId, spaceId }) => stays(objectId, spaceId));
  const bars = facts.bars?.filter(
    ({ objectId, targetId, spaceId }) => stays(objectId, spaceId) && stays(targetId, spaceId),
  );
  return braces.length === facts.braces.length && bars?.length === facts.bars?.length
    ? next
    : { ...next, fastenings: { ...facts, braces, ...(bars && { bars }) } };
}
