import type { CommonsPolicy, CommonsState } from "@clockgrove/domain";
import type { VisitorMap } from "./map.js";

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
  if (!closed.size && !state.rooms.length && !rules.lots.length && source === policy.spaces)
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
  sources.set(projected, source);
  return { ...policy, spaces: projected } as P;
}
