import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    waiting: true;
  }
  interface GuestLook {
    /** The looker's acts that wait for an earlier one, and what came of those that waited. */
    readonly acts?: readonly unknown[];
  }
}

export const waitingGuestFamily: GuestFamily<"waiting"> = {
  id: "waiting",
  commands: {
    "visitor.wait": {
      refreshReceipt: ({ waitingFor }) => Array.isArray(waitingFor) && waitingFor.length > 0,
    },
  },
  look: {
    fields: { acts: { order: 37, value: ({ acts }) => (Array.isArray(acts) ? acts : undefined) } },
  },
  answered: ({ value }) => {
    const feedback =
      typeof value.restReason === "string" ? { restReason: value.restReason } : undefined;
    if (Array.isArray(value.waitingFor))
      return {
        ...feedback,
        actText: "You agreed to wait for the other players.",
        waitingFor: value.waitingFor,
        simulationTime: value.simulationTime,
      };
    const choice =
      typeof value.allowSkip === "boolean"
        ? {
            allowSkip: value.allowSkip,
            actText: value.allowSkip
              ? "You agreed to skip ahead."
              : "You withdrew your agreement to skip ahead.",
          }
        : feedback;
    const waited = message(value.waited);
    if (waited === undefined) return choice;
    const roused = message(waited.roused);
    return {
      ...choice,
      ...(roused?.text != null ? { text: roused.text } : { actText: "You waited." }),
      simulationTime: waited.simulationTime,
      ...(roused && { roused: roused.text }),
    };
  },
};
