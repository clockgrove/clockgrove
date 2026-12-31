import type { VisitorDeclaration } from "../declaration.js";
import { fail, forEachEntry, knownIds, readEach, unreadIn } from "../errors.js";
import { type KnowHow, parseKnowHow, parseTiredness, type Tiredness } from "../people-policy.js";
import { flag, list, unique } from "../validation/policy-fields.js";
import { exact } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    people: {
      entity: "oneLessonPerRead";
      policy: "bodies" | "knowHow" | "tiredness";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorEntity {
    readonly oneLessonPerRead?: boolean;
  }
  interface VisitorPolicy {
    readonly bodies?: readonly {
      readonly id: string;
      readonly needs?: boolean;
      readonly tiredness?: Tiredness | false;
    }[];
    /** What people here can know how to do, and which uses need it. */
    readonly knowHow?: readonly KnowHow[];
    /** How work tires people by default. */
    readonly tiredness?: Tiredness;
  }
}

export const peopleDeclaration: VisitorDeclaration<"people"> = {
  id: "people",
  entity: { oneLessonPerRead: { read: flag } },
  agrees: {
    order: 1001,
    check({ path, policy, report }) {
      if (policy.playerNeeds || unreadIn(policy).has("playerNeeds")) return;
      forEachEntry(policy.bodies, ({ needs }, i) => {
        if (needs) report("INVALID_POLICY", `${path}.bodies[${i}].needs`, "expected playerNeeds");
      });
    },
  },
  policy: {
    bodies: {
      order: 163,
      read(value, path, { spaceIds }) {
        const bodies = list(value, path);
        if (!bodies.length) fail("INVALID_POLICY", path, "expected a default body");
        const seen = new Set<string>();
        return readEach(bodies, (item, i) => {
          const at = `${path}[${i}]`;
          const row = exact(item, ["id"], ["needs", "tiredness"], at, "INVALID_POLICY");
          return {
            id: unique(row.id, at + ".id", seen),
            ...(row.needs !== undefined && { needs: flag(row.needs, at + ".needs") }),
            ...(row.tiredness !== undefined && {
              tiredness:
                row.tiredness === false
                  ? (false as const)
                  : parseTiredness(row.tiredness, at + ".tiredness", spaceIds),
            }),
          };
        });
      },
    },
    knowHow: {
      order: 162,
      read: (value, at, { entityIds, policy, report }) =>
        parseKnowHow(
          value,
          at,
          entityIds,
          knownIds(policy, "standingSounds", policy.standingSounds),
          report,
          policy.uses,
        ),
    },
    tiredness: {
      order: 164,
      read: (value, at, { spaceIds }) => parseTiredness(value, at, spaceIds),
    },
  },
};
