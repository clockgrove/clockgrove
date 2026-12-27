import type { z } from "zod";
import { footprints } from "../footprints.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    footprints: { state: "footprints"; command: "footprints" };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly footprints?: z.infer<typeof footprints>;
  }
}
export const footprintsSection: WorldSection<"footprints"> = {
  id: "footprints",
  state: {
    footprints: { check: (state) => validateOwnedPart(state.footprints, footprints.parse) },
  },
};
