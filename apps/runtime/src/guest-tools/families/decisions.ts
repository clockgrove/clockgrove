import type { GuestFamily } from "../family.js";
import { list } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    decisions: true;
  }
  interface GuestLook {
    readonly encounters?: readonly { label: string }[];
  }
}
export const decisionsGuestFamily: GuestFamily<"decisions"> = {
  id: "decisions",
  look: { actions: [{ order: 71, actions: (seen) => list(seen.encounters) }] },
  commons: {
    order: 71,
    actions: { encounter: { fields: ["label"] } },
    description: "; encounter a resident using the exact label offered here",
  },
};
