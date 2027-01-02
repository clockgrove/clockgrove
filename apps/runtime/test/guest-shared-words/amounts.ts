import { act, blanks, digits, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 60,
  says: {
    words: "Eight of these I bundle on their own.",
    picks: act("amount-divide", { objectId: "beacon.axe-01" }, blanks(digits(0, 8, 2))),
    became: { kind: "amount-divide", objectId: "beacon.axe-01", quantity: 8 },
    records: [
      {
        type: "visitor.commons",
        payload: { fact: { action: "amounts", changes: [{ payload: { quantity: 8 } }] } },
      },
      // The part stays in the hands the whole was in.
      { type: "visitor.mobility", payload: { action: { kind: "pickup" } } },
    ],
  },
  stacks: { "axe-01": ["log", 20] },
};
