import { fail } from "../../errors.js";
import { exact, nonNegativeInteger, text } from "../../validation/shape.js";
import { code, list } from "../parsing.js";
import type { GameSubject } from "../subject.js";
import { totalPoints } from "./points.js";

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly ranks?: readonly { readonly score: number; readonly title: string }[];
  }
}

export const ranks: GameSubject<"ranks"> = {
  order: 40,
  parse(value, path, game) {
    const total = totalPoints(game);
    const highest = game.read("maximumScore") ?? total;
    const thresholds = new Set<number>();
    return list(value, path).map((raw, i) => {
      const at = `${path}[${i}]`;
      const rank = exact(raw, ["score", "title"], [], at, code);
      const score = nonNegativeInteger(rank.score, `${at}.score`, code);
      if (!total || thresholds.has(score) || score > highest)
        fail(code, `${at}.score`, "expected a distinct score within range");
      thresholds.add(score);
      return { score, title: text(rank.title, `${at}.title`, code) };
    });
  },
};
