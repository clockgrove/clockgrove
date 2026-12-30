import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    tending: true;
  }
}

export const tendingGuestFamily: GuestFamily<"tending"> = {
  id: "tending",
  commands: { "visitor.use": { partitionRevision: true } },
  // However the use came about: named, asked of a character, or by the player's own words.
  answered({ value }) {
    const lost = message(value.lost);
    return {
      ...(lost && { lost }),
      ...(typeof value.after === "string" && { after: value.after }),
    };
  },
};
