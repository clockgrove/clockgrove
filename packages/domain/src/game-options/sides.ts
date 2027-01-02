// game-order: before activity
import { z } from "zod";
import {
  count,
  distinct,
  type GameOption,
  type GamePerson,
  id,
  ids,
  MAX_GAME_PLAYERS,
} from "../game-option.js";
import type { GamesState } from "../games.js";
/** A group of players with a common holding in one game. */
// package-export
export interface GameSide {
  readonly id: string;
  readonly name: string;
  /** One for an individual player, more for a group. */
  readonly capacity: number;
  readonly holds: {
    readonly things?: readonly string[];
    readonly places?: readonly string[];
    readonly people?: readonly string[];
  };
  /** The rule when the last member leaves. */
  readonly onAbandon:
    | { readonly kind: "hold" | "invite" }
    | { readonly kind: "dissolve"; readonly property: "release" };
}

// package-export
export interface PlayingSide extends GameSide {
  readonly departure?: {
    readonly personaId: string;
    readonly effect: "remaining" | "invite" | "hold" | "dissolve";
  };
}

/** A held place or entity has one side title until dissolution or the game's end. */
// package-export
export function sideHolding(games: GamesState | undefined, kind: "place" | "entity", id: string) {
  if (!games) return undefined;
  for (const game of games.open) {
    const side = game.sides?.find(
      ({ holds, departure }) =>
        departure?.effect !== "dissolve" &&
        (kind === "place"
          ? holds.places?.includes(id)
          : holds.things?.includes(id) || holds.people?.includes(id)),
    );
    if (side) return { kind: "side", gameId: game.gameId, sideId: side.id } as const;
  }
  return undefined;
}

/** A command names a particular user of a persona. Physical holders alone can only name the persona. */
// package-export
export function onGameSide(
  games: GamesState | undefined,
  title: NonNullable<ReturnType<typeof sideHolding>>,
  personaId: string,
  actor?: Partial<GamePerson>,
) {
  return (
    games?.open
      .find((game) => game.gameId === title.gameId)
      ?.players.some(
        (player) =>
          player.status === "playing" &&
          player.sideId === title.sideId &&
          player.personaId === personaId &&
          (actor?.personaId !== personaId ||
            (player.principalId === actor.principalId &&
              player.worldMembershipId === actor.worldMembershipId)),
      ) === true
  );
}

declare module "../games.js" {
  interface GameDeclaration {
    readonly sides?: readonly GameSide[];
  }
  interface GameStart {
    readonly sides?: readonly GameSide[];
  }
  interface OpenGame {
    readonly sides?: readonly PlayingSide[];
  }
  interface GameSeat {
    readonly sideId?: string;
  }
}
const CODE = "INVALID_POLICY";
const sideFields = {
  id,
  name: id,
  capacity: count.min(1).max(MAX_GAME_PLAYERS),
  holds: z.strictObject({
    things: ids(Number.MAX_SAFE_INTEGER).optional(),
    people: ids(Number.MAX_SAFE_INTEGER).optional(),
    places: ids(Number.MAX_SAFE_INTEGER).optional(),
  }),
  onAbandon: z.union([
    z.strictObject({ kind: z.enum(["hold", "invite"]) }),
    z.strictObject({ kind: z.literal("dissolve"), property: z.literal("release") }),
  ]),
};
const sides = z.strictObject(sideFields);
const playingSides = sides.extend({
  departure: z
    .strictObject({ personaId: id, effect: z.enum(["remaining", "invite", "hold", "dissolve"]) })
    .optional(),
});
type SeatAssignment = { readonly sideId?: string | undefined };
export function validSeats(game: {
  sides?:
    | readonly Pick<z.infer<typeof playingSides>, "id" | "capacity" | "departure">[]
    | undefined;
  players: readonly SeatAssignment[];
  invited?: readonly SeatAssignment[];
}) {
  const { sides, players, invited = [] } = game;
  const seats = [...players, ...invited];
  if (!sides) return seats.every((seat) => seat.sideId === undefined);
  return (
    sides.length > 0 &&
    seats.every((seat) =>
      sides.some(
        (side) =>
          side.id === seat.sideId &&
          side.departure?.effect !== "hold" &&
          side.departure?.effect !== "dissolve",
      ),
    ) &&
    sides.every(
      (side) => players.filter((player) => player.sideId === side.id).length <= side.capacity,
    )
  );
}

export const option: GameOption = {
  keys: ["sides"],
  start: { sides: distinct(sides, MAX_GAME_PLAYERS, (side) => side.id).optional() },
  starting: ({ sides }) => (sides ? { sides } : {}),
  started: ({ sides }) => (sides ? { sides } : {}),
  seat: { sideId: id.optional() },
  open: { sides: distinct(playingSides, MAX_GAME_PLAYERS, (side) => side.id).optional() },
  join: (seat) => (seat.sideId ? { sideId: seat.sideId } : {}),
  reader({
    spaces,
    things,
    record,
    text,
    told,
    whole,
    each,
    space,
    thing,
    fail,
    isRecord,
    oneOf,
    distinct,
  }) {
    // Games can overlap. A thing (including a character) or place has only one owner.
    const heldEntities = new Set<string>();
    const heldSpaces = new Set<string>();

    function readSide(value: unknown, path: string): GameSide {
      const side = record(value, path, ["id", "name", "capacity", "holds", "onAbandon"]);
      const id = text(side.id, `${path}.id`, CODE);
      const name = told(side.name, `${path}.name`);
      const capacity = whole(side.capacity, `${path}.capacity`, 1, MAX_GAME_PLAYERS);
      const holds = record(side.holds, `${path}.holds`, [], ["things", "places", "people"]);
      function holding(key: keyof GameSide["holds"]) {
        const place = key === "places";
        const held = place ? heldSpaces : heldEntities;
        return each(
          holds[key],
          `${path}.holds.${key}`,
          place ? spaces.size : things.size,
          (item, at) => {
            const ref = place ? space(item, at) : thing(item, at);
            if (held.has(ref)) fail(CODE, at, "already held by a side");
            held.add(ref);
            return ref;
          },
        );
      }
      const property = {
        ...(holds.things !== undefined && { things: holding("things") }),
        ...(holds.places !== undefined && { places: holding("places") }),
        ...(holds.people !== undefined && { people: holding("people") }),
      };
      const at = `${path}.onAbandon`;
      const rule = side.onAbandon;
      const kind = oneOf(isRecord(rule) ? rule.kind : undefined, `${at}.kind`, [
        "hold",
        "invite",
        "dissolve",
      ]);
      const input = record(rule, at, kind === "dissolve" ? ["kind", "property"] : ["kind"]);
      const onAbandon: GameSide["onAbandon"] =
        kind === "dissolve"
          ? { kind, property: oneOf(input.property, `${at}.property`, ["release"]) }
          : { kind };
      return { id, name, capacity, holds: property, onAbandon };
    }

    return ({ raw, at, players: { max } }, { start, atOnce }) => {
      const sides =
        raw.sides === undefined ? undefined : each(raw.sides, `${at}.sides`, max, readSide);
      if (sides) {
        if (start.on !== "players")
          fail(CODE, `${at}.sides`, "expected a game that players start and invite others to");
        if (atOnce !== 1) fail(CODE, `${at}.atOnce`, "only one game may hold the sides' property");
        distinct(
          sides.map(({ id }) => id),
          `${at}.sides`,
        );
        if (sides.reduce((total, side) => total + side.capacity, 0) !== max)
          fail(CODE, `${at}.sides`, "side capacities must add up to players.max");
      }

      return sides ? { sides } : {};
    };
  },
};
