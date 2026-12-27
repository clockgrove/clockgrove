import { decideVisitorAction } from "@clockgrove/kernel";
import { livingLook } from "../../visitor-look.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    moving: true;
  }
  interface LookFields {
    /** For a guest looker: ways to try in exit order. Darkness hides whether a way is held. */
    readonly enterable: readonly string[];
  }
}

export const movingLookFamily: LookFamily<"moving"> = {
  id: "moving",
  looks: [
    {
      order: 30,
      show(look) {
        const {
          view,
          state,
          guest,
          watching,
          sight: { policy, observer },
        } = look;
        if (!guest) return {};
        // Darkness hides destinations, but a lit or remembered passage may still be usable.
        const { ways, lighting } = livingLook(look);
        const enterable = ways
          .filter(
            ({ name }) =>
              !watching &&
              (lighting.light === "dark" ||
                decideVisitorAction(
                  policy,
                  view.spaceId,
                  { kind: "move", exit: name },
                  { ...observer, state },
                ).ok),
          )
          .map(({ name }) => name);
        return { enterable };
      },
    },
  ],
};
