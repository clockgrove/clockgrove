import { z } from "zod";
import type { GameOption } from "../game-option.js";

declare module "../games.js" {
  interface GameDeclaration {
    readonly revealKnowledge?: boolean;
  }
  interface GameStart {
    readonly revealKnowledge?: true;
  }
  interface OpenGame {
    readonly revealKnowledge?: true;
  }
}

const enabled = { revealKnowledge: true } as const;
const flag = { revealKnowledge: z.literal(true).optional() };

export const option: GameOption = {
  keys: ["revealKnowledge"],
  finish({ raw, at, fail }) {
    const value = raw.revealKnowledge;
    if (value === undefined) return {};
    if (typeof value !== "boolean")
      return fail("INVALID_POLICY", `${at}.revealKnowledge`, "expected a boolean");
    return { revealKnowledge: value };
  },
  start: flag,
  open: flag,
  starting: (game) => (game.revealKnowledge ? enabled : {}),
  started: (fact) => (fact.revealKnowledge ? enabled : {}),
};
