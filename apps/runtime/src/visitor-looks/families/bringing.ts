import { type MediaSearchView, withBrought } from "@clockgrove/application";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookReads {
    mediaSearchView(): Promise<MediaSearchView | null>;
  }
  interface LookFamilies {
    bringing: true;
  }
}

export const bringingLookFamily: LookFamily<"bringing"> = {
  id: "bringing",
  reads: {
    mediaSearchView: async ({ state, sight }) => {
      const { policy, anchor, observer, possessions } = sight;
      if (!anchor || !policy.bringing || policy.bringing.level === "off") return null;
      return {
        policy,
        room: anchor,
        visitor: observer,
        current: { state, possessions },
        searchEveryRoom: policy.bringing.search === "world",
      };
    },
  },
  // Brought things are seen like any other thing in the room or the visitor's hands.
  map: { order: 10, see: (map, { brought }) => withBrought(map, brought) },
};
