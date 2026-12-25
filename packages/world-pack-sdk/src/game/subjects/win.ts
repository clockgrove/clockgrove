import { fail } from "../../errors.js";
import { exact, isRecord } from "../../validation/shape.js";
import { type GameFact, parseFact } from "../acts.js";
import { code, list, reference } from "../parsing.js";
import type { GameSubject } from "../subject.js";
import { pointIds } from "./points.js";

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly win?: GameFact | { readonly points: readonly string[] };
  }
}

export const win: GameSubject<"win"> = {
  order: 70,
  parse(value, path, game) {
    if (!isRecord(value) || !Object.hasOwn(value, "points")) return parseFact(value, path, game);
    exact(value, ["points"], [], path, code);
    const ids = pointIds(game);
    const required = list(value.points, `${path}.points`).map((id, i) =>
      reference(id, `${path}.points[${i}]`, ids),
    );
    if (!required.length || new Set(required).size !== required.length)
      fail(code, `${path}.points`, "expected a nonempty set of points");
    return { points: required };
  },
};
