import { withBrought } from "@clockgrove/application";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    bringing: true;
  }
}

export const bringingLookFamily: LookFamily<"bringing"> = {
  id: "bringing",
  acts: ({ installed: { policy } }) =>
    policy.bringing ? actsOf("bring", "play", "write", "tear", "reply") : [],
  // Brought things are seen like any other thing in the room or the visitor's hands.
  map: { order: 10, see: (map, { brought }) => withBrought(map, brought) },
};
