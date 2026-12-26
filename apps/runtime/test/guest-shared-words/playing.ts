import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 100,
  says: {
    words: "What is on that tape?",
    picks: act("play", { target: "beacon.chest" }),
    records: [{ type: "visitor.media", payload: { objectId: "beacon.chest" } }],
  },
  things: {
    "beacon.chest": { media: { kind: "recording", transcript: "Day nine. Fog." } },
  },
};
