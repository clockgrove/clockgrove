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
  | { readonly is: "setting"; readonly settingId: string; readonly optionId: string }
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
type Known = Pick<ReadonlySet<string>, "has">;
const ANY: Known = { has: () => true };
/** Stands in for a condition with a reported fault. It hides no other fault and causes none. */
const UNREAD: GameCondition = { is: "elapsed", ms: 1 };

/** The ids a list declares, faults and all, so that naming one is no further fault. */
function declaredIds(value: unknown, isRecord: GameInput["isRecord"]): Known {
  if (value === undefined) return new Set();
  if (!Array.isArray(value)) return ANY;
  return new Set(
    value.flatMap((one: unknown) => (isRecord(one) && typeof one.id === "string" ? [one.id] : [])),
  );
}

/** What the conditions of one game are read against. */
interface Counted {
  /** How many it has listed so far. */
  conditions: number;
  move?: boolean;
  readonly scored: boolean;
  /** Whether it asks its players for an account. */
  readonly question: boolean;
  /** The pieces dealt to its players. */
  readonly pieces: Known;
  /** What its phases let the players choose, by the phase's id. */
  readonly chooses: ReadonlyMap<string, SealedRules["choose"]>;
  /** The phases of turns that could not be read. */
  readonly unreadPhases: Known;
  /** The tests of skill a condition may name here: a game's points may, and its endings never. */
  tests: Known | undefined;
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
  report = fail,
  attempt,
  text,
  thing,
  eventRefersToThings,
  oneOf,
  whole,
}: GameInput) {
  const start = attempt((): GameDeclaration["start"] => {
    const on = isRecord(raw.start) ? raw.start.on : undefined;
    if (on === "event") {
      const input = record(raw.start, `${at}.start`, ["on", "type"], ["thing"]);
      if (roles) report(CODE, `${at}.players.roles`, "an event takes in whoever is there");
      const type = text(input.type, `${at}.start.type`, CODE);
      if (input.thing === undefined) return { on, type };
      if (!eventRefersToThings(type))
        report(CODE, `${at}.start.thing`, `a "${type}" event refers to no thing`);
      return { on, type, thing: thing(input.thing, `${at}.start.thing`) };
    }
    record(raw.start, `${at}.start`, ["on"]);
    return { on: oneOf(on, `${at}.start.on`, ["world", "players"]) };
  });
  const atOnce =
    raw.atOnce === undefined
      ? 1
      : (attempt(() => whole(raw.atOnce, `${at}.atOnce`, 1, MAX_GAMES_AT_ONCE)) ?? 1);
  if (start?.on === "world" && atOnce !== 1)
    report(CODE, `${at}.atOnce`, "a game that starts with the world runs once");

  // Players may start a game with any other rule, so an unread start faults none of them.
  return { start: start ?? { on: "players" as const }, atOnce };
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
      const { attempt } = policy;
      const or = <T>(read: () => T, otherwise: T): T => attempt(read) ?? otherwise;
      const earned = new Set<string>();
      let pointsRead = true;
      function condition(input: unknown, at: string, counted: Counted): GameCondition {
        counted.conditions += 1;
        if (counted.conditions <= MAX_GAME_CONDITIONS)
          return or(() => readCondition(input, at, counted), UNREAD);
        if (counted.conditions === MAX_GAME_CONDITIONS + 1)
          report(CODE, at, `expected at most ${MAX_GAME_CONDITIONS} conditions in a game`);
        return UNREAD;
      }
      function readCondition(input: unknown, at: string, counted: Counted): GameCondition {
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
            if (!policy.sounds?.has(sound))
              report(CODE, `${at}.sound`, "expected a standing sound");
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
            if (policy.uses?.get(act)?.spaceId === subject) return { is, act, thing: subject };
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
            if (pointsRead && !earned.has(point))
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
            const bound = (key: "atLeast" | "atMost") =>
              raw[key] === undefined
                ? undefined
                : attempt(() => whole(raw[key], `${at}.${key}`, 0));
            const atLeast = bound("atLeast");
            const atMost = bound("atMost");
            if (atLeast !== undefined && atMost !== undefined && atLeast > atMost)
              report(CODE, `${at}.atMost`, `expected at least atLeast (${atLeast})`);
            return {
              is,
              thing: thing(raw.thing, `${at}.thing`),
              ...(atLeast !== undefined && { atLeast }),
              ...(atMost !== undefined && { atMost }),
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
              report(CODE, `${at}.test`, "expected a point on a test of skill of this game");
            return { is, test: named, result: oneOf(raw.result, `${at}.result`, TRY_RESULTS) };
          }
          case "setting": {
            const raw = fields(["settingId", "optionId"]);
            const settingId = text(raw.settingId, `${at}.settingId`, CODE);
            const optionId = text(raw.optionId, `${at}.optionId`, CODE);
            const options = policy.settings?.get(settingId);
            if (!options) report(CODE, `${at}.settingId`, "expected a declared commons setting");
            else if (!options.has(optionId))
              report(CODE, `${at}.optionId`, "expected an option of this setting");
            return { is, settingId, optionId };
          }
          case "chosen": {
            const raw = fields(["phase"], ["option", "who"]);
            const phase = text(raw.phase, `${at}.phase`, CODE);
            const choose = counted.chooses.get(phase);
            if (!choose && counted.unreadPhases.has(phase)) return UNREAD;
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
        question: question !== undefined || raw.question !== undefined,
        chooses: new Map(
          turns?.phases.flatMap((phase) =>
            phase.rule === "sealed" && phase.choose ? [[phase.id, phase.choose] as const] : [],
          ),
        ),
        unreadPhases:
          raw.turns === undefined || turns
            ? new Set()
            : declaredIds(isRecord(raw.turns) ? raw.turns.phases : null, isRecord),
        tests: tests ? new Set(tests.map(({ id }) => id)) : declaredIds(raw.tests, isRecord),
        pieces:
          typeof raw.id !== "string" || (raw.starts !== undefined && !starts)
            ? ANY
            : new Set([
                ...policy.pieces(raw.id),
                ...(starts
                  ? [
                      ...starts.initial,
                      ...("reserved" in starts.late ? starts.late.reserved : []),
                    ].flatMap((row) => (row.holding ? [row.holding.id] : []))
                  : []),
              ]),
      };
      // The checks on the score need every point's worth and every ending's bonus.
      let worthsRead = true;
      let bonusesRead = true;
      let score: GameDeclaration["score"];
      if (raw.score !== undefined) {
        const input = attempt(() =>
          record(
            raw.score,
            `${at}.score`,
            ["name"],
            ["points", "carry", "maximum", "shared", "ranks"],
          ),
        );
        type Point = NonNullable<GameDeclaration["score"]>["points"][number];
        const readPoints = (): Point[] =>
          input?.points === undefined
            ? []
            : each(input.points, `${at}.score.points`, MAX_GAME_POINTS, (point, inner): Point => {
                const given = attempt(() =>
                  record(
                    point,
                    inner,
                    ["id", "when"],
                    ["worth", "undo", "says", "repeat", "group", "bank"],
                  ),
                );
                if (!given) {
                  worthsRead = false;
                  return { id: "", worth: 1, when: UNREAD };
                }
                const loss = typeof given.worth === "number" && given.worth < 0;
                const worth = attempt(() =>
                  loss
                    ? -whole(-Number(given.worth), `${inner}.worth`, 1, MAX_GAME_WORTH)
                    : given.worth === undefined
                      ? 1
                      : whole(given.worth, `${inner}.worth`, 1, MAX_GAME_WORTH),
                );
                if (worth === undefined) worthsRead = false;
                const id = or(() => text(given.id, `${inner}.id`, CODE), "");
                if (earned.has(id)) report(CODE, inner + ".id", "duplicate point");
                const when = condition(given.when, `${inner}.when`, counted);
                if (
                  given.bank !== undefined &&
                  (given.bank !== true ||
                    (when !== UNREAD &&
                      (when.is !== "thing-inside" || when.thing === when.container)))
                )
                  report(CODE, `${inner}.bank`, "expected true on a deposit into another thing");
                if (given.group !== undefined && given.group !== true)
                  report(CODE, `${inner}.group`, "expected true");
                const group = given.group === true || given.bank === true;
                if (group && given.repeat !== undefined)
                  report(CODE, inner + ".repeat", "a group point is earned once");
                if (group && given.undo !== undefined)
                  report(CODE, inner + ".undo", "a group point follows undo");
                if (id) earned.add(id);
                if (
                  given.repeat !== undefined &&
                  (given.repeat !== true ||
                    (when !== UNREAD && when.is !== "acted") ||
                    given.undo !== undefined)
                )
                  report(CODE, `${inner}.repeat`, "expected true on an undoable act point");
                const says =
                  given.says === undefined
                    ? undefined
                    : attempt(() => told(given.says, `${inner}.says`));
                const undo =
                  given.undo === undefined
                    ? undefined
                    : attempt(() => oneOf(given.undo, `${inner}.undo`, ["kept"]));
                return {
                  id,
                  worth: worth ?? 1,
                  ...(says !== undefined && { says }),
                  when,
                  ...(group && { group: true as const }),
                  ...(given.bank === true && { bank: true as const }),
                  ...(given.repeat === true && { repeat: true as const }),
                  ...(undo && { undo }),
                };
              });
        let points = input && attempt(readPoints);
        if (!points) {
          pointsRead = worthsRead = false;
          // With no points to read, what a hint names is taken as one of them.
          const hints: unknown[] = Array.isArray(raw.hints) ? raw.hints : [];
          points = hints.flatMap((hint) =>
            isRecord(hint) && typeof hint.point === "string"
              ? [{ id: hint.point, worth: 1, when: UNREAD }]
              : [],
          );
        }
        const readCarry = (value: unknown) => {
          // A claim is the player's own word, so it never stands in a score kept from game to game.
          if (tests)
            report(CODE, `${at}.score.carry`, "a game with tests of skill carries no score");
          const to = `${at}.score.carry`;
          const until = isRecord(value) && "games" in value ? "games" : "points";
          const most = whole(record(value, to, [until])[until], `${to}.${until}`, 1);
          return until === "games" ? { games: most } : { points: most };
        };
        const carry =
          input?.carry === undefined ? undefined : attempt(() => readCarry(input.carry));
        const thresholdsSeen = new Set<number>();
        const ranks =
          input?.ranks === undefined
            ? undefined
            : attempt(() =>
                each(input.ranks, `${at}.score.ranks`, MAX_GAME_POINTS, (rank, path) => {
                  const row = record(rank, path, ["score", "title"]);
                  const threshold = attempt(() => whole(row.score, `${path}.score`, 0));
                  if (threshold !== undefined) {
                    if ((pointsRead && !points.length) || tests || thresholdsSeen.has(threshold))
                      report(
                        CODE,
                        path + ".score",
                        "expected a distinct threshold on points without skill claims",
                      );
                    thresholdsSeen.add(threshold);
                  }
                  return {
                    score: threshold ?? 0,
                    title: or(() => told(row.title, `${path}.title`), ""),
                  };
                }),
              );
        if (input?.shared !== undefined && typeof input.shared !== "boolean")
          report(CODE, `${at}.score.shared`, "expected a boolean");
        const maximum =
          input?.maximum === undefined
            ? undefined
            : attempt(() => whole(input.maximum, `${at}.score.maximum`, 0));
        score = {
          name: input ? or(() => told(input.name, `${at}.score.name`), "") : "",
          points,
          ...(carry && { carry }),
          ...(ranks && { ranks }),
          ...(maximum !== undefined && { maximum }),
          ...(typeof input?.shared === "boolean" && { shared: input.shared }),
        };
      }

      // Nor does an ending wait on a claim: a player whose client runs no test can finish the game.
      counted.tests = undefined;
      const unclaimed =
        tests && worthsRead ? unclaimedScore(score?.points ?? [], earned) : Infinity;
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
            attempt(() =>
              Object.assign(fields, option.read(value, `${path}.${option.key}`, policy)),
            );
        }
        return fields;
      }
      const endingIds = new Set<string>();
      const readEndings = () =>
        each(raw.endings, `${at}.endings`, MAX_GAME_ENDINGS, (one, inner): GameEnding => {
          const input = attempt(() =>
            record(one, inner, ["id", "name", "how", "says", "when", "result"], optional),
          );
          if (!input) {
            bonusesRead = false;
            const unread = { id: "", name: "", how: "", says: "", when: UNREAD } as const;
            return { ...unread, who: "any", result: "neither", others: "neither" };
          }
          const id = or(() => text(input.id, `${inner}.id`, CODE), "");
          if (endingIds.has(id)) report(CODE, inner + ".id", "duplicate ending");
          if (id) endingIds.add(id);
          if ([GAVE_UP, AGREED, ABANDONED].includes(id))
            report(CODE, `${inner}.id`, "every game has this ending already");
          if (input.points !== undefined && !score)
            report(CODE, `${inner}.points`, "expected a game that keeps a score");
          const line = (key: "name" | "how" | "says") =>
            or(() => told(input[key], `${inner}.${key}`), "");
          const outcome = (key: "result" | "others") =>
            or(() => result(input[key], `${inner}.${key}`, "neither"), "neither");
          const named = { id, name: line("name"), how: line("how"), says: line("says") };
          const when = condition(input.when, `${inner}.when`, counted);
          const who =
            input.who === undefined
              ? "any"
              : or(() => oneOf(input.who, `${inner}.who`, ["any", "all"]), "any");
          const outcomes = { result: outcome("result"), others: outcome("others") };
          const points =
            input.points === undefined
              ? undefined
              : attempt(() => whole(input.points, `${inner}.points`, 1, MAX_GAME_WORTH));
          if (input.points !== undefined && points === undefined) bonusesRead = false;
          return {
            ...named,
            when,
            who,
            ...outcomes,
            ...(points !== undefined && { points }),
            ...endingFields(input, inner),
            ...attempt(() => world(input.world, `${inner}.world`)),
          };
        });
      const allEndings = attempt(readEndings);
      if (!allEndings) bonusesRead = false;
      const endings = allEndings ?? [];
      if (score) {
        const positive = score.points.filter((point) => point.worth > 0);
        const attainable =
          !worthsRead || positive.some((point) => point.repeat)
            ? Infinity
            : positive.reduce((sum, point) => sum + point.worth, 0);
        // An ending cannot use its own bonus to meet its threshold.
        const bonus = Math.max(0, ...endings.map((ending) => ending.points ?? 0));
        const ceiling = bonusesRead ? attainable + bonus : Infinity;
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
          : attempt(() =>
              each(raw.actRules, `${at}.actRules`, MAX_GAME_CONDITIONS, (item, path) => {
                const rule = record(item, path, ["id", "act", "when"], ["pile"]);
                const act = or(() => text(rule.act, `${path}.act`, CODE), "");
                counted.move = !act || act === "lay";
                const pile =
                  rule.pile === undefined
                    ? undefined
                    : attempt(() => text(rule.pile, `${path}.pile`, CODE));
                return {
                  id: or(() => told(rule.id, `${path}.id`), ""),
                  act,
                  ...(pile !== undefined && { pile }),
                  when: condition(rule.when, `${path}.when`, counted),
                };
              }),
            );
      if (actRules)
        distinct(
          actRules.flatMap((rule) => (rule.id ? [rule.id] : [])),
          `${at}.actRules`,
        );
      return { ...(actRules && { actRules }), ...(score && { score }), endings };
    },
  finish({ raw, at, name, record, attempt, oneOf, told }) {
    const { result, world } = outcomeReaders(oneOf);
    /** Giving up and agreeing are open to every game's players; a pack may name and tell them. */
    const outcome = (raw: Rec, key: string, at: string, otherwise: GameOutcome) =>
      attempt(() => readOutcome(raw, key, at, otherwise)) ?? otherwise;
    function readOutcome(raw: Rec, key: string, at: string, otherwise: GameOutcome): GameOutcome {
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
