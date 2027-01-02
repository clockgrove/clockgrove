import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 110,
  says: {
    words: "Let me get a flame going in that glass.",
    picks: act("light", { target: "beacon.glass" }),
    records: [{ type: "visitor.sense", payload: { kind: "light-changed", burning: true } }],
  },
  things: { "beacon.glass": { light: { flame: true, heat: true } } },
};
