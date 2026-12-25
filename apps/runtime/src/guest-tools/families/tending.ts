import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    tending: true;
  }
}

export const tendingGuestFamily: GuestFamily<"tending"> = {
  id: "tending",
  commands: { "visitor.use": { partitionRevision: true } },
};
