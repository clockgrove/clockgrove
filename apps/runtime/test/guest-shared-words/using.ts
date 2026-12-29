import { act, type FamilyWords } from "../guest-word-case.js";

const strike = { toolId: "beacon.hammer", targetId: "beacon.glass", use: "strike" };
export const words: FamilyWords = {
  world: "lighthouse",
  order: 40,
  says: {
    words: "Whack the glass with that hammer!",
    picks: act("use", strike),
    confirm: { tool: "shared_use", fields: strike },
    records: [{ type: "visitor.use", payload: { targetId: "beacon.glass" } }],
  },
};
