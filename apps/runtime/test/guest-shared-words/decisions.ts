import { act, type FamilyWords } from "../guest-word-case.js";

const label = "Corner the keeper";
export const words: FamilyWords = {
  world: "paced",
  order: 5,
  policy: {
    livingOnly: true,
    residentDecisions: [
      {
        id: "corner",
        actorId: "beacon.master",
        spaceId: "beacon.hall",
        when: { kind: "act", label },
        choices: [
          { id: "wait", label: "Say nothing", effect: { kind: "quiet" } },
          { id: "call", label: "Call out", effect: { kind: "say", line: "Ahoy!" } },
        ],
        fallback: "wait",
      },
    ],
  },
  says: {
    words: "I back the keeper into a corner.",
    picks: act("encounter", { label }),
    records: [
      { type: "VisitorSpeech", payload: { kind: "emote", text: label } },
      { type: "visitor.decision", payload: { choice: "wait", reason: "No model requested" } },
    ],
  },
};
