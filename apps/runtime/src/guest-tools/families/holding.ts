import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    holding: true;
  }
  interface GuestLook {
    /** The pieces the looker holds unseen, each marked `private`, and how many the others here do. */
    readonly holding?: unknown;
  }
}

export const holdingGuestFamily: GuestFamily<"holding"> = {
  id: "holding",
  look: { fields: { holding: { order: 36, value: ({ holding }) => holding } } },
  commons: {
    actions: {
      show: { order: 310, fields: ["pieceId", "personId"] },
      pass: { order: 320, fields: ["pieceId", "personId"] },
      play: { order: 330, fields: ["pieceId"] },
    },
    schemas: {},
    description: {
      order: 55,
      text: "; or, with a piece in your look's `holding` that only you can see, show it to one person here (`pieceId`, `personId`), pass it to them, or play it for all here to know",
    },
  },
};
