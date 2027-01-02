import { expect } from "vitest";
import { act, blanks, type FamilyWords, PHOTO } from "../guest-word-case.js";

/** What the pack's author put on a thing players can carry. */
export const SKETCH = "A whale, drawn in tar.";
export const NOTE = "Rosebud behind the lamp";
export const TEAR = "I rip my snap to shreds.";

export const words: FamilyWords = {
  world: "lighthouse",
  order: 20,
  says: {
    words: `I scribble ${NOTE} across my snap.`,
    picks: act("write", { target: "*" }, blanks({ a0_first: "3", a0_last: "6" })),
    became: { kind: "write", target: expect.any(String) },
    records: [{ type: "visitor.written", payload: { mediaId: PHOTO } }],
    apart: true,
  },
  things: { "beacon.axe-01": { media: { kind: "photograph", description: SKETCH } } },
  script: { [TEAR]: act("tear", { target: "*" }) },
};
