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
  commands: {
    "visitor.referee": {
      partitionRevision: true,
      underlying(_sent, receipt) {
        const act = message(message(receipt.ruling)?.act);
        if (!act) return;
        switch (act.kind) {
          case "move":
            return { type: "visitor.move", payload: act };
          case "light":
          case "extinguish":
            return { type: "visitor.sense", payload: { action: act } };
          case "brace":
            if (receipt.fastening === "tipped") return;
            return {
              type: "visitor.mobility",
              payload: { action: { kind: "drop", objectId: act.objectId } },
            };
          case "pickup":
          case "drop":
          case "put":
            return {
              type: "visitor.mobility",
              payload: {
                action: {
                  kind: act.kind === "put" ? "placeInContainer" : act.kind,
                  objectId: act.objectId,
                },
              },
            };
        }
        return undefined;
      },
      performed(_sent, receipt) {
        const act = message(message(receipt.ruling)?.act);
        const result = receipt.fastening;
        if (
          (act?.kind === "fasten" || act?.kind === "unfasten" || act?.kind === "force") &&
          typeof act.target === "string" &&
          (result === "open" || result === "fastened" || result === "forced")
        )
          return { kind: act.kind, target: act.target };
        return undefined;
      },
      // Their words became writing on a thing, which goes when the thing is torn up or deleted.
      erasable: ({ ruling }) => message(message(ruling)?.act)?.kind === "write",
    },
  },
  answered({ value, events, plain }) {
    // The player's words became an act of the world's list, told beside what that act did.
    const act = message(value.ruling);
    if (act) return { ruling: act, text: `You ${act.reason}.` };
    const event = events.find(({ type }) => type === "visitor.referee");
    const ruling = message(message(event?.payload)?.outcome);
    if (!ruling) return undefined;
    const reason = plain(ruling.code, ruling.reason);
    return ruling.code
      ? { status: "refused", code: ruling.code, reason }
      : { ruling: { ...ruling, reason }, text: reason };
  },
};
