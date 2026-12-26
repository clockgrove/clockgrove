import type { GuestFamily } from "../family.js";
import { type Fields, message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    standing: true;
  }
  interface GuestLook {
    readonly standing?: Fields;
  }
}

export const standingGuestFamily: GuestFamily<"standing"> = {
  id: "standing",
  look: {
    fields: {
      standing: { order: 40, value: ({ standing }) => message(standing) },
    },
  },
};
