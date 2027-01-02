import { expect } from "vitest";
import { act, type FamilyWords } from "../guest-word-case.js";

const instruction = { kind: "follow", personaId: expect.any(String) };

export const words: FamilyWords = {
  // The friend who joined for the delivery is still in the hall.
  world: "company",
  order: 40,
  says: {
    words: "Wherever my friend goes, I go too.",
    picks: act("follow", { personaId: "*" }),
    became: instruction,
    records: [{ type: "visitor.standing", payload: { instruction } }],
  },
};
