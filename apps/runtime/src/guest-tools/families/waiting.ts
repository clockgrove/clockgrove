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
  look: {
    fields: { acts: { order: 37, value: ({ acts }) => (Array.isArray(acts) ? acts : undefined) } },
  },
  answered: ({ value }) => {
    if (Array.isArray(value.waitingFor))
      return { waitingFor: value.waitingFor, simulationTime: value.simulationTime };
    const choice =
      typeof value.allowSkip === "boolean" ? { allowSkip: value.allowSkip } : undefined;
    const waited = message(value.waited);
    if (waited === undefined) return choice;
    const roused = message(waited.roused);
    return {
      ...choice,
      simulationTime: waited.simulationTime,
      ...(roused && { roused: roused.text }),
    };
  },
};
