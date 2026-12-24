import { fail } from "../../errors.js";
import { exact, text } from "../../validation/shape.js";
import { type GameFact, parseFact } from "../acts.js";
import { code, list, positive } from "../parsing.js";
import type { GameReading, GameSubject, PrivateGameRules } from "../subject.js";

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly points?: readonly {
      readonly id: string;
      readonly when: GameFact;
      readonly value?: number;
    }[];
  }
}

const total = (points: PrivateGameRules["points"]) =>
  points?.reduce((sum, point) => sum + (point.value ?? 1), 0) ?? 0;

/** What a game's points add up to; 0 when it has none. */
export const totalPoints = (game: GameReading) => total(game.read("points"));

/** The ids of a game's points, for another subject to name. */
export const pointIds = (game: GameReading): ReadonlySet<string> =>
  new Set(game.read("points")?.map((point) => point.id));

export const points: GameSubject<"points"> = {
  order: 20,
  parse(value, path, game) {
    const ids = new Set<string>();
    const parsed = list(value, path).map((raw, i) => {
      const at = `${path}[${i}]`;
      const point = exact(raw, ["id", "when"], ["value"], at, code);
      const id = text(point.id, `${at}.id`, code);
      if (ids.has(id)) fail(code, `${at}.id`, "duplicate point");
      ids.add(id);
      return {
        id,
        when: parseFact(point.when, `${at}.when`, game),
        ...(Object.hasOwn(point, "value") ? { value: positive(point.value, `${at}.value`) } : {}),
      };
    });
    if (!Number.isSafeInteger(total(parsed))) fail(code, path, "score exceeds safe integer range");
    return parsed;
  },
};
