import { act, type FamilyWords } from "../guest-word-case.js";

export const ONCE = "Hello again!";
export const TALK = "Bettany, how is your bed doing?";
export const words: FamilyWords = {
  world: "lighthouse",
  order: 130,
  says: {
    words: "Evening, all. Is the kettle on?",
    picks: act("say"),
    records: [
      { type: "VisitorSpeech", payload: { kind: "say", text: "Evening, all. Is the kettle on?" } },
    ],
  },
  script: {
    // A second consultation would be refused.
    [ONCE]: [act("say"), { refused: "referee-budget" }],
    [TALK]: act("talk", { to: "wick.bettany" }),
  },
};
