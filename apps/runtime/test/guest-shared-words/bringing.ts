import { act, type FamilyWords, PHOTO } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 10,
  says: {
    words: "I pull the holiday snap out of my coat.",
    picks: act("bring", { item: PHOTO }),
    records: [{ type: "visitor.brought", payload: { mediaId: PHOTO } }],
  },
  policy: {
    bringing: {
      level: "words",
      photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
    },
  },
};
