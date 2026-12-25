import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 50,
  says: {
    words: "The red axe is coming with me.",
    picks: act("pickup", { objectId: "beacon.axe-01" }),
    records: [
      {
        type: "visitor.mobility",
        payload: { action: { kind: "pickup", objectId: "beacon.axe-01" } },
      },
    ],
  },
};
