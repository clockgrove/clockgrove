import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    decisions: true;
  }
}
export const decisionsGuestFamily: GuestFamily<"decisions"> = {
  id: "decisions",
  commons: {
    order: 71,
    actions: { encounter: { fields: ["label"] } },
    description: "; encounter a resident using the exact label offered here",
  },
};
