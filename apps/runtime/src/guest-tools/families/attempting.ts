import { attemptEnvelope } from "../../attempt-envelope.js";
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
      keyEnvelope: attemptEnvelope,
      underlying(_sent, receipt) {
        const act = message(message(receipt.ruling)?.act);
        if (!act) return;
        switch (act.kind) {
          case "talk": {
            const talked = message(receipt.talked);
            if (receipt.spoken === undefined || message(talked?.answer)?.said === null) return;
            return {
              type: "visitor.say",
              payload: { text: receipt.spoken, resident: message(talked?.resident)?.name },
            };
          }
          case "say":
          case "emote":
          case "whisper":
            if (receipt.spoken === undefined) return;
            return { type: `visitor.${act.kind}`, payload: { text: receipt.spoken, to: act.to } };
          case "move":
            return { type: "visitor.move", payload: act };
          case "fasten":
          case "unfasten":
          case "force":
          case "brace":
          case "bar":
            return { type: `visitor.${act.kind}`, payload: act };
          case "light":
          case "extinguish":
            return { type: "visitor.sense", payload: { action: act } };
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
      // Their words became writing on a thing, which goes when the thing is torn up or deleted.
      erasable: ({ ruling }) => message(message(ruling)?.act)?.kind === "write",
    },
  },
  answered({ value, events, plain }) {
    // The player's words became an act of the world's list, told beside what that act did.
    const act = message(value.ruling);
    if (act) return { ruling: act };
    const event = events.find(({ type }) => type === "visitor.referee");
    const ruling = message(message(event?.payload)?.outcome);
    if (!ruling) return undefined;
    const reason = plain(ruling.code, ruling.reason);
    return ruling.code
      ? { status: "refused", code: ruling.code, reason }
      : { ruling: { ...ruling, reason }, text: reason };
  },
};
