import { fail } from "../../errors.js";
import { exact } from "../../validation/shape.js";
import { code, list, positive, reference } from "../parsing.js";
import type { GameSubject } from "../subject.js";

/** Tiredness in a game: work adds one up to `limit`; rest, warmth and food take it away. */
export interface TirednessRule {
  readonly limit: number;
  readonly warm?: readonly string[];
}

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly tiredness?: TirednessRule;
  }
}

// Decision: like an expedition's capacity, a small bound keeps the winnability search finite.
const TIREDNESS_LIMIT = 8;

export const tiredness: GameSubject<"tiredness"> = {
  order: 60,
  parse(value, path, { spaces }) {
    const rule = exact(value, ["limit"], ["warm"], path, code);
    const limit = positive(rule.limit, `${path}.limit`);
    if (limit > TIREDNESS_LIMIT) fail(code, `${path}.limit`, `expected at most ${TIREDNESS_LIMIT}`);
    const warm = Object.hasOwn(rule, "warm")
      ? list(rule.warm, `${path}.warm`).map((place, j) =>
          reference(place, `${path}.warm[${j}]`, spaces),
        )
      : undefined;
    return { limit, ...(warm && { warm }) };
  },
};
