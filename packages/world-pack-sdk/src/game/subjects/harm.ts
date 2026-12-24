import { fail } from "../../errors.js";
import { code } from "../parsing.js";
import type { GameSubject } from "../subject.js";

declare module "../subject.js" {
  interface PrivateGameRules {
    /** Bodies may be harmed; each player must agree to it when they start or join. */
    readonly harm?: true;
  }
}

export const harm: GameSubject<"harm"> = {
  order: 120,
  parse(value, path) {
    if (value !== true) fail(code, path, "expected true; omit harm to keep bodies unharmed");
    return value;
  },
};
