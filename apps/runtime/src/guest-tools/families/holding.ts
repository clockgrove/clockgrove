import type { GuestFamily } from "../family.js";
import { text } from "../schema.js";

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
    order: 90,
    schemas: { pieceIds: { type: "array", items: text } },
    actions: {
      lay: { fields: ["gameId", "holdingId", "pileId", "pieceIds"] },
      "draw-card": { fields: ["gameId", "holdingId", "pileId"] },
      show: { fields: ["pieceId", "personId"] },
      pass: { fields: ["pieceId", "personId"] },
      play: {
        fields: ["pieceId"],
        // `play` is there the playing of a recording, as `shared_play` does it.
        played: {
          kind: "play-piece",
          description: "Play a piece you hold unseen, for all here to know.",
        },
      },
    },
    description:
      "; or, with a piece in your look's `holding` that only you can see, show it to one person here (`pieceId`, `personId`), pass it to them, or play it for all here to know. With holding.tables use gameId, holdingId and pileId to draw-card from the top or lay pieceIds top first",
  },
};
