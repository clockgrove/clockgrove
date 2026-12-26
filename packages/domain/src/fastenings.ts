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
  /** The word that opens and fastens it, from either side. */
  readonly word?: string;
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

/** A brace must still stand free at the passage after the act settles. */
export function canBraceAt(state: WorldState, objectId: string, spaceId: string) {
  const thing = findEntity(state.entities, objectId);
  return (
    !!thing &&
    entityIsActive(thing) &&
    !thing.useCondition?.broken &&
    thing.spaceId === spaceId &&
    thing.heldBy === undefined &&
    thing.containment?.containerId === undefined &&
    !isBorne(state, thing.objectId)
  );
}

/** Displacing a brace ends it permanently, even if the thing returns to the same room. */
export function bracesAfter(before: WorldState, next: WorldState): WorldState {
  const facts = next.fastenings;
  if (!facts?.braces.length || (before.entities === next.entities && before.lifts === next.lifts))
    return next;
  const braces = facts.braces.filter(
    ({ objectId, spaceId }) =>
      canBraceAt(next, objectId, spaceId) ||
      // A place reduction sees the world's braces but only the things loaded for this event.
      (!findEntity(next.entities, objectId) && !findEntity(before.entities, objectId)),
  );
  return braces.length === facts.braces.length
    ? next
    : { ...next, fastenings: { ...facts, braces } };
}
