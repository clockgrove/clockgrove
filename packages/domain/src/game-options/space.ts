// game-order: before activity
import type { GameOption } from "../game-option.js";

declare module "../games.js" {
  interface GameDeclaration {
    /** Where it is played, and so where its ending is perceived; absent, wherever its players are. */
    readonly space?: string;
  }
}
export const option: GameOption = {
  keys: ["space"],
  finish({ raw, at, space }) {
    return raw.space === undefined ? {} : { space: space(raw.space, `${at}.space`) };
  },
};
