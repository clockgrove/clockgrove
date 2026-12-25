import type { GuestFamily } from "../family.js";

declare module "../family.js" {
  interface GuestFamilies {
    bringing: true;
  }
}

export const bringingGuestFamily: GuestFamily<"bringing"> = {
  id: "bringing",
  erased: { brought: "What was shown or played here can't be read any more." },
  answered({ value, events }) {
    const played = events.find(({ type }) => type === "visitor.media");
    return {
      ...(typeof value.brought === "string" && { thingId: value.brought }),
      ...(played && { eventId: played.eventId }),
    };
  },
};
