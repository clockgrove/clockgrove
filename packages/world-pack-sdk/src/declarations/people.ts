import type { VisitorDeclaration } from "../declaration.js";
import { type KnowHow, parseKnowHow, parseTiredness, type Tiredness } from "../people-policy.js";
import { flag } from "../validation/policy-fields.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    people: {
      entity: "oneLessonPerRead";
      policy: "knowHow" | "tiredness";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorEntity {
    readonly oneLessonPerRead?: boolean;
  }
  interface VisitorPolicy {
    /** What people here can know how to do, and which uses need it. */
    readonly knowHow?: readonly KnowHow[];
    /** How work tires people; absent, nobody tires. */
    readonly tiredness?: Tiredness;
  }
}

export const peopleDeclaration: VisitorDeclaration<"people"> = {
  id: "people",
  entity: { oneLessonPerRead: { read: flag } },
  policy: {
    knowHow: {
      order: 162,
      read: (value, at, { entityIds, policy }) =>
        parseKnowHow(
          value,
          at,
          entityIds,
          new Set(policy.standingSounds?.map((sound) => sound.id)),
        ),
    },
    tiredness: {
      order: 164,
      read: (value, at, { spaceIds }) => parseTiredness(value, at, spaceIds),
    },
  },
};
