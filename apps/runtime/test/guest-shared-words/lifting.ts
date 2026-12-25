import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 82,
  says: {
    words: "Keeper, take one end of that hammer with me.",
    picks: act("lift", { objectId: "beacon.hammer", personId: "beacon.master" }),
    // It takes three, so both have agreed and it stays down.
    records: [
      { type: "lift.asked", payload: {} },
      { type: "lift.answered", payload: {} },
    ],
  },
  things: { "beacon.master": { manner: { heeds: ["lift"] } } },
  facts: [{ subject: "beacon.hammer", fact: "people", value: 3 }],
};
