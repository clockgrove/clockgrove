import { type HoldFor, validateHolds } from "../holding-for.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    holdingFor: { state: "holdsFor"; command: "holdsFor" };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly holdsFor?: readonly HoldFor[];
  }
}
export const holdingForSection: WorldSection<"holdingFor"> = {
  id: "holdingFor",
  state: {
    holdsFor: { ends: true, check: (state) => validateOwnedPart(state.holdsFor!, validateHolds) },
  },
};
