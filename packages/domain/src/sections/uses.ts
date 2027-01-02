import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";
import { type UseCondition, useConditionSchema } from "../use-condition.js";

declare module "../section.js" {
  interface WorldSections {
    uses: {
      thing: "useCondition";
    };
  }
}
declare module "../world.js" {
  interface WorldEntity {
    readonly useCondition?: UseCondition;
  }
}

export const usesSection: WorldSection<"uses"> = {
  id: "uses",
  thing: {
    useCondition: {
      check: (thing) => validateOwnedPart(thing.useCondition, useConditionSchema.parse),
      kept: () => true,
      decode: (value) => useConditionSchema.parse(value),
    },
  },
};
