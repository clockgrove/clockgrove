import { pair } from "../guest-shared-world.js";
import { type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 30,
  says: {
    words: "I scratch a tally into the desk.",
    picks: { kind: "mark", grade: 1, ...pair },
    records: [{ type: "visitor.referee", payload: { outcome: { changed: true, mark: 1 } } }],
  },
};
