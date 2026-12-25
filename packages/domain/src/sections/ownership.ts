import { BY_ATTRIBUTION, declare } from "../events/declaration.js";
import {
  applyOwnershipConsent,
  applyOwnershipPass,
  type Ownership,
  type OwnershipEventData,
  type OwnershipPolicy,
  ownershipSchema,
  validateOwnershipPolicy,
} from "../ownership.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    ownership: {
      policy: "ownership";
      thing: "ownership";
      events: OwnershipEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional: whose things are whose before anyone acts ([ownership](../../docs/ownership.md)). */
    readonly ownership?: OwnershipPolicy;
  }
  interface WorldEntity {
    /** Whose it is, once an act said; before that the pack says ([ownership](../../docs/ownership.md)). */
    readonly ownership?: Ownership;
  }
}

const reduce: SectionReducer<"ownership"> = (_state, event, advanced) => {
  switch (event.type) {
    case "ownership.passed":
      return applyOwnershipPass(advanced, event.payload);
    case "ownership.allowed":
      return applyOwnershipConsent(advanced, event.payload);
  }
};

export const ownershipSection: WorldSection<"ownership"> = {
  id: "ownership",
  policy: {
    ownership: {
      order: 35,
      check: (policy) => validateOwnershipPolicy(policy.ownership),
      decode: (value) => value as OwnershipPolicy,
    },
  },
  thing: {
    ownership: {
      check: (thing) => validateOwnedPart(thing.ownership, ownershipSchema.parse),
      kept: () => true,
    },
  },
  events: {
    "ownership.passed": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
    "ownership.allowed": declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
  },
  reduce,
};
