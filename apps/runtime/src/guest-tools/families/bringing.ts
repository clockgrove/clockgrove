import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    bringing: true;
  }
}

export const bringingGuestFamily: GuestFamily<"bringing"> = {
  id: "bringing",
  answered: ({ value }) =>
    typeof value.brought === "string" ? { thingId: value.brought } : undefined,
};
