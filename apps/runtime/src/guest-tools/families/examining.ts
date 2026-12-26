import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    examining: true;
  }
}

export const examiningGuestFamily: GuestFamily<"examining"> = {
  id: "examining",
  /** What a close look told, whether it was named or the player's own words became it. */
  answered({ value }) {
    const examined = message(value.examined);
    return examined && { examined, text: `You look closely at ${examined.name}. ${examined.text}` };
  },
};
