import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    undoing: true;
  }
  interface GuestLook {
    /** The question open to this world's players: whose last act is to be taken back. */
    readonly undo?: unknown;
  }
}

export const undoingGuestFamily: GuestFamily<"undoing"> = {
  id: "undoing",
  look: { fields: { undo: { order: 900, value: ({ undo }) => undo } } },
  answered({ value }) {
    const undone = message(value.undone);
    if (!undone) return undefined;
    const kept = Array.isArray(undone.kept) ? undone.kept : [];
    const text = `Taken back.${kept.length ? ` Kept all the same: ${kept.join("; ")}.` : ""}`;
    return { text, undone };
  },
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
