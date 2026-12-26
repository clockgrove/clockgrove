import { type CommonsState, validateCommonsState } from "../commons.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    commons: {
      state: "commons";
      command: "commons";
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    /** Visitor commons facts applied so far; absent until the first fact. */
    readonly commons?: CommonsState;
  }
}

const validateStateCommons = (value: unknown) => validateCommonsState(value, "state.commons");

export const commonsSection: WorldSection<"commons"> = {
  id: "commons",
  state: {
    commons: {
      order: 90,
      check: (state) => validateOwnedPart(state.commons, validateStateCommons),
      change(before, next) {
        if (next.commons !== before.commons) validateOwnedPart(next.commons, validateStateCommons);
      },
    },
  },
};
