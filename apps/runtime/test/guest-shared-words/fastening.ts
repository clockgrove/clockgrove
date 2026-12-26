import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 36,
  policy: {
    fastenings: [
      { id: "desk-latch", kind: "latch", on: { entityId: "beacon.desk" }, withstands: 10 },
    ],
  },
  says: {
    words: "Undo the latch on the desk.",
    picks: act("unfasten", { target: "beacon.desk" }),
    records: [{ type: "visitor.fastening", payload: { outcome: "open" } }],
  },
};
