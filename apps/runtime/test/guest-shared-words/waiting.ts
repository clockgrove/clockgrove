import { act, blanks, digits, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  // Only where time moves with play may someone wait.
  world: "paced",
  order: 10,
  says: {
    words: "I'll just sit here for twenty minutes.",
    picks: act("wait", {}, blanks(digits(0, 20, 4))),
    became: { kind: "wait", minutes: 20 },
    records: [{ type: "ClockPolicyChanged", payload: {} }],
    passesTime: 20 * 60_000,
  },
};
