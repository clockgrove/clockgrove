// game-order: after lifecycle
import { type GameOption, MAX_GAME_POINTS } from "../game-option.js";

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
    /** In the order they help. */
    readonly hints?: readonly GameHint[];
    readonly hintFallback?: string;
    readonly noHints?: string;
  }
}
const CODE = "INVALID_POLICY";
export const option: GameOption = {
  keys: ["hints", "hintFallback", "noHints"],
  reader:
    ({ record, fail, told, each }) =>
    ({ raw, at }, { score }) => {
      const replies = {
        ...(raw.hintFallback !== undefined && {
          hintFallback: told(raw.hintFallback, at + ".hintFallback"),
        }),
        ...(raw.noHints !== undefined && { noHints: told(raw.noHints, at + ".noHints") }),
      };
      if (raw.hints === undefined) return replies;
      const hints = each(raw.hints, `${at}.hints`, MAX_GAME_POINTS, (one, inner): GameHint => {
        const input = record(one, inner, [...GAME_HINT_LEVELS], ["point"]);
        const point = score?.points.find(({ id }) => id === input.point)?.id;
        if (input.point !== undefined && point === undefined)
          fail(CODE, `${inner}.point`, "expected one of the score's points");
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
