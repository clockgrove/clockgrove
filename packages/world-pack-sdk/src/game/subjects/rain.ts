import { fail } from "../../errors.js";
import { exact } from "../../validation/shape.js";
import { code, positive } from "../parsing.js";
import type { GameSubject } from "../subject.js";

/** When rain falls on an ordinary game: for `lasts` turns of every `every`, from the first. */
export interface GameRain {
  readonly every: number;
  readonly lasts: number;
}

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly rain?: GameRain;
  }
}

export const rain: GameSubject<"rain"> = {
  order: 170,
  parse(value, path) {
    const raw = exact(value, ["every", "lasts"], [], path, code);
    const every = positive(raw.every, `${path}.every`);
    const lasts = positive(raw.lasts, `${path}.lasts`);
    if (lasts > every) fail(code, `${path}.lasts`, "expected at most every");
    return { every, lasts };
  },
};
