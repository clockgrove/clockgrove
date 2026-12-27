import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 79,
  says: {
    words: "Keeper, could you keep quiet about me?",
    picks: act("ask", { characterId: "beacon.master", act: "quiet" }),
    records: [{ type: "visitor.quiet", payload: { characterId: "beacon.master" } }],
  },
};
