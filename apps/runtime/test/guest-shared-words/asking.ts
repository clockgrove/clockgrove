import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 80,
  says: {
    words: "Keeper, would you mind that chair for me?",
    picks: act("ask", { characterId: "beacon.master", act: "take", thingId: "beacon.chair" }),
    records: [
      {
        type: "visitor.mobility",
        payload: { asked: "beacon.master", action: { kind: "give", objectId: "beacon.chair" } },
      },
    ],
  },
  things: { "beacon.master": { manner: { heeds: ["take"] } } },
};
