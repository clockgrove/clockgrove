import { z } from "zod";
import { type GameOption, person } from "../game-option.js";

declare module "../games.js" {
  interface GameDeclaration {
    readonly restoreCountsAsHelp?: boolean;
  }
  interface GamePlayer {
    readonly assisted?: true;
  }
  interface GameOptionFacts {
    restoring: { readonly action: "game-assisted" };
  }
}
export const option: GameOption = {
  keys: ["restoreCountsAsHelp"],
  reader:
    ({ fail }) =>
    ({ raw, at }) => {
      const value = raw.restoreCountsAsHelp;
      if (value === undefined) return {};
      if (typeof value !== "boolean")
        return fail("INVALID_POLICY", at + ".restoreCountsAsHelp", "expected a boolean");
      return { restoreCountsAsHelp: value };
    },
  player: { assisted: z.literal(true).optional() },
  facts: [
    {
      schema: z.strictObject({ action: z.literal("game-assisted"), ...person }),
      apply: ({ became }) => became({ assisted: true }),
    },
  ],
};
