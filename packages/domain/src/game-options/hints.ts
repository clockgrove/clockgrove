// game-order: after lifecycle
import { type GameOption, MAX_GAME_POINTS, MAX_GAME_WORTH, personOf } from "../game-option.js";
import type { GameDeclaration, GamePlayer } from "../games.js";

/** Help a player may ask for, from least to most told. */
// package-export
export const GAME_HINT_LEVELS = ["nudge", "pointer", "answer"] as const;
// package-export
export type GameHintLevel = (typeof GAME_HINT_LEVELS)[number];

/** Help toward one of the score's points, given until the player has earned it; with none, always. */
// package-export
export interface GameHint extends Readonly<Record<GameHintLevel, string>> {
  readonly point?: string;
}

declare module "../games.js" {
  interface GameDeclaration {
    readonly hintCostSays?: Partial<Readonly<Record<GameHintLevel, string>>>;
    readonly hintCosts?: Partial<Readonly<Record<GameHintLevel, number>>>;
    readonly allowNegativeHintScore?: boolean;
    /** In the order they help. */
    readonly hints?: readonly GameHint[];
    readonly walkthroughHints?: {
      readonly unwinnable?: string;
      readonly maxAttempts: number;
      readonly route?: readonly {
        readonly at: string;
        readonly elapsedMs: string;
        readonly command: string;
      }[];
    };
    readonly hintFallback?: string;
    readonly noHints?: string;
  }
}
declare module "../game-option.js" {
  interface GameOptionActs {
    hint: { readonly kind: "game-hint"; readonly gameId: string; readonly quote: string };
  }
}

export function currentHint(
  game: GameDeclaration,
  player: GamePlayer,
  level: GameHintLevel,
  perceived?: (point: string) => boolean,
) {
  const index =
    game.hints?.findIndex(({ point }) => point === undefined || !player.awarded.includes(point)) ??
    -1;
  const hint = game.hints?.[index];
  if (!hint && !game.walkthroughHints) return;
  const withheld = hint?.point !== undefined && !perceived?.(hint.point);
  const points = `hint ${game.walkthroughHints ? "walkthrough" : index + 1} ${level}`;
  const price = game.hintCosts?.[level] ?? 0;
  const cost =
    withheld || player.paidHints?.includes(points)
      ? 0
      : game.allowNegativeHintScore
        ? price
        : Math.min(price, Math.max(0, player.score));
  return {
    ...(withheld && { withheld: true }),
    text:
      (withheld ? undefined : hint?.[level]) ?? game.hintFallback ?? "Take another look around.",
    points,
    cost,
    quote: `${points} for ${cost}`,
  };
}

// Cap work on a synchronous hint read below the CLI's 1000-position search, counting refusals too.
// package-export
export const MAX_HINT_ATTEMPTS = 512;
const CODE = "INVALID_POLICY";
export const option: GameOption = {
  acts: [
    {
      kind: "game-hint",
      fields: ["gameId", "quote"],
      decide(game, open, member, action, _evidence, perceived) {
        if (action.kind === "game-hint") {
          // All levels refer to the same first unearned point in this snapshot.
          let allowed: boolean | undefined;
          const check = (point: string) => (allowed ??= perceived?.(point) ?? false);
          for (const level of GAME_HINT_LEVELS) {
            const offer = currentHint(game, member, level, check);
            if (offer?.cost && offer.quote === action.quote)
              return {
                ok: true,
                says: game.hintCostSays?.[level] ?? `Hint (${level})`,
                fact: {
                  action: "game-points",
                  ...personOf(member),
                  gameId: open.gameId,
                  points: offer.points,
                  when: { is: "hint-paid", level },
                  worth: -offer.cost,
                  hint: game.allowNegativeHintScore ? "negative" : "floor",
                },
              };
          }
        }
        return { ok: false, code: "not-allowed", reason: "Ask for a current hint price." };
      },
    },
  ],
  keys: [
    "hintCosts",
    "hintCostSays",
    "allowNegativeHintScore",
    "hints",
    "walkthroughHints",
    "hintFallback",
    "noHints",
  ],
  reader:
    ({ record, fail, report = fail, told, each, whole, text }) =>
    ({ raw, at }, { score }) => {
      const costs: Partial<Record<GameHintLevel, number>> = {};
      if (raw.hintCosts !== undefined) {
        const path = at + ".hintCosts";
        const values = record(raw.hintCosts, path, [], [...GAME_HINT_LEVELS]);
        for (const level of GAME_HINT_LEVELS)
          if (values[level] !== undefined)
            costs[level] = whole(values[level], path + "." + level, 0, MAX_GAME_WORTH);
      }
      const lines: Partial<Record<GameHintLevel, string>> = {};
      if (raw.hintCostSays !== undefined) {
        const path = at + ".hintCostSays";
        const values = record(raw.hintCostSays, path, [], [...GAME_HINT_LEVELS]);
        for (const level of GAME_HINT_LEVELS)
          if (values[level] !== undefined) lines[level] = told(values[level], path + "." + level);
      }
      const negative = raw.allowNegativeHintScore;
      if (negative !== undefined && typeof negative !== "boolean")
        fail(CODE, at + ".allowNegativeHintScore", "expected a boolean");
      const replies = {
        ...(raw.hintCostSays !== undefined && { hintCostSays: lines }),
        ...(raw.hintCosts !== undefined && { hintCosts: costs }),
        ...(typeof negative === "boolean" && { allowNegativeHintScore: negative }),
        ...(raw.hintFallback !== undefined && {
          hintFallback: told(raw.hintFallback, at + ".hintFallback"),
        }),
        ...(raw.noHints !== undefined && { noHints: told(raw.noHints, at + ".noHints") }),
      };
      if (raw.walkthroughHints !== undefined) {
        const path = at + ".walkthroughHints";
        if (raw.hints !== undefined) fail(CODE, path, "choose either written or walkthrough hints");
        const config = record(
          raw.walkthroughHints,
          path,
          [],
          ["unwinnable", "maxAttempts", "route"],
        );
        return {
          ...replies,
          walkthroughHints: {
            ...(config.route !== undefined && {
              route: each(config.route, path + ".route", MAX_HINT_ATTEMPTS, (item, inner) => {
                const step = record(item, inner, ["at", "elapsedMs", "command"]);
                const elapsedMs = text(step.elapsedMs, inner + ".elapsedMs", CODE);
                if (!/^\d+$/u.test(elapsedMs))
                  fail(CODE, inner + ".elapsedMs", "expected elapsed milliseconds");
                return {
                  at: text(step.at, inner + ".at", CODE),
                  elapsedMs,
                  command: text(step.command, inner + ".command", CODE),
                };
              }),
            }),
            maxAttempts:
              config.maxAttempts === undefined
                ? MAX_HINT_ATTEMPTS
                : whole(config.maxAttempts, path + ".maxAttempts", 1, MAX_HINT_ATTEMPTS),
            ...(config.unwinnable !== undefined && {
              unwinnable: told(config.unwinnable, path + ".unwinnable"),
            }),
          },
        };
      }
      if (raw.hints === undefined) return replies;
      const named = new Set<string>();
      const hints = each(raw.hints, `${at}.hints`, MAX_GAME_POINTS, (one, inner): GameHint => {
        const input = record(one, inner, [...GAME_HINT_LEVELS], ["point"]);
        const point = score?.points.find(({ id }) => id === input.point)?.id;
        if (input.point !== undefined && (point === undefined || named.has(point)))
          report(CODE, `${inner}.point`, "expected a distinct point of the score");
        if (point !== undefined) named.add(point);
        return {
          ...(point !== undefined && { point }),
          nudge: told(input.nudge, `${inner}.nudge`),
          pointer: told(input.pointer, `${inner}.pointer`),
          answer: told(input.answer, `${inner}.answer`),
        };
      });
      return { ...replies, hints };
    },
};
