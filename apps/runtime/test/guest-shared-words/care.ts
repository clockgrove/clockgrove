import { act, type FamilyWords } from "../guest-word-case.js";

const objectId = "beacon.axe-01";

export const words: FamilyWords = {
  world: "lighthouse",
  // The carrying case has picked up the axe. Wearing it needs no consent to harm.
  order: 51,
  policy: { playerNeeds: { clothing: [objectId] } },
  says: {
    words: "I'll wear the red axe on my belt.",
    picks: act("wear", { objectId }),
    records: [{ type: "visitor.care", payload: { action: { kind: "wear", objectId } } }],
  },
};
