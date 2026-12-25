import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    attempting: true;
  }
}

export const attemptingGuestFamily: GuestFamily<"attempting"> = {
  id: "attempting",
  look: { actions: [{ order: 30, actions: () => [{ kind: "attempt" }] }] },
  commands: { "visitor.referee": { partitionRevision: true } },
  answered({ value, events, plain }) {
    // The player's words became an act of the world's list, told beside what that act did.
    const act = message(value.ruling);
    if (act) return { ruling: act, text: `You ${act.reason}.` };
    const event = events.find(({ type }) => type === "visitor.referee");
    const ruling = message(message(event?.payload)?.outcome);
    if (!ruling) return undefined;
    const reason = plain(ruling.code, ruling.reason);
    const lost = message(value.lost);
    return ruling.code
      ? { status: "refused", code: ruling.code, reason }
      : { ruling: { ...ruling, reason }, text: reason, ...(lost && { lost }) };
  },
};
