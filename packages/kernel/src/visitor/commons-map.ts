import type { CommonsPolicy, CommonsState } from "@clockgrove/domain";
import type { VisitorMap } from "./map.js";
import { type Rooms, roomsWithBuilt, routes } from "./routes.js";

// Reprojecting for a companion or another anchor must start with the authored
// exits and entry rules, never another person's permissions.
const sources = new WeakMap<VisitorMap["spaces"], VisitorMap["spaces"]>();

/** Commons actions may still refer to a built-on plot by its lot name. */
// package-export
export function commonsLotNames(policy: VisitorMap, eligible: ReadonlySet<string>) {
  const lots = sources.get(policy.spaces) ?? policy.spaces;
  return lots.filter(({ id }) => eligible.has(id)).map(({ id, name }) => ({ id, name }));
}

type Setting = CommonsPolicy["settings"][number];

export const empty: CommonsState = {
  owners: [],
  rooms: [],
  consumed: [],
  objects: [],
  settings: [],
  proposals: [],
  made: 0,
  proposed: 0,
};

export function ownersOf(commons: CommonsState, spaceId: string): readonly string[] {
  return commons.owners.find((entry) => entry.spaceId === spaceId)?.personaIds ?? [];
}

export function currentOption(commons: CommonsState, setting: Setting): string {
  return (
    commons.settings.find((entry) => entry.settingId === setting.id)?.optionId ?? setting.initial
  );
}

function reverseRooms(rooms: Rooms) {
  const reverse = new Map(
    [...rooms.keys()].map((id) => [id, { exits: [] as { name: string; to: string }[] }]),
  );
  for (const [from, room] of rooms) {
    for (const exit of room.exits) reverse.get(exit.to)?.exits.push({ name: exit.name, to: from });
  }
  return reverse;
}

/** Compare both directions of passage on the permanent map, independent of invitations and hours. */
export function cutsPassage(
  policy: VisitorMap,
  commons: CommonsState,
  spaceId: string,
  target: string,
  positions: readonly string[],
) {
  const entry = policy.entrySpaceId;
  if (entry === spaceId) return true;
  const rooms = new Map(
    roomsWithBuilt({ spaces: sources.get(policy.spaces) ?? policy.spaces }, commons),
  );
  const owners = new Map(commons.owners.map((owner) => [owner.spaceId, owner.personaIds]));
  for (const owner of commons.owners)
    if (owner.excluded?.includes(target)) rooms.delete(owner.spaceId);
  const reverse = reverseRooms(rooms);
  const holders = owners.get(spaceId)!;
  const before = routes(rooms, entry, rooms.size);
  const back = routes(reverse, entry, reverse.size);
  rooms.delete(spaceId);
  reverse.delete(spaceId);
  const after = routes(rooms, entry, rooms.size);
  const returns = routes(reverse, entry, reverse.size);
  for (const id of rooms.keys()) {
    const other = owners.get(id);
    const shared =
      other?.length === holders.length && holders.every((owner, i) => owner === other[i]);
    if (!shared && before.has(id) && !after.has(id)) return true;
    if ((!shared || positions.includes(id) || after.has(id)) && back.has(id) && !returns.has(id))
      return true;
  }
  return false;
}

/**
 * The visitor map moves read for one persona: built rooms, their exits, entry and opening hours.
 * Closures govern entry only. Given the persona's `anchor`, neither the space they stand in nor,
 * when that is a built room, the space it was built from is closed to them, so a change of access
 * or hours never strands anyone: the return exits always lead back toward the declared map. A room
 * that cleared under them is bare ground they may stand on, with one way out, to the entry space.
 * A room built on a lot once cleared may hold someone who never came in through the space it was
 * built from, so there that space stays closed to whoever it refuses, and the return exit leads
 * them to the entry space instead.
 */
// package-export
export function commonsVisitorMap<P extends VisitorMap>(
  policy: P,
  commons: CommonsState | undefined,
  personaId: string,
  simulationTime: bigint,
  anchor?: string,
): P {
  const rules = policy.commons;
  if (!rules) return policy;
  const state = commons ?? empty;
  const way = new Set<string>();
  if (anchor !== undefined) {
    way.add(anchor);
    const from = state.rooms.find((entry) => entry.spaceId === anchor)?.fromSpaceId;
    if (state.cleared?.includes(anchor)) way.add(policy.entrySpaceId);
    else if (from !== undefined) way.add(from);
  }
  const closed = new Map<string, string>();
  for (const setting of rules.settings) {
    if (setting.kind !== "hours") continue;
    const selected = currentOption(state, setting);
    const option = setting.options.find((entry) => entry.id === selected);
    const day = BigInt(setting.dayLengthMs);
    const at = Number((((simulationTime % day) + day) % day) as bigint);
    if (option && !(at >= option.opensAtMs && at < option.closesAtMs))
      closed.set(setting.spaceId, setting.closedReason);
  }
  const source = sources.get(policy.spaces) ?? policy.spaces;
  const excluded = new Set(
    state.owners
      .filter((owner) => owner.excluded?.includes(personaId))
      .map((owner) => owner.spaceId),
  );
  if (
    !excluded.size &&
    !closed.size &&
    !state.rooms.length &&
    !rules.lots.length &&
    source === policy.spaces
  )
    return policy;
  const spaces = source.map((space) => {
    const room = state.rooms.find((entry) => entry.spaceId === space.id);
    const added = state.rooms
      .filter((entry) => entry.fromSpaceId === space.id)
      .map((entry) => ({
        name: entry.exit,
        to: entry.spaceId,
        showsDestination: ownersOf(state, entry.spaceId).includes(personaId),
      }));
    let next = added.length > 0 ? { ...space, exits: [...space.exits, ...added] } : space;
    if (room) {
      const { denyEntry: _denied, article: _article, proper: _proper, ...open } = next;
      const welcome =
        room.entry === "open" ||
        ownersOf(state, room.spaceId).includes(personaId) ||
        room.admitted.includes(personaId);
      next = {
        ...open,
        name: room.name,
        description: room.description,
        exits: [...open.exits, { name: room.returnExit, to: room.fromSpaceId }],
        ...(!welcome &&
          !way.has(room.spaceId) && {
            denyEntry: `That room is open only to those its owners invite.`,
          }),
      };
    }
    if (!room && space.id === anchor && rules.lots.includes(space.id)) {
      const { denyEntry: _denied, ...bare } = next;
      next = { ...bare, exits: [{ name: "out", to: policy.entrySpaceId }] };
    }
    if (excluded.has(space.id) && space.id !== anchor)
      return { ...next, denyEntry: "You have been excluded from this place." };
    const reason = closed.get(space.id);
    return reason === undefined || way.has(space.id) ? next : { ...next, denyEntry: reason };
  });
  const back = state.rooms.find(
    (entry) => entry.spaceId === anchor && state.cleared?.includes(entry.spaceId),
  );
  const projected =
    back && spaces.find(({ id }) => id === back.fromSpaceId)?.denyEntry !== undefined
      ? spaces.map((space) =>
          space.id === anchor
            ? {
                ...space,
                exits: space.exits.map((exit) =>
                  exit.name === back.returnExit ? { ...exit, to: policy.entrySpaceId } : exit,
                ),
              }
            : space,
        )
      : spaces;
  // An ejection through a child door cannot leave the player behind the new barrier.
  if (anchor && excluded.has(anchor)) {
    const rooms = new Map(roomsWithBuilt({ spaces: source }, state));
    for (const id of excluded) rooms.delete(id);
    const returns = routes(reverseRooms(rooms), policy.entrySpaceId, rooms.size);
    const index = projected.findIndex((room) => room.id === anchor);
    const current = projected[index];
    if (current)
      projected[index] = {
        ...current,
        exits: current.exits.filter((exit) => returns.has(exit.to)),
      };
  }
  sources.set(projected, source);
  return { ...policy, spaces: projected } as P;
}
