import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    marking: true;
  }
}

export const markingGuestFamily: GuestFamily<"marking"> = {
  id: "marking",
  commands: { "visitor.write": { erasable: () => true } },
};
