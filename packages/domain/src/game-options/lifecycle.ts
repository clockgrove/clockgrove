// game-order: after starts
// game-order: after tests
// game-order: after activity
import {
  ABANDONED,
  AGREED,
  GAVE_UP,
  type GameInput,
  type GameOption,
  MAX_GAME_CONDITIONS,
  MAX_GAME_ENDINGS,
  MAX_GAME_POINTS,
  MAX_GAME_WORTH,
  MAX_GAMES_AT_ONCE,
} from "../game-option.js";
import type { GameDeclaration } from "../games.js";
import type { SealedRules } from "./sealed.js";
import { TRY_RESULTS, type TryResult } from "./tests.js";

/** What an ending is for one player. */
// package-export
export type GameResult = "win" | "loss" | "neither";

/** Something true or false of the world, or of the world and one player of the game. */
// package-export
export type GameCondition =
  /** The players' shared account answered the game's `question` as the record does. */
  | { readonly is: "account-held" }
  | { readonly is: "thing-in"; readonly thing: string; readonly space: string }
  | { readonly is: "thing-inside"; readonly thing: string; readonly container: string }
  | {
      readonly is: "thing-state";
      readonly thing: string;
      readonly state: "broken" | "opened" | "consumed" | "burning" | "gone";
    }
  | {
      readonly is: "amount";
      readonly thing: string;
      readonly atLeast?: number;
      readonly atMost?: number;
    }
  | { readonly is: "player-in"; readonly space: string }
  | { readonly is: "player-holds"; readonly thing: string }
  /** They hold this declared piece ([private holdings](../../docs/private-holdings.md)). */
  | { readonly is: "player-holds-piece"; readonly piece: string }
  | { readonly is: "player-laid"; readonly piece: string; readonly pile: string }
  | { readonly is: "move-is"; readonly pieces: readonly string[] }
  | { readonly is: "sensed"; readonly thing: string }
  | { readonly is: "sensed" | "sound-stopped" | "sound-returned"; readonly sound: string }
  | { readonly is: "dropped"; readonly thing: string; readonly space?: string }
  | { readonly is: "acted"; readonly act: string; readonly thing?: string }
  | { readonly is: "earned"; readonly point: string }
  | { readonly is: "score"; readonly atLeast: number }
  | { readonly is: "elapsed"; readonly ms: number }
  /** Of the act just done alone: the player's client claimed this result of the test for it. */
  | { readonly is: "tried"; readonly test: string; readonly result: TryResult }
  /**
   * What the sealed phase's latest round came to: for `option`, or a bid, when that is absent. A vote
   * holds for every player, and a pick or a winning bid for whoever made it, or for the others.
   */
  | {
      readonly is: "chosen";
      readonly phase: string;
      readonly option?: string;
      readonly who?: "another";
    }
  | { readonly is: "all" | "any"; readonly of: readonly GameCondition[] }
  | { readonly is: "not"; readonly of: GameCondition };

/** How an ending is named and told, and what it is for the players it names and for the others. */
// package-export
export interface GameOutcome {
  readonly name: string;
  readonly says: string;
  readonly result: GameResult;
  readonly others: GameResult;
  /** The world stops with the game, where a world may stop: never in a town. */
  readonly world?: "stops";
}

// package-export
export interface GameEnding extends GameOutcome {
  readonly id: string;
  /** What brings it about, in words for its players. */
  readonly how: string;
  readonly when: GameCondition;
  /** Whether one player the condition holds for is enough, or it must hold for every player. */
  readonly who: "any" | "all";
  /** Points for the players it names. */
  readonly points?: number;
}

declare module "../games.js" {
  interface GameDeclaration {
    readonly actRules?: readonly {
      readonly id: string;
      readonly act: string;
      readonly pile?: string;
      readonly when: GameCondition;
    }[];
    readonly start:
      | { readonly on: "world" }
      | { readonly on: "players" }
      | { readonly on: "event"; readonly type: string; readonly thing?: string };
    /** How many may run at once. */
    readonly atOnce: number;
    readonly score?: {
      readonly name: string;
      /** Points earned once per player unless explicitly repeated for each matching act. */
      readonly points: readonly {
        readonly id: string;
        readonly worth: number;
        readonly repeat?: true;
        readonly group?: true;
        readonly bank?: true;
        readonly says?: string;
        readonly when: GameCondition;
        /** `kept`: a player who takes back the act that brought the points still has them. */
        readonly undo?: "kept";
      }[];
      readonly maximum?: number;
      readonly shared?: boolean;
      readonly ranks?: readonly { readonly score: number; readonly title: string }[];
      /** The score carries over games between the same players until one has the points, or the games are played. */
      readonly carry?: { readonly points: number } | { readonly games: number };
    };
    readonly endings: readonly GameEnding[];
    readonly givingUp: GameOutcome;
    readonly agreeing: GameOutcome;
  }
}
const CODE = "INVALID_POLICY";
type Rec = Record<string, unknown>;
/** What the conditions of one game are read against. */
interface Counted {
  /** How many it has listed so far. */
  conditions: number;
  move?: boolean;
  readonly scored: boolean;
  /** Whether it asks its players for an account. */
  readonly question: boolean;
  /** The pieces dealt to its players. */
  readonly pieces: ReadonlySet<string>;
  /** What its phases let the players choose, by the phase's id. */
  readonly chooses: ReadonlyMap<string, SealedRules["choose"]>;
  /** The tests of skill a condition may name here: a game's points may, and its endings never. */
  tests: ReadonlySet<string> | undefined;
}

/** Only required branches can make the condition impossible at every available score. */
function unreachableScores(
  when: GameCondition,
  path: string,
  limit: number,
  holds = true,
): string[] {
  switch (when.is) {
    case "score":
      return holds && when.atLeast > limit ? [path + ".atLeast"] : [];
    case "not":
      return unreachableScores(when.of, path + ".of", limit, !holds);
    case "all":
    case "any": {
      const alternatives = (when.is === "any") === holds;
      const failures: string[] = [];
      for (const [i, part] of when.of.entries()) {
        const paths = unreachableScores(part, path + ".of[" + i + "]", limit, holds);
        if (alternatives && !paths.length) return [];
        failures.push(...paths);
      }
      return failures;
    }
    default:
      return [];
  }
}

/** Whether a condition cannot hold, or cannot fail when `holds` is false, at `score` with nothing claimed. */
function unmet(
  condition: GameCondition,
  score: number,
  earned: ReadonlySet<string>,
  holds = true,
): boolean {
  switch (condition.is) {
    case "earned":
      return holds && !earned.has(condition.point);
    case "tried":
      return holds;
    case "score":
      return score >= condition.atLeast !== holds;
    case "not":
      return unmet(condition.of, score, earned, !holds);
    case "all":
    case "any":
      // One part is enough to fail `all` or to hold `any`; the other way takes every part.
      return (condition.is === "all") === holds
        ? condition.of.some((part) => unmet(part, score, earned, holds))
        : condition.of.every((part) => unmet(part, score, earned, holds));
    default:
      return false;
  }
}

/** A score a player can reach claiming nothing: each point in turn that can be earned at the score so far. */
function unclaimedScore(
  points: NonNullable<GameDeclaration["score"]>["points"],
  earned: Set<string>,
): number {
  const left = new Set(points);
  earned.clear();
  let score = 0;
  for (;;) {
    const open = [...left].filter(({ when }) => !unmet(when, score, earned));
    // One that a higher score would put out of reach is earned first.
    const next = open.find(({ when }) => unmet(when, Number.POSITIVE_INFINITY, earned)) ?? open[0];
    if (!next) return score;
    earned.add(next.id);
    score += next.worth;
    left.delete(next);
  }
}

// package-export
export function readGameStart({
  raw,
  at,
  players: { roles },
  record,
  isRecord,
  fail,
  text,
  thing,
  eventRefersToThings,
  oneOf,
  whole,
}: GameInput) {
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

  return { start, atOnce };
}
function outcomeReaders(oneOf: GameInput["oneOf"]) {
  const result = (input: unknown, at: string, otherwise: GameResult) =>
    input === undefined ? otherwise : oneOf(input, at, ["win", "loss", "neither"]);

  const world = (input: unknown, at: string) =>
    input !== undefined && oneOf(input, at, ["goes-on", "stops"]) === "stops"
      ? { world: "stops" as const }
      : {};

  return { result, world };
}

export const option: GameOption = {
  required: ["start", "endings"],
  keys: ["actRules", "atOnce", "score", "givingUp", "agreeing"],
  reader:
    (policy) =>
    (
      { raw, at, record, fail, isRecord, text, thing, space, whole, oneOf, each, distinct, told },
      { tests, question, starts, turns },
    ) => {
      const report = policy.report ?? fail;
      const earned = new Set<string>();
      function condition(input: unknown, at: string, counted: Counted): GameCondition {
        counted.conditions += 1;
        if (counted.conditions > MAX_GAME_CONDITIONS)
          fail(CODE, at, `expected at most ${MAX_GAME_CONDITIONS} conditions in a game`);
        const is = isRecord(input) ? input.is : undefined;
        const fields = (needed: string[], optional: string[] = []) =>
          record(input, at, ["is", ...needed], optional);
        switch (is) {
          case "sensed":
          case "sound-stopped":
          case "sound-returned": {
            if (is === "sensed" && isRecord(input) && "thing" in input)
              return { is, thing: thing(fields(["thing"]).thing, `${at}.thing`) };
            const sound = text(fields(["sound"]).sound, `${at}.sound`, CODE);
            if (!policy.sounds?.has(sound)) fail(CODE, `${at}.sound`, "expected a standing sound");
            return { is, sound };
          }
          case "dropped": {
            const row = fields(["thing"], ["space"]);
            return {
              is,
              thing: thing(row.thing, `${at}.thing`),
              ...(row.space !== undefined && { space: space(row.space, `${at}.space`) }),
            };
          }
          case "acted": {
            const row = fields(["act"], ["thing"]);
            const act = text(row.act, `${at}.act`, CODE);
            if (row.thing === undefined) return { is, act };
            const subject = text(row.thing, `${at}.thing`, CODE);
            if (
              ["force", "pry", "fasten", "unfasten", "brace"].includes(act) &&
              policy.ways?.has(subject)
            )
              return { is, act, thing: subject };
            if (act === "examine" && policy.spaces.has(subject)) return { is, act, thing: subject };
            if (
              ["write", "play", "examine", "tear"].includes(act) &&
              /^brought\.[0-9a-f]{32}$/u.test(subject)
            )
              return { is, act, thing: subject };
            return { is, act, thing: thing(subject, `${at}.thing`) };
          }
          case "earned": {
            const point = text(fields(["point"]).point, `${at}.point`, CODE);
            if (!earned.has(point))
              report(CODE, `${at}.point`, "expected an earlier point independent of skill claims");
            return { is, point };
          }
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
            const states = ["broken", "opened", "consumed", "burning", "gone"] as const;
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
          case "move-is": {
            if (!counted.move) fail(CODE, at, "expected a lay rule");
            const pieces = each(
              fields(["pieces"]).pieces,
              `${at}.pieces`,
              MAX_GAME_CONDITIONS,
              (item, path) => {
                const id = text(item, path, CODE);
                if (!counted.pieces.has(id)) fail(CODE, path, "expected a declared piece");
                return id;
              },
            );
            distinct(pieces, `${at}.pieces`);
            return { is, pieces };
          }
          case "player-laid": {
            const row = fields(["piece", "pile"]);
            const piece = text(row.piece, `${at}.piece`, CODE);
            if (!counted.pieces.has(piece)) fail(CODE, at, "expected a declared piece");
            return { is, piece, pile: text(row.pile, `${at}.pile`, CODE) };
          }
          case "player-holds-piece": {
            const piece = text(fields(["piece"]).piece, `${at}.piece`, CODE);
            if (!counted.pieces.has(piece))
              fail(CODE, `${at}.piece`, "expected a piece dealt to this game's players");
            return { is, piece };
          }
          case "score": {
            const path = `${at}.atLeast`;
            if (!counted.scored) report(CODE, path, "expected a game that keeps a score");
            const atLeast = whole(fields(["atLeast"]).atLeast, path, 0);
            return { is, atLeast };
          }
          case "elapsed":
            return { is, ms: whole(fields(["ms"]).ms, `${at}.ms`, 1) };
          case "tried": {
            const raw = fields(["test", "result"]);
            const named = text(raw.test, `${at}.test`, CODE);
            if (!counted.tests?.has(named))
              fail(CODE, `${at}.test`, "expected a point on a test of skill of this game");
            return { is, test: named, result: oneOf(raw.result, `${at}.result`, TRY_RESULTS) };
          }
          case "chosen": {
            const raw = fields(["phase"], ["option", "who"]);
            const phase = text(raw.phase, `${at}.phase`, CODE);
            const choose = counted.chooses.get(phase);
            if (!choose)
              return fail(CODE, `${at}.phase`, "expected a phase that asks for a choice");
            if (raw.who !== undefined && choose.by === "vote")
              fail(CODE, `${at}.who`, "a vote is everyone's");
            return {
              is,
              phase,
              ...(raw.option !== undefined && {
                option: oneOf(
                  raw.option,
                  `${at}.option`,
                  choose.by === "bid" ? [] : choose.options.map(({ id }) => id),
                ),
              }),
              ...(raw.who !== undefined && { who: oneOf(raw.who, `${at}.who`, ["another"]) }),
            };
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

      const { result, world } = outcomeReaders(oneOf);
      const counted: Counted = {
        conditions: 0,
        scored: raw.score !== undefined,
        question: question !== undefined,
        chooses: new Map(
          turns?.phases.flatMap((phase) =>
            phase.rule === "sealed" && phase.choose ? [[phase.id, phase.choose] as const] : [],
          ),
        ),
        tests: new Set(tests?.map(({ id }) => id)),
        pieces: new Set([
          ...policy.pieces(text(raw.id, `${at}.id`, CODE)),
          ...(starts
            ? [
                ...starts.initial,
                ...("reserved" in starts.late ? starts.late.reserved : []),
              ].flatMap((row) => (row.holding ? [row.holding.id] : []))
            : []),
        ]),
      };
      let score: GameDeclaration["score"];
      if (raw.score !== undefined) {
        const input = record(
          raw.score,
          `${at}.score`,
          ["name"],
          ["points", "carry", "maximum", "shared", "ranks"],
        );
        const points =
          input.points === undefined
            ? []
            : each(input.points, `${at}.score.points`, MAX_GAME_POINTS, (point, inner) => {
                const given = record(
                  point,
                  inner,
                  ["id", "when"],
                  ["worth", "undo", "says", "repeat", "group", "bank"],
                );
                const loss = typeof given.worth === "number" && given.worth < 0;
                const worth = loss
                  ? -whole(-Number(given.worth), `${inner}.worth`, 1, MAX_GAME_WORTH)
                  : given.worth === undefined
                    ? 1
                    : whole(given.worth, `${inner}.worth`, 1, MAX_GAME_WORTH);
                const id = text(given.id, `${inner}.id`, CODE);
                if (earned.has(id)) report(CODE, inner + ".id", "duplicate point");
                const when = condition(given.when, `${inner}.when`, counted);
                if (
                  given.bank !== undefined &&
                  (given.bank !== true ||
                    when.is !== "thing-inside" ||
                    when.thing === when.container)
                )
                  report(CODE, `${inner}.bank`, "expected true on a deposit into another thing");
                if (given.group !== undefined && given.group !== true)
                  fail(CODE, `${inner}.group`, "expected true");
                const group = given.group === true || given.bank === true;
                if (group && given.repeat !== undefined)
                  report(CODE, inner + ".repeat", "a group point is earned once");
                if (group && given.undo !== undefined)
                  report(CODE, inner + ".undo", "a group point follows undo");
                earned.add(id);
                if (
                  given.repeat !== undefined &&
                  (given.repeat !== true || when.is !== "acted" || given.undo !== undefined)
                )
                  report(CODE, `${inner}.repeat`, "expected true on an undoable act point");
                return {
                  id,
                  worth,
                  ...(given.says !== undefined && { says: told(given.says, `${inner}.says`) }),
                  when,
                  ...(group && { group: true as const }),
                  ...(given.bank === true && { bank: true as const }),
                  ...(given.repeat === true && { repeat: true as const }),
                  ...(given.undo !== undefined && {
                    undo: oneOf(given.undo, `${inner}.undo`, ["kept"]),
                  }),
                };
              });
        let carry: NonNullable<GameDeclaration["score"]>["carry"];
        if (input.carry !== undefined) {
          // A claim is the player's own word, so it never stands in a score kept from game to game.
          if (tests)
            report(CODE, `${at}.score.carry`, "a game with tests of skill carries no score");
          const to = `${at}.score.carry`;
          const until = isRecord(input.carry) && "games" in input.carry ? "games" : "points";
          const most = whole(record(input.carry, to, [until])[until], `${to}.${until}`, 1);
          carry = until === "games" ? { games: most } : { points: most };
        }
        const thresholdsSeen = new Set<number>();
        const ranks =
          input.ranks === undefined
            ? undefined
            : each(input.ranks, `${at}.score.ranks`, MAX_GAME_POINTS, (rank, path) => {
                const row = record(rank, path, ["score", "title"]);
                const threshold = whole(row.score, `${path}.score`, 0);
                if (!points.length || tests || thresholdsSeen.has(threshold))
                  report(
                    CODE,
                    path + ".score",
                    "expected a distinct threshold on points without skill claims",
                  );
                thresholdsSeen.add(threshold);
                return {
                  score: threshold,
                  title: told(row.title, `${path}.title`),
                };
              });
        if (input.shared !== undefined && typeof input.shared !== "boolean")
          fail(CODE, `${at}.score.shared`, "expected a boolean");
        score = {
          name: told(input.name, `${at}.score.name`),
          points,
          ...(carry && { carry }),
          ...(ranks && { ranks }),
          ...(input.maximum !== undefined && {
            maximum: whole(input.maximum, `${at}.score.maximum`, 0),
          }),
          ...(typeof input.shared === "boolean" && { shared: input.shared }),
        };
      }

      // Nor does an ending wait on a claim: a player whose client runs no test can finish the game.
      counted.tests = undefined;
      const unclaimed = tests ? unclaimedScore(score?.points ?? [], earned) : Infinity;
      const optional = [
        "who",
        "others",
        "points",
        "world",
        ...policy.endingOptions.map((option) => option.key),
      ];
      function endingFields(input: Rec, path: string) {
        const fields: Partial<GameEnding> = {};
        for (const option of policy.endingOptions) {
          const value = input[option.key];
          if (value !== undefined)
            Object.assign(fields, option.read(value, `${path}.${option.key}`, policy));
        }
        return fields;
      }
      const endingIds = new Set<string>();
      const endings = each(
        raw.endings,
        `${at}.endings`,
        MAX_GAME_ENDINGS,
        (one, inner): GameEnding => {
          const input = record(
            one,
            inner,
            ["id", "name", "how", "says", "when", "result"],
            optional,
          );
          const id = text(input.id, `${inner}.id`, CODE);
          if (endingIds.has(id)) report(CODE, inner + ".id", "duplicate ending");
          endingIds.add(id);
          if ([GAVE_UP, AGREED, ABANDONED].includes(id))
            report(CODE, `${inner}.id`, "every game has this ending already");
          if (input.points !== undefined && !score)
            report(CODE, `${inner}.points`, "expected a game that keeps a score");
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
            ...endingFields(input, inner),
            ...world(input.world, `${inner}.world`),
          };
        },
      );
      if (score) {
        const positive = score.points.filter((point) => point.worth > 0);
        const attainable = positive.some((point) => point.repeat)
          ? Infinity
          : positive.reduce((sum, point) => sum + point.worth, 0);
        // An ending cannot use its own bonus to meet its threshold.
        const ceiling = attainable + Math.max(0, ...endings.map((ending) => ending.points ?? 0));
        const maximum = Math.min(score.maximum ?? Infinity, ceiling);
        const limit = Math.min(maximum, attainable);
        score.points.forEach(({ when }, i) => {
          for (const path of unreachableScores(when, `${at}.score.points[${i}].when`, limit))
            report(CODE, path, "expected a score reachable before ending");
        });
        endings.forEach(({ when }, i) => {
          const path = `${at}.endings[${i}].when`;
          for (const field of unreachableScores(when, path, Math.min(limit, unclaimed)))
            report(
              CODE,
              field,
              unclaimed < limit
                ? "expected a score reachable without skill claims"
                : "expected a score reachable before ending",
            );
        });
        score.ranks?.forEach((rank, i) => {
          if (rank.score > maximum)
            report(CODE, `${at}.score.ranks[${i}].score`, "rank exceeds the possible score");
        });
        score = {
          ...score,
          ...(score.maximum === undefined && Number.isFinite(ceiling) && { maximum: ceiling }),
          ...(score.ranks && { ranks: [...score.ranks].sort((a, b) => b.score - a.score) }),
        };
      }

      const actRules =
        raw.actRules === undefined
          ? undefined
          : each(raw.actRules, `${at}.actRules`, MAX_GAME_CONDITIONS, (item, path) => {
              const rule = record(item, path, ["id", "act", "when"], ["pile"]);
              const act = text(rule.act, `${path}.act`, CODE);
              counted.move = act === "lay";
              return {
                id: told(rule.id, `${path}.id`),
                act,
                ...(rule.pile !== undefined && { pile: text(rule.pile, `${path}.pile`, CODE) }),
                when: condition(rule.when, `${path}.when`, counted),
              };
            });
      if (actRules)
        distinct(
          actRules.map((rule) => rule.id),
          `${at}.actRules`,
        );
      return { ...(actRules && { actRules }), ...(score && { score }), endings };
    },
  finish({ raw, at, name, record, oneOf, told }) {
    const { result, world } = outcomeReaders(oneOf);
    /** Giving up and agreeing are open to every game's players; a pack may name and tell them. */
    function outcome(raw: Rec, key: string, at: string, otherwise: GameOutcome): GameOutcome {
      if (!Object.hasOwn(raw, key)) return otherwise;
      const input = record(
        raw[key],
        `${at}.${key}`,
        ["name", "says"],
        ["result", "others", "world"],
      );
      return {
        name: told(input.name, `${at}.${key}.name`),
        says: told(input.says, `${at}.${key}.says`),
        result: result(input.result, `${at}.${key}.result`, otherwise.result),
        others: result(input.others, `${at}.${key}.others`, otherwise.others),
        ...world(input.world, `${at}.${key}.world`),
      };
    }

    return {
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
  },
};
