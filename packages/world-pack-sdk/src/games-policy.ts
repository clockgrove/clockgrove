import {
  ABANDONED,
  AGREED,
  eventRefersToThings,
  GAME_HINT_LEVELS,
  GAVE_UP,
  type GameCondition,
  type GameDeclaration,
  type GameEnding,
  type GameHint,
  type GameOutcome,
  type GameResult,
  MAX_GAME_CONDITIONS,
  MAX_GAME_ENDINGS,
  MAX_GAME_PLAYERS,
  MAX_GAME_POINTS,
  MAX_GAME_WORTH,
  MAX_GAMES,
  MAX_GAMES_AT_ONCE,
} from "@clockgrove/domain";
import { fail } from "./errors.js";
import { exact, isRecord, nonNegativeInteger, type Rec, text } from "./validation/shape.js";

export type { GameDeclaration } from "@clockgrove/domain";

const CODE = "INVALID_POLICY";
/** The scene protocol's cap on spoken text: an ending is told aloud. */
const MAX_TOLD = 512;

const record = (value: unknown, path: string, needed: string[], optional: string[] = []) =>
  exact(value, needed, optional, path, CODE);

function told(value: unknown, path: string): string {
  const words = text(value, path, CODE);
  if (words.length > MAX_TOLD) fail(CODE, path, `expected at most ${MAX_TOLD} characters`);
  return words;
}

function whole(value: unknown, path: string, least: number, most = Number.MAX_SAFE_INTEGER) {
  const number = nonNegativeInteger(value, path, CODE);
  if (number < least || number > most) fail(CODE, path, `expected ${least} to ${most}`);
  return number;
}

function oneOf<const T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  const found = allowed.find((one) => one === value);
  return found ?? fail(CODE, path, `expected ${allowed.join(", ")}`);
}

function each<T>(
  value: unknown,
  path: string,
  most: number,
  parse: (item: unknown, path: string) => T,
): T[] {
  if (!Array.isArray(value) || !value.length || value.length > most)
    return fail(CODE, path, `expected 1 to ${most} entries`);
  return value.map((item, i) => parse(item, `${path}[${i}]`));
}

function distinct(values: readonly string[], path: string) {
  if (new Set(values).size !== values.length) fail(CODE, path, "expected distinct entries");
}

/** Parse the optional `games` of a visitor policy against its parsed spaces and things. */
export function parseGames(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  things: ReadonlySet<string>,
): readonly GameDeclaration[] {
  const space = (id: unknown, at: string) => {
    const known = text(id, at, CODE);
    if (!spaces.has(known)) fail(CODE, at, "expected a listed visitor space");
    return known;
  };
  const thing = (id: unknown, at: string) => {
    const known = text(id, at, CODE);
    if (!things.has(known)) fail(CODE, at, "expected a listed visitor entity");
    return known;
  };

  /** `counted` holds how many conditions its game has listed so far, and whether it keeps a score. */
  function condition(
    input: unknown,
    at: string,
    counted: { conditions: number; readonly scored: boolean },
  ): GameCondition {
    counted.conditions += 1;
    if (counted.conditions > MAX_GAME_CONDITIONS)
      fail(CODE, at, `expected at most ${MAX_GAME_CONDITIONS} conditions in a game`);
    const is = isRecord(input) ? input.is : undefined;
    const fields = (needed: string[], optional: string[] = []) =>
      record(input, at, ["is", ...needed], optional);
    switch (is) {
      case "thing-in": {
        const raw = fields(["thing", "space"]);
        return {
          is,
          thing: thing(raw.thing, `${at}.thing`),
          space: space(raw.space, `${at}.space`),
        };
      }
      case "thing-inside": {
        const raw = fields(["thing", "container"]);
        return {
          is,
          thing: thing(raw.thing, `${at}.thing`),
          container: thing(raw.container, `${at}.container`),
        };
      }
      case "thing-state": {
        const raw = fields(["thing", "state"]);
        const states = ["broken", "opened", "consumed", "gone"] as const;
        return {
          is,
          thing: thing(raw.thing, `${at}.thing`),
          state: oneOf(raw.state, `${at}.state`, states),
        };
      }
      case "amount": {
        const raw = fields(["thing"], ["atLeast", "atMost"]);
        if (raw.atLeast === undefined && raw.atMost === undefined)
          fail(CODE, at, "expected atLeast or atMost");
        return {
          is,
          thing: thing(raw.thing, `${at}.thing`),
          ...(raw.atLeast !== undefined && { atLeast: whole(raw.atLeast, `${at}.atLeast`, 0) }),
          ...(raw.atMost !== undefined && { atMost: whole(raw.atMost, `${at}.atMost`, 0) }),
        };
      }
      case "player-in":
        return { is, space: space(fields(["space"]).space, `${at}.space`) };
      case "player-holds":
        return { is, thing: thing(fields(["thing"]).thing, `${at}.thing`) };
      case "score":
        if (!counted.scored) fail(CODE, at, "expected a game that keeps a score");
        return { is, atLeast: whole(fields(["atLeast"]).atLeast, `${at}.atLeast`, 0) };
      case "elapsed":
        return { is, ms: whole(fields(["ms"]).ms, `${at}.ms`, 1) };
      case "all":
      case "any":
        return {
          is,
          of: each(fields(["of"]).of, `${at}.of`, MAX_GAME_CONDITIONS, (item, inner) =>
            condition(item, inner, counted),
          ),
        };
      case "not":
        return { is, of: condition(fields(["of"]).of, `${at}.of`, counted) };
      default:
        return fail(CODE, `${at}.is`, "expected a condition on the world or a player");
    }
  }

  const result = (input: unknown, at: string, otherwise: GameResult) =>
    input === undefined ? otherwise : oneOf(input, at, ["win", "loss", "neither"]);

  const world = (input: unknown, at: string) =>
    input !== undefined && oneOf(input, at, ["goes-on", "stops"]) === "stops"
      ? { world: "stops" as const }
      : {};

  /** Giving up and agreeing are open to every game's players; a pack may name and tell them. */
  function outcome(raw: Rec, key: string, at: string, otherwise: GameOutcome): GameOutcome {
    if (!Object.hasOwn(raw, key)) return otherwise;
    const input = record(raw[key], `${at}.${key}`, ["name", "says"], ["result", "others", "world"]);
    return {
      name: told(input.name, `${at}.${key}.name`),
      says: told(input.says, `${at}.${key}.says`),
      result: result(input.result, `${at}.${key}.result`, otherwise.result),
      others: result(input.others, `${at}.${key}.others`, otherwise.others),
      ...world(input.world, `${at}.${key}.world`),
    };
  }

  const games = each(value, path, MAX_GAMES, (item, at): GameDeclaration => {
    const raw = record(
      item,
      at,
      ["id", "name", "about", "players", "start", "endings"],
      ["atOnce", "space", "score", "hints", "givingUp", "agreeing"],
    );
    const name = told(raw.name, `${at}.name`);
    const people = record(raw.players, `${at}.players`, ["min", "max"], ["roles"]);
    const min = whole(people.min, `${at}.players.min`, 1, MAX_GAME_PLAYERS);
    const max = whole(people.max, `${at}.players.max`, min, MAX_GAME_PLAYERS);
    const roles =
      people.roles === undefined
        ? undefined
        : each(people.roles, `${at}.players.roles`, MAX_GAME_PLAYERS, (role, inner) =>
            text(role, inner, CODE),
          );
    if (roles) distinct(roles, `${at}.players.roles`);

    const on = isRecord(raw.start) ? raw.start.on : undefined;
    let start: GameDeclaration["start"];
    if (on === "event") {
      const input = record(raw.start, `${at}.start`, ["on", "type"], ["thing"]);
      if (roles) fail(CODE, `${at}.players.roles`, "an event takes in whoever is there");
      const type = text(input.type, `${at}.start.type`, CODE);
      if (input.thing !== undefined && !eventRefersToThings(type))
        fail(CODE, `${at}.start.thing`, `a "${type}" event refers to no thing`);
      start = {
        on,
        type,
        ...(input.thing !== undefined && { thing: thing(input.thing, `${at}.start.thing`) }),
      };
    } else {
      record(raw.start, `${at}.start`, ["on"]);
      start = { on: oneOf(on, `${at}.start.on`, ["world", "players"]) };
    }
    const atOnce =
      raw.atOnce === undefined ? 1 : whole(raw.atOnce, `${at}.atOnce`, 1, MAX_GAMES_AT_ONCE);
    if (start.on === "world" && atOnce !== 1)
      fail(CODE, `${at}.atOnce`, "a game that starts with the world runs once");

    const counted = { conditions: 0, scored: raw.score !== undefined };
    let score: GameDeclaration["score"];
    if (raw.score !== undefined) {
      const input = record(raw.score, `${at}.score`, ["name"], ["points", "carry"]);
      const points =
        input.points === undefined
          ? []
          : each(input.points, `${at}.score.points`, MAX_GAME_POINTS, (point, inner) => {
              const given = record(point, inner, ["id", "worth", "when"]);
              return {
                id: text(given.id, `${inner}.id`, CODE),
                worth: whole(given.worth, `${inner}.worth`, 1, MAX_GAME_WORTH),
                when: condition(given.when, `${inner}.when`, counted),
              };
            });
      distinct(
        points.map(({ id }) => id),
        `${at}.score.points`,
      );
      let carry: NonNullable<GameDeclaration["score"]>["carry"];
      if (input.carry !== undefined) {
        const to = `${at}.score.carry`;
        const until = isRecord(input.carry) && "games" in input.carry ? "games" : "points";
        const most = whole(record(input.carry, to, [until])[until], `${to}.${until}`, 1);
        carry = until === "games" ? { games: most } : { points: most };
      }
      score = { name: told(input.name, `${at}.score.name`), points, ...(carry && { carry }) };
    }

    const endings = each(
      raw.endings,
      `${at}.endings`,
      MAX_GAME_ENDINGS,
      (one, inner): GameEnding => {
        const input = record(
          one,
          inner,
          ["id", "name", "how", "says", "when", "result"],
          ["who", "others", "points", "world"],
        );
        const id = text(input.id, `${inner}.id`, CODE);
        if ([GAVE_UP, AGREED, ABANDONED].includes(id))
          fail(CODE, `${inner}.id`, "every game has this ending already");
        if (input.points !== undefined && !score)
          fail(CODE, `${inner}.points`, "expected a game that keeps a score");
        return {
          id,
          name: told(input.name, `${inner}.name`),
          how: told(input.how, `${inner}.how`),
          says: told(input.says, `${inner}.says`),
          when: condition(input.when, `${inner}.when`, counted),
          who: input.who === undefined ? "any" : oneOf(input.who, `${inner}.who`, ["any", "all"]),
          result: result(input.result, `${inner}.result`, "neither"),
          others: result(input.others, `${inner}.others`, "neither"),
          ...(input.points !== undefined && {
            points: whole(input.points, `${inner}.points`, 1, MAX_GAME_WORTH),
          }),
          ...world(input.world, `${inner}.world`),
        };
      },
    );
    distinct(
      endings.map(({ id }) => id),
      `${at}.endings`,
    );
    const hints =
      raw.hints === undefined
        ? undefined
        : each(raw.hints, `${at}.hints`, MAX_GAME_POINTS, (one, inner): GameHint => {
            const input = record(one, inner, [...GAME_HINT_LEVELS], ["point"]);
            const point = input.point;
            if (point !== undefined && !score?.points.some(({ id }) => id === point))
              fail(CODE, `${inner}.point`, "expected one of the score's points");
            return {
              ...(point !== undefined && { point: point as string }),
              nudge: told(input.nudge, `${inner}.nudge`),
              pointer: told(input.pointer, `${inner}.pointer`),
              answer: told(input.answer, `${inner}.answer`),
            };
          });
    return {
      id: text(raw.id, `${at}.id`, CODE),
      name,
      about: told(raw.about, `${at}.about`),
      players: { min, max, ...(roles && { roles }) },
      start,
      atOnce,
      ...(raw.space !== undefined && { space: space(raw.space, `${at}.space`) }),
      ...(score && { score }),
      endings,
      ...(hints && { hints }),
      givingUp: outcome(raw, "givingUp", at, {
        name: "Given up",
        says: `${name} was given up.`,
        result: "loss",
        others: "neither",
      }),
      agreeing: outcome(raw, "agreeing", at, {
        name: "Agreed",
        says: `The players of ${name} agreed to stop.`,
        result: "neither",
        others: "neither",
      }),
    };
  });
  distinct(
    games.map(({ id }) => id),
    path,
  );
  return games;
}
