import {
  ABANDONED,
  type AccountClaim,
  AGREED,
  eventRefersToThings,
  GAVE_UP,
  type GameCondition,
  type GameDeclaration,
  type GameEnding,
  type GameOutcome,
  type GameResult,
  type GameSide,
  type GameTest,
  type HoldingDeclaration,
  MAX_ACCOUNT_CLAIMS,
  MAX_GAME_CONDITIONS,
  MAX_GAME_ENDINGS,
  MAX_GAME_PLAYERS,
  MAX_GAME_POINTS,
  MAX_GAME_TESTS,
  MAX_GAME_WORTH,
  MAX_GAMES,
  MAX_GAMES_AT_ONCE,
  type TestedAct,
  TRY_RESULTS,
  worldEventDeclaration,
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

/** What the conditions of one game are read against. */
interface Counted {
  readonly question: boolean;
  /** How many it has listed so far. */
  conditions: number;
  readonly scored: boolean;
  /** The pieces dealt to its players. */
  readonly pieces: ReadonlySet<string>;
  /** The tests of skill a condition may name here: a game's points may, and its endings never. */
  tests: ReadonlySet<string> | undefined;
  /** The most score an ending may wait for, in a game with tests of skill. */
  unclaimed?: number;
}

/** Whether a condition cannot hold, or cannot fail when `holds` is false, at `score` with nothing claimed. */
function unmet(condition: GameCondition, score: number, holds = true): boolean {
  switch (condition.is) {
    case "tried":
      return holds;
    case "score":
      return score >= condition.atLeast !== holds;
    case "not":
      return unmet(condition.of, score, !holds);
    case "all":
    case "any":
      // One part is enough to fail `all` or to hold `any`; the other way takes every part.
      return (condition.is === "all") === holds
        ? condition.of.some((part) => unmet(part, score, holds))
        : condition.of.every((part) => unmet(part, score, holds));
    default:
      return false;
  }
}

/** A score a player can reach claiming nothing: each point in turn that can be earned at the score so far. */
function unclaimedScore(points: NonNullable<GameDeclaration["score"]>["points"]): number {
  const left = new Set(points);
  let score = 0;
  for (;;) {
    const open = [...left].filter(({ when }) => !unmet(when, score));
    // One that a higher score would put out of reach is earned first.
    const next = open.find(({ when }) => unmet(when, Number.POSITIVE_INFINITY)) ?? open[0];
    if (!next) return score;
    score += next.worth;
    left.delete(next);
  }
}

/** Parse the optional `games` of a visitor policy against its parsed spaces and things. */
export function parseGames(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  things: ReadonlySet<string>,
  holdings: readonly HoldingDeclaration[] = [],
): readonly GameDeclaration[] {
  const space = (id: unknown, at: string) => {
    const known = text(id, at, CODE);
    if (!spaces.has(known)) fail(CODE, at, "expected a listed visitor space");
    return known;
  };
  function carryover(value: unknown, at: string): NonNullable<GameEnding["carryover"]> {
    const fields = record(value, at, ["kind", "space", "maxLength", "keep"]);
    // Match visitor.write's limits for reading the writings together in a perception.
    return {
      kind: oneOf(fields.kind, `${at}.kind`, ["writing"]),
      space: space(fields.space, `${at}.space`),
      maxLength: whole(fields.maxLength, `${at}.maxLength`, 1, 280),
      keep: whole(fields.keep, `${at}.keep`, 1, 5),
    };
  }

  const thing = (id: unknown, at: string) => {
    const known = text(id, at, CODE);
    if (!things.has(known)) fail(CODE, at, "expected a listed visitor entity");
    return known;
  };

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

  function testedAct(input: unknown, at: string): TestedAct {
    const kind = isRecord(input) ? input.kind : undefined;
    const fields = (...needed: string[]) => record(input, at, ["kind", ...needed]);
    switch (kind) {
      case "moved":
        return { kind, spaceId: space(fields("spaceId").spaceId, `${at}.spaceId`) };
      case "pickup":
      case "drop":
        return { kind, objectId: thing(fields("objectId").objectId, `${at}.objectId`) };
      case "put": {
        const raw = fields("objectId", "containerId");
        return {
          kind,
          objectId: thing(raw.objectId, `${at}.objectId`),
          containerId: thing(raw.containerId, `${at}.containerId`),
        };
      }
      case "use": {
        const raw = fields("use", "targetId");
        return {
          kind,
          use: oneOf(raw.use, `${at}.use`, ["strike", "open", "pry", "consume"]),
          targetId: thing(raw.targetId, `${at}.targetId`),
        };
      }
      case "sensed": {
        const senses = ["listen", "touch", "light", "extinguish"] as const;
        return { kind, sense: oneOf(fields("sense").sense, `${at}.sense`, senses) };
      }
      default:
        return fail(CODE, `${at}.kind`, "expected a visitor's own act");
    }
  }

  function test(input: unknown, at: string): GameTest {
    const raw = record(input, at, ["id", "act", "does", ...TRY_RESULTS]);
    const outcome = (result: (typeof TRY_RESULTS)[number]) => {
      const { happens, words } = record(raw[result], `${at}.${result}`, ["happens", "words"]);
      if (typeof happens !== "boolean")
        return fail(CODE, `${at}.${result}.happens`, "expected a boolean");
      return { happens, words: told(words, `${at}.${result}.words`) };
    };
    const fair = outcome("fair");
    // A player whose client runs no test sends the act plainly, which is as good as a fair try.
    if (!fair.happens) fail(CODE, `${at}.fair.happens`, "a fair try must let the act happen");
    return {
      id: text(raw.id, `${at}.id`, CODE),
      act: testedAct(raw.act, `${at}.act`),
      does: told(raw.does, `${at}.does`),
      good: outcome("good"),
      fair,
      poor: outcome("poor"),
    };
  }

  function condition(input: unknown, at: string, counted: Counted): GameCondition {
    counted.conditions += 1;
    if (counted.conditions > MAX_GAME_CONDITIONS)
      fail(CODE, at, `expected at most ${MAX_GAME_CONDITIONS} conditions in a game`);
    const is = isRecord(input) ? input.is : undefined;
    const fields = (needed: string[], optional: string[] = []) =>
      record(input, at, ["is", ...needed], optional);
    switch (is) {
      case "account-held":
        fields([]);
        if (!counted.question) fail(CODE, at, "expected a question in this game");
        return { is };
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
      case "player-holds-piece": {
        const piece = text(fields(["piece"]).piece, `${at}.piece`, CODE);
        if (!counted.pieces.has(piece))
          fail(CODE, `${at}.piece`, "expected a piece dealt to this game's players");
        return { is, piece };
      }
      case "score":
        if (!counted.scored) fail(CODE, at, "expected a game that keeps a score");
        return {
          is,
          atLeast: whole(fields(["atLeast"]).atLeast, `${at}.atLeast`, 0, counted.unclaimed),
        };
      case "elapsed":
        return { is, ms: whole(fields(["ms"]).ms, `${at}.ms`, 1) };
      case "tried": {
        const raw = fields(["test", "result"]);
        const named = text(raw.test, `${at}.test`, CODE);
        if (!counted.tests?.has(named))
          fail(CODE, `${at}.test`, "expected a point on a test of skill of this game");
        return { is, test: named, result: oneOf(raw.result, `${at}.result`, TRY_RESULTS) };
      }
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
      [
        "question",
        "atOnce",
        "space",
        "score",
        "sides",
        "abandonAfterMs",
        "tests",
        "givingUp",
        "agreeing",
      ],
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

    const sides =
      raw.sides === undefined ? undefined : each(raw.sides, `${at}.sides`, max, readSide);
    if (raw.abandonAfterMs !== undefined && !sides)
      fail(CODE, `${at}.abandonAfterMs`, "expected a game with sides");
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

    const tests =
      raw.tests === undefined ? undefined : each(raw.tests, `${at}.tests`, MAX_GAME_TESTS, test);
    if (tests) {
      // Only then did everyone in the game start it or come by a player's invitation.
      if (start.on !== "players")
        fail(CODE, `${at}.tests`, "expected a game that players start and invite others to");
      distinct(
        tests.map(({ id }) => id),
        `${at}.tests`,
      );
      distinct(
        tests.map(({ act }) => JSON.stringify(act)),
        `${at}.tests`,
      );
    }
    const id = text(raw.id, `${at}.id`, CODE);
    const question =
      raw.question === undefined
        ? undefined
        : each(raw.question, `${at}.question`, MAX_ACCOUNT_CLAIMS, (value, path): AccountClaim => {
            const claim = record(value, path, ["ask", "event", "answer"], ["role"]);
            const ask = told(claim.ask, `${path}.ask`);
            const event = text(claim.event, `${path}.event`, CODE);
            const answer = oneOf(claim.answer, `${path}.answer`, ["person", "thing", "place"]);
            if (["joined", "moved", "pickup", "drop"].includes(event)) {
              if (
                claim.role !== undefined ||
                (answer === "thing" && event !== "pickup" && event !== "drop")
              )
                fail(CODE, path, "expected a role supplied by the visitor event");
              return { ask, event, answer };
            }
            const role = oneOf(claim.role, `${path}.role`, ["actor", "target"]);
            if (answer === "place" || !worldEventDeclaration(event)?.[role])
              fail(CODE, path, "expected a person or thing in a declared world event role");
            return { ask, event, answer, role };
          });
    const counted: Counted = {
      question: !!question,
      conditions: 0,
      scored: raw.score !== undefined,
      tests: new Set(tests?.map(({ id }) => id)),
      pieces: new Set(
        holdings
          .filter(({ game = id }) => game === id)
          .flatMap(({ pieces }) => pieces.map((piece) => piece.id)),
      ),
    };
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
        // A claim is the player's own word, so it never stands in a score kept from game to game.
        if (tests) fail(CODE, `${at}.score.carry`, "a game with tests of skill carries no score");
        const to = `${at}.score.carry`;
        const until = isRecord(input.carry) && "games" in input.carry ? "games" : "points";
        const most = whole(record(input.carry, to, [until])[until], `${to}.${until}`, 1);
        carry = until === "games" ? { games: most } : { points: most };
      }
      score = { name: told(input.name, `${at}.score.name`), points, ...(carry && { carry }) };
    }

    // Nor does an ending wait on a claim: a player whose client runs no test can finish the game.
    counted.tests = undefined;
    if (tests) counted.unclaimed = unclaimedScore(score?.points ?? []);
    const endings = each(
      raw.endings,
      `${at}.endings`,
      MAX_GAME_ENDINGS,
      (one, inner): GameEnding => {
        const input = record(
          one,
          inner,
          ["id", "name", "how", "says", "when", "result"],
          ["who", "others", "points", "world", "carryover"],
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
          ...(input.carryover !== undefined && {
            carryover: carryover(input.carryover, `${inner}.carryover`),
          }),
          ...world(input.world, `${inner}.world`),
        };
      },
    );
    distinct(
      endings.map(({ id }) => id),
      `${at}.endings`,
    );
    return {
      id,
      name,
      about: told(raw.about, `${at}.about`),
      players: { min, max, ...(roles && { roles }) },
      start,
      atOnce,
      ...(raw.space !== undefined && { space: space(raw.space, `${at}.space`) }),
      ...(question && { question }),
      ...(score && { score }),
      ...(sides && { sides }),
      ...(raw.abandonAfterMs !== undefined && {
        abandonAfterMs: whole(raw.abandonAfterMs, `${at}.abandonAfterMs`, 1),
      }),
      ...(tests && { tests }),
      endings,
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
