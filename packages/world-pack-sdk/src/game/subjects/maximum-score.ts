import { fail } from "../../errors.js";
import { code, positive } from "../parsing.js";
import type { GameSubject } from "../subject.js";
import { totalPoints } from "./points.js";

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly maximumScore?: number;
  }
}

export const maximumScore: GameSubject<"maximumScore"> = {
  order: 30,
  parse(value, path, game) {
    const maximum = positive(value, path);
    const total = totalPoints(game);
    if (!total || maximum < total) fail(code, path, "expected a maximum covering all points");
    return maximum;
  },
};
