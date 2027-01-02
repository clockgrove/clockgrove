import type { GuestCommand, GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    ordering: true;
  }
  interface GuestLook {
    /** The orders the looker gave; `word` is null until word of one reaches them. */
    readonly orders?: readonly unknown[];
  }
}

const command: GuestCommand = { partitionRevision: true };

export const orderingGuestFamily: GuestFamily<"ordering"> = {
  id: "ordering",
  look: {
    fields: {
      orders: { order: 36, value: ({ orders }) => (Array.isArray(orders) ? orders : undefined) },
    },
  },
  commands: {
    "visitor.order": command,
    "visitor.question": command,
    "visitor.detain": command,
    "visitor.hear": command,
  },
};
