import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    attempting: true;
  }
}

export const attemptingGuestFamily: GuestFamily<"attempting"> = {
  id: "attempting",
  look: { actions: [{ order: 30, actions: () => [{ kind: "attempt" }] }] },
  commands: { "visitor.referee": { partitionRevision: true } },
};
