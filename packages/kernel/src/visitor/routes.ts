import type { CommonsState } from "@clockgrove/domain";
import type { VisitorMap } from "./map.js";

type Ways = Pick<VisitorMap, "spaces">;
export type Rooms = ReadonlyMap<
  string,
  { readonly exits: readonly { readonly name: string; readonly to: string }[] }
>;

/** The rooms sound passes between: the pack's own that visitors may enter. */
export function openRooms(policy: Ways): Rooms {
  return new Map(
    policy.spaces.filter((room) => room.denyEntry === undefined).map((room) => [room.id, room]),
  );
}

/**
 * The open rooms with those visitors built and the ways to and from them. Who a built room admits
 * shuts out people, not sound.
 */
export function roomsWithBuilt(policy: Ways, commons: CommonsState | undefined): Rooms {
  const rooms = new Map(openRooms(policy));
  const built = commons?.rooms ?? [];
  for (const { id, exits } of policy.spaces) {
    const room = built.find(({ spaceId }) => spaceId === id);
    if (!room && !rooms.has(id)) continue;
    rooms.set(id, {
      exits: [
        ...exits,
        ...built
          .filter(({ fromSpaceId }) => fromSpaceId === id)
          .map(({ exit, spaceId }) => ({ name: exit, to: spaceId })),
        ...(room ? [{ name: room.returnExit, to: room.fromSpaceId }] : []),
      ],
    });
  }
  return rooms;
}

export interface Route {
  /** How many ways out lie between the two rooms. */
  readonly ways: number;
  /** The first of them; none for the starting room itself. */
  readonly exit?: string;
}

/** Each room within `radius` ways out of `start`, on a shortest path; ties follow exit order. */
export function routes(rooms: Rooms, start: string, radius: number): ReadonlyMap<string, Route> {
  const found = new Map<string, Route>();
  if (!rooms.has(start)) return found;
  found.set(start, { ways: 0 });
  let frontier = [start];
  for (let ways = 1; ways <= radius && frontier.length; ways++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const { name, to } of rooms.get(id)!.exits) {
        if (!rooms.has(to) || found.has(to)) continue;
        found.set(to, { ways, exit: found.get(id)!.exit ?? name });
        next.push(to);
      }
    }
    frontier = next;
  }
  return found;
}
