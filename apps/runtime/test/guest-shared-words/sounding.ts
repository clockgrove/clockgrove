import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 120,
  says: {
    words: "Rap on the desk, shave and a haircut.",
    picks: act("knock", {}, { first: "none" }),
    records: [{ type: "visitor.sound", payload: { kind: "knock", lengthMs: 2000 } }],
  },
};
