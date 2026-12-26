import { expect } from "vitest";
import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  // Whose a thing is matters once someone else has been in the world.
  world: "company",
  order: 10,
  says: {
    words: "This bundle is mine, and nobody else's.",
    picks: act("own-claim", { objectId: "*" }),
    became: { kind: "own-claim", objectId: expect.any(String) },
    records: [
      {
        type: "visitor.commons",
        payload: {
          fact: { action: "own-pass", by: "claim", from: null, owner: { kind: "persona" } },
        },
      },
    ],
  },
};
