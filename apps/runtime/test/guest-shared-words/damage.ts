import { act, type FamilyWords } from "../guest-word-case.js";

const toolId = "beacon.axe-01";
const targetId = "beacon.chair";
export const words: FamilyWords = {
  world: "lighthouse",
  order: 55,
  facts: [
    { subject: toolId, fact: "mass", value: 1200 },
    { subject: toolId, fact: "material", value: "iron" },
    { subject: targetId, fact: "mass", value: 6000 },
    { subject: targetId, fact: "material", value: "oak" },
  ],
  says: {
    words: "Hit the chair with the red axe.",
    picks: act("hit", { toolId, targetId }),
    records: [{ type: "visitor.use", payload: { use: "hit", targetId, toolId } }],
  },
};
