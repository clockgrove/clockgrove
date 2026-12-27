import type { VisitorDeclaration } from "../declaration.js";
import { type KnowHow, parseKnowHow, parseTiredness, type Tiredness } from "../people-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    people: {
      policy: "knowHow" | "tiredness";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /** What people here can know how to do, and which uses need it. */
    readonly knowHow?: readonly KnowHow[];
    /** How work tires people; absent, nobody tires. */
    readonly tiredness?: Tiredness;
  }
}

export const peopleDeclaration: VisitorDeclaration<"people"> = {
  id: "people",
  policy: {
    knowHow: { order: 162, read: (value, at, { entityIds }) => parseKnowHow(value, at, entityIds) },
    tiredness: {
      order: 164,
      read: (value, at, { spaceIds }) => parseTiredness(value, at, spaceIds),
    },
  },
};
