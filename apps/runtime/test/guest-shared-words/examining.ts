import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 35,
  says: {
    words: "What is that desk made of?",
    picks: act("examine", {}, { first: "5" }),
    became: { kind: "examine", target: "beacon.desk" },
    records: [{ type: "visitor.examined", payload: { objectId: "beacon.desk" } }],
  },
};
