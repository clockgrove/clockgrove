import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 40,
  says: {
    words: "Whack the glass with that hammer!",
    picks: act("use", { toolId: "beacon.hammer", targetId: "beacon.glass", use: "strike" }),
    records: [{ type: "visitor.use", payload: { targetId: "beacon.glass" } }],
  },
};
