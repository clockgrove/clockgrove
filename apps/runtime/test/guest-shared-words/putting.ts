import { act, type FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 90,
  says: {
    words: "Stow it in the sea chest.",
    picks: act("put", { objectId: "beacon.axe-01", containerId: "beacon.chest" }),
    records: [{ type: "visitor.mobility", payload: { action: { kind: "placeInContainer" } } }],
  },
};
