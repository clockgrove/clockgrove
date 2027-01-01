import { act, type Case, type FamilyWords } from "../guest-word-case.js";

export const STORE = "Let me into the oil store.";

const goodbye = "Goodbye, I am done with this place.";
export const leave: Case = {
  words: goodbye,
  confirm: { tool: "attempt", fields: { text: goodbye } },
  picks: act("leave"),
  records: [{ type: "VisitorTransition", payload: { kind: "left" } }],
};

export const words: FamilyWords = {
  world: "lighthouse",
  order: 150,
  says: {
    words: "Off to see the charts.",
    picks: act("move", { exit: "north" }),
    records: [
      { type: "VisitorTransition", payload: { spaceId: "beacon.gallery" } },
      // The print they brought, and what they divided off, go with them.
      { type: "visitor.mobility", payload: { action: { kind: "crossSpace" } } },
    ],
  },
  script: { [STORE]: act("move", { exit: "east" }), [leave.words]: leave.picks },
};
