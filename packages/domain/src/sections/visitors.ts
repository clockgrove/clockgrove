import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { z } from "zod";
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
      thing: "recall" | "heldBy" | "burning";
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
    readonly recall?: {
      readonly home: SpaceId;
      readonly seen: readonly string[];
      readonly carrier?: WorldPersonaId;
    };
    /** It was lit and not put out since. */
    readonly burning?: true;
  }
}

const recallSchema = z.strictObject({
  home: z.string().min(1),
  seen: z.array(z.string().min(1)),
  carrier: z.string().min(1).optional(),
});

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
    recall: {
      check: (thing) => validateOwnedPart(thing.recall, recallSchema.parse),
      kept: () => true,
    },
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
