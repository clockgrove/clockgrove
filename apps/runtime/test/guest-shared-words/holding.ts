import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "company",
  order: 20,
  policy: {
    holdings: [
      {
        id: "cards",
        stream: "weather",
        pieces: [{ id: "rook", name: "Black Rook" }],
        deal: 1,
        outside: "nothing",
      },
    ],
  },
  says: {
    words: "I'll play my black rook now.",
    picks: act("play"),
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "play", says: "A visitor played the Black Rook." } },
      },
      { type: "visitor.holding", payload: { action: "played", piece: "rook" } },
    ],
  },
};
