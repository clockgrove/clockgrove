import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 84,
  says: {
    words: "Is there anything scratched on that desk worth learning?",
    picks: act("read", { objectId: "beacon.desk" }),
    records: [{ type: "person.learned", payload: {} }],
  },
  policy: {
    knowHow: [
      {
        id: "knots",
        name: "tying knots",
        opens: [{ use: "pry", targetId: "beacon.chest" }],
        readIn: ["beacon.desk"],
      },
    ],
  },
};
