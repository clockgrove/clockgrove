import {
  eventRefersToThings,
  type GameDeclaration,
  type GameReader,
  GUEST_PLAYER_ROLES,
  gameOptions,
  type HoldingDeclaration,
  MAX_GAME_PLAYERS,
  MAX_GAMES,
  type ReadingGame,
  readGameStart,
  worldEventDeclaration,
} from "@clockgrove/domain";
import { checkGroup, fail, readableEntries } from "./errors.js";
import { exact, isRecord, nonNegativeInteger, text } from "./validation/shape.js";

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

const required = [
  "id",
  "name",
  "about",
  "players",
  ...gameOptions.flatMap((option) => option.required ?? []),
];
const optional = gameOptions.flatMap((option) => option.keys);
const keys = [...required, ...optional];
if (new Set(keys).size !== keys.length) throw new Error("duplicate game declaration field");

/** Parse the optional `games` of a visitor policy against its parsed spaces and things. */
export function parseGames(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  things: ReadonlySet<string>,
  holdings: readonly HoldingDeclaration[] = [],
  sounds: ReadonlySet<string> = new Set(),
  report: NonNullable<GameReader["report"]> = fail,
  ways: ReadonlySet<string> = new Set(),
): readonly GameDeclaration[] {
  const space = (id: unknown, at: string) => {
    const known = text(id, at, CODE);
    if (!spaces.has(known)) fail(CODE, at, "expected a listed visitor space");
    return known;
  };
  const thing = (id: unknown, at: string) => {
    const known = text(id, at, CODE);
    if (!things.has(known)) report(CODE, at, "expected a listed visitor entity");
    return known;
  };

  const policy: GameReader = {
    record,
    text,
    fail,
    report,
    isRecord,
    told,
    whole,
    oneOf,
    each,
    distinct,
    space,
    thing,
    spaces,
    things,
    sounds,
    ways,
    pieces: (id) =>
      new Set(
        holdings
          .filter(({ game = id }) => game === id)
          .flatMap(({ pieces }) => pieces.map((piece) => piece.id)),
      ),
    eventRefersToThings,
    eventNames: (type, role) => !!worldEventDeclaration(type)?.[role],
    endingOptions: gameOptions.flatMap((option) => (option.ending ? [option.ending] : [])),
  };
  const readers = gameOptions.flatMap((option) => (option.reader ? [option.reader(policy)] : []));
  function readGame(item: unknown, at: string): GameDeclaration {
    const raw = record(item, at, required, optional);
    const name = told(raw.name, `${at}.name`);
    const id = text(raw.id, `${at}.id`, CODE);
    const people = record(raw.players, `${at}.players`, ["min", "max"], ["roles", "guests"]);
    const guests = people.guests;
    if (guests !== undefined && typeof guests !== "boolean")
      return fail(CODE, `${at}.players.guests`, "expected a boolean");
    const min = whole(people.min, `${at}.players.min`, 1, MAX_GAME_PLAYERS);
    const max = whole(people.max, `${at}.players.max`, min, MAX_GAME_PLAYERS);
    const roles =
      people.roles === undefined
        ? undefined
        : each(people.roles, `${at}.players.roles`, MAX_GAME_PLAYERS, (role, inner) =>
            text(role, inner, CODE),
          );
    if (roles) distinct(roles, `${at}.players.roles`);

    if (guests === false) {
      if (!roles || roles.includes("world-guest"))
        report(CODE, `${at}.players.roles`, `${id}: list signed-in roles without world-guest.`);
    } else if (roles && !roles.some((role) => GUEST_PLAYER_ROLES.includes(role))) {
      report(
        CODE,
        `${at}.players.roles`,
        `${id} (${name}) requires one of [${roles.join(", ")}]. Guests have only ${GUEST_PLAYER_ROLES.join(", ")}. Set players.guests to false for signed-in players.`,
      );
    }
    const players = {
      min,
      max,
      ...(roles && { roles }),
      ...(guests !== undefined && { guests }),
    };
    const input = { ...policy, raw, at, name, players };
    const game: ReadingGame = { name, players, ...readGameStart(input) };
    for (const read of readers) checkGroup(report, () => Object.assign(game, read(input, game)));
    const about = told(raw.about, `${at}.about`);
    for (const option of gameOptions)
      checkGroup(report, () => Object.assign(game, option.finish?.(input, game)));
    // A failed lifecycle has no endings to inspect during later role checks.
    return { id, about, endings: [], ...game } as GameDeclaration;
  }
  const games = readableEntries(
    each(value, path, MAX_GAMES, (item, at) => checkGroup(report, () => readGame(item, at))),
  );
  distinct(
    games.map(({ id }) => id),
    path,
  );
  return games;
}
