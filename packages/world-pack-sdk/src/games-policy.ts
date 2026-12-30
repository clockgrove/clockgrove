import {
  eventRefersToThings,
  type GameDeclaration,
  type GameReader,
  GUEST_PLAYER_ROLES,
  gameOptions,
  type HoldingDeclaration,
  MAX_GAME_PLAYERS,
  MAX_GAMES,
  type NamedUse,
  type ReadingGame,
  readGameStart,
  worldEventDeclaration,
} from "@clockgrove/domain";
import {
  checkGroup,
  fail,
  type KnownIds,
  type Report,
  readAll,
  readEntries,
  unreadIn,
} from "./errors.js";
import { exact, isRecord, nonNegativeInteger, text } from "./validation/shape.js";

export type { GameDeclaration } from "@clockgrove/domain";

const CODE = "INVALID_POLICY";
/** The scene protocol's cap on spoken text: an ending is told aloud. */
const MAX_TOLD = 512;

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

function entries(value: unknown, path: string, most: number): readonly unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > most)
    return fail(CODE, path, `expected 1 to ${most} entries`);
  return value;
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
  sounds: KnownIds = new Set(),
  tell: Report = fail,
  ways: ReadonlySet<string> = new Set(),
  uses: readonly NamedUse[] = [],
  settings: NonNullable<GameReader["settings"]> = new Map(),
): readonly GameDeclaration[] {
  // Each game's faults are told through its own report, which marks that game.
  let report = tell;
  const record: GameReader["record"] = (value, path, needed, optional = []) =>
    exact(value, needed, optional, path, CODE, report);
  const each: GameReader["each"] = (value, path, most, parse) =>
    readAll(report, entries(value, path, most), (item, i) => parse(item, `${path}[${i}]`));
  const distinct = (values: readonly string[], path: string) => {
    if (new Set(values).size !== values.length) report(CODE, path, "expected distinct entries");
  };
  const attempt = <T>(read: () => T) => checkGroup(report, read);
  const space = (id: unknown, at: string) => {
    const known = text(id, at, CODE);
    if (!spaces.has(known)) report(CODE, at, "expected a listed visitor space");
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
    report: (...issue) => report(...issue),
    attempt,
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
    settings,
    ways,
    uses: new Map(uses.map((use) => [use.name, use])),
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
    const name = attempt(() => told(raw.name, `${at}.name`)) ?? "";
    const id = attempt(() => text(raw.id, `${at}.id`, CODE)) ?? "";
    const people = attempt(() =>
      record(raw.players, `${at}.players`, ["min", "max"], ["roles", "guests"]),
    );
    const guests = typeof people?.guests === "boolean" ? people.guests : undefined;
    const guestsRead = people?.guests === guests;
    if (!guestsRead) report(CODE, `${at}.players.guests`, "expected a boolean");
    // A bound that could not be read allows every other rule its widest range.
    const min =
      (people && attempt(() => whole(people.min, `${at}.players.min`, 1, MAX_GAME_PLAYERS))) ?? 1;
    const max =
      (people && attempt(() => whole(people.max, `${at}.players.max`, min, MAX_GAME_PLAYERS))) ??
      MAX_GAME_PLAYERS;
    const roles =
      people?.roles === undefined
        ? undefined
        : attempt(() =>
            each(people.roles, `${at}.players.roles`, MAX_GAME_PLAYERS, (role, inner) =>
              text(role, inner, CODE),
            ),
          );
    if (roles) distinct(roles, `${at}.players.roles`);

    if (!guestsRead || (people?.roles !== undefined && !roles)) {
      // Nothing to hold the roles to.
    } else if (guests === false) {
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
    for (const read of readers) attempt(() => Object.assign(game, read(input, game)));
    const about = attempt(() => told(raw.about, `${at}.about`)) ?? "";
    for (const option of gameOptions)
      attempt(() => Object.assign(game, option.finish?.(input, game)));
    // A failed lifecycle has no endings to inspect during later role checks.
    const declared = { id, about, endings: [], ...game } as GameDeclaration;
    for (const key of optional)
      if (raw[key] !== undefined && declared[key] === undefined)
        unreadIn(declared).set(key, raw[key]);
    return declared;
  }
  const games = readEntries(tell, entries(value, path, MAX_GAMES), (item, i, note) => {
    report = note;
    return readGame(item, `${path}[${i}]`);
  });
  report = tell;
  distinct(
    games.flatMap(({ id }) => (id ? [id] : [])),
    path,
  );
  return games;
}
