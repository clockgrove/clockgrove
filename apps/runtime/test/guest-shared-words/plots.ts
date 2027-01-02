import { expect } from "vitest";
import { act, blanks, type Case, type FamilyWords, picksOf } from "../guest-word-case.js";
import { STILE } from "../wickerfold-world.js";

/** Two of the four things a helper may be let do, and no more. */
export const help = {
  allow: {
    words: "Friend, water and harvest my bed while I am away.",
    picks: act(
      "plot-allow",
      { plotId: STILE, personaId: "*" },
      blanks({ a0_0: "no", a0_1: "yes", a0_2: "no", a0_3: "yes" }),
    ),
    became: {
      kind: "plot-allow",
      plotId: STILE,
      personaId: expect.any(String),
      uses: "harvest,water",
    },
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "plot-allow", uses: ["harvest", "water"] } },
      },
    ],
  },
} satisfies Readonly<Record<string, Case>>;

export const words: FamilyWords = {
  world: "farm",
  order: 10,
  says: {
    words: "This bed by the stile is mine now.",
    picks: act("plot-claim", { plotId: STILE }),
    records: [
      { type: "visitor.commons", payload: { fact: { action: "plot-claim", plotId: STILE } } },
    ],
  },
  script: picksOf(help),
};
