import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 140,
  says: {
    words: "Right, who can sit still the longest?",
    picks: act("game-start", { game: "vigil" }),
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "game-start", gameId: "game-1", game: "vigil", begins: true } },
      },
    ],
  },
  policy: {
    games: [
      {
        id: "vigil",
        name: "Vigil",
        about: "Sit out the night.",
        players: { min: 1, max: 1 },
        start: { on: "players" },
        endings: [
          {
            id: "dawn",
            name: "Dawn",
            how: "A year goes by.",
            says: "The vigil is over.",
            when: { is: "elapsed", ms: 31_536_000_000 },
            result: "win",
          },
        ],
      },
    ],
  },
};
