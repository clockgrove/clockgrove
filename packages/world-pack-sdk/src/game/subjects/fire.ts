import { fail } from "../../errors.js";
import { code } from "../parsing.js";
import type { GameSubject } from "../subject.js";

declare module "../subject.js" {
  interface PrivateGameRules {
    /** Fire catches, spreads and burns only when the author turns it on. */
    readonly fire?: true;
  }
}

export const fire: GameSubject<"fire"> = {
  kinds: ["ordinary", "cave", "expedition"],
  order: "before-fields",
  parse(value, path) {
    if (value !== true) fail(code, path, "expected true; omit fire to leave it off");
    return value;
  },
};
