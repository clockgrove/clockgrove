import { act, type FamilyWords } from "../guest-word-case.js";

const objectId = "beacon.axe-01";
export const words: FamilyWords = {
  world: "lighthouse",
  order: 55,
  says: {
    words: "Empty the water on the floor.",
    picks: act("pour", { objectId }),
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { kind: "elements", act: { kind: "pour", objectId } } },
      },
    ],
  },
  facts: [
    { subject: objectId, fact: "amount", value: 1 },
    { subject: objectId, fact: "capacity", value: 1 },
    { subject: objectId, fact: "holds", value: "water" },
  ],
};
