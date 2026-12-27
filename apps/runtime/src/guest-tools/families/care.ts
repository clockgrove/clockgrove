import type { GuestFamily } from "../family.js";
import { list, message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    care: true;
  }
  interface GuestLook {
    readonly condition?: unknown;
    readonly care?: readonly unknown[];
  }
}

export const careGuestFamily: GuestFamily<"care"> = {
  id: "care",
  look: {
    fields: {
      condition: { order: 38, value: (seen) => seen.condition },
      care: { order: 39, value: (seen) => (Array.isArray(seen.care) ? seen.care : undefined) },
    },
    actions: [
      {
        order: 38,
        actions: (seen) => list(seen.care).flatMap((choice) => message(choice.act) ?? []),
      },
    ],
  },
  answered({ value }) {
    const signs = message(value.signs);
    if (!signs) return;
    const text = signs.dead
      ? "They appear dead."
      : `They look ${signs.ill ? "ill" : "well"} and ${signs.injured ? "hurt" : "unhurt"}.`;
    return { signs, text };
  },
};
