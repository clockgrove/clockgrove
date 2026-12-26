import { type MediaSearchView, withBrought } from "@clockgrove/application";
import { actsOf, type LookFamily } from "../family.js";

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
  acts({ installed: { policy } }) {
    // The author's own photos and recordings are played and torn whether or not visitors bring any.
    const found = policy.entities.some(({ media }) => media !== undefined);
    return [
      ...(policy.bringing ? actsOf("bring", "write", "reply") : []),
      ...(policy.bringing || found ? actsOf("play", "tear") : []),
    ];
  },
  // Brought things are seen like any other thing in the room or the visitor's hands.
  map: { order: 10, see: (map, { brought }) => withBrought(map, brought) },
};
