import { decideVisitorAction } from "@clockgrove/kernel";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    moving: true;
  }
  interface LookFields {
    /** For a guest looker: the exits a move through would be accepted now, in exit order. */
    readonly enterable: readonly string[];
  }
}

export const movingLookFamily: LookFamily<"moving"> = {
  id: "moving",
  looks: [
    {
      order: 30,
      show({ view, state, guest, watching, sight: { policy, observer } }) {
        if (!guest) return {};
        // Darkness hides destinations, but a lit or remembered passage may still be usable.
        const enterable = (policy.spaces.find(({ id }) => id === view.spaceId)?.exits ?? [])
          .filter(
            ({ name }) =>
              !watching &&
              decideVisitorAction(
                policy,
                view.spaceId,
                { kind: "move", exit: name },
                { ...observer, state },
              ).ok,
          )
          .map(({ name }) => name);
        return { enterable };
      },
    },
  ],
};
