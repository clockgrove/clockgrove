import { canOfferMove, visitorInventory } from "@clockgrove/kernel";
import { livingLook } from "../../visitor-look.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    moving: true;
  }
  interface LookFields {
    /** The exits a move through would be accepted now, in exit order. */
    readonly enterable: readonly string[];
  }
}

export const movingLookFamily: LookFamily<"moving"> = {
  id: "moving",
  looks: [
    {
      order: 30,
      playOnly: true,
      show(look) {
        const {
          view,
          state,
          watching,
          sight: { policy, observer, possessions },
        } = look;
        const walker = { ...observer, state, possessions };
        const inventory = visitorInventory(possessions, observer.personaId);
        // Darkness hides destinations, but a lit or remembered passage may still be usable.
        const enterable = livingLook(look)
          .ways.filter(
            ({ name }) =>
              !watching &&
              canOfferMove(policy, view.spaceId, name, walker, inventory),
          )
          .map(({ name }) => name);
        return { enterable };
      },
    },
  ],
};
