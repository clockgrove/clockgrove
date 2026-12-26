import { z } from "zod";
import { count, type GameOption, MAX_GAME_PLAYERS, person } from "../game-option.js";

declare module "../games.js" {
  interface GameDeclaration {
    readonly turns?: "alternating";
  }
  interface OpenGame {
    readonly lastPlayer?: number;
  }
  interface GameOptionFacts {
    turns: { readonly action: "game-turn" };
  }
}

export const option: GameOption = {
  keys: ["turns"],
  finish({ raw, at, fail }) {
    if (raw.turns === undefined) return {};
    if (raw.turns !== "alternating") fail("INVALID_POLICY", `${at}.turns`, "expected alternating");
    return { turns: "alternating" };
  },
  open: { lastPlayer: count.max(MAX_GAME_PLAYERS - 1).optional() },
  facts: [
    {
      schema: z.strictObject({ action: z.literal("game-turn"), ...person }),
      apply: ({ changed, open, playing }) => changed({ lastPlayer: open.players.indexOf(playing) }),
    },
  ],
};
