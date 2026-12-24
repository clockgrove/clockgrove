import { fail } from "../../errors.js";
import { exact } from "../../validation/shape.js";
import { code, positive } from "../parsing.js";
import type { GameSubject } from "../subject.js";

// With the simulator's 256-turn game limit, eight visitors still have 32 turns each.
export const PRIVATE_GAME_VISITORS_CEILING = 8;

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly visitors?: { readonly maximum: number };
  }
}

export const visitors: GameSubject<"visitors"> = {
  // A cave may seat several visitors, as any private game may.
  kinds: ["ordinary", "cave"],
  order: 100,
  parse(value, path) {
    const raw = exact(value, ["maximum"], [], path, code);
    const maximum = positive(raw.maximum, `${path}.maximum`);
    if (maximum > PRIVATE_GAME_VISITORS_CEILING)
      fail(code, `${path}.maximum`, `expected at most ${PRIVATE_GAME_VISITORS_CEILING} visitors`);
    return { maximum };
  },
};
