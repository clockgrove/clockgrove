import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 70,
  says: {
    words: "Keeper, have a look at this axe.",
    picks: act("show", { toolId: "beacon.axe-01", targetId: "beacon.master" }),
    records: [{ type: "visitor.use", payload: { targetId: "beacon.master", use: "show" } }],
  },
};
