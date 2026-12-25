import { DomainValidationError } from "../actor-process.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";
import {
  type Holder,
  holderSchema,
  type VisitorBody,
  validateVisitorBody,
  validateVisitorOrder,
} from "../visitor-body.js";

declare module "../section.js" {
  interface WorldSections {
    visitors: {
      state: "visitors";
      thing: "heldBy" | "burning";
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    /** Every visitor who joined, in the order of `visitorKey`; absent until the first one does. */
    readonly visitors?: readonly VisitorBody[];
  }
  interface WorldEntity {
    /** Who holds it. Only the outermost of what is carried has a holder; what is inside has none. */
    readonly heldBy?: Holder;
    /** It was lit and not put out since. */
    readonly burning?: true;
  }
}

export const visitorsSection: WorldSection<"visitors"> = {
  id: "visitors",
  state: {
    visitors: {
      order: 100,
      check(state) {
        for (const body of state.visitors!) validateOwnedPart(body, validateVisitorBody);
        validateOwnedPart(state.visitors!, validateVisitorOrder);
      },
    },
  },
  thing: {
    heldBy: {
      check: (thing) => validateOwnedPart(thing.heldBy, holderSchema.parse),
      kept: () => true,
    },
    burning: {
      check(thing) {
        if (thing.burning !== true)
          throw new DomainValidationError("entity.burning", "must be true or absent");
      },
      kept: () => true,
    },
  },
};
