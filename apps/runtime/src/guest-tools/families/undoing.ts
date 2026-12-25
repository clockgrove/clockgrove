import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    undoing: true;
  }
}

export const undoingGuestFamily: GuestFamily<"undoing"> = {
  id: "undoing",
  commons: {
    actions: {
      undo: { order: 400, fields: [] },
      "undo-agree": { order: 410, fields: ["undoId"] },
      "undo-decline": { order: 420, fields: ["undoId"] },
    },
    schemas: {},
    description: {
      order: 90,
      text: "; or, in a private world, take back your last act (`undo`): the world goes back to just before it, for everyone in it. If others have acted since, each of them must agree first (`undo-agree`) or may say no (`undo-decline`), naming the `undoId` that `shared_look` shows as `undo`",
    },
  },
};
