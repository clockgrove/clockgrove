import type { GuestFamily } from "../family.js";
import { message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    waiting: true;
  }
}

export const waitingGuestFamily: GuestFamily<"waiting"> = {
  id: "waiting",
  answered: ({ value }) => {
    const waited = message(value.waited);
    if (waited === undefined) return undefined;
    const roused = message(waited.roused);
    return {
      simulationTime: waited.simulationTime,
      ...(roused && { roused: roused.text }),
    };
  },
};
