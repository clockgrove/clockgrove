import type { VisitorDeclaration } from "../declaration.js";
import { parseVisitorMobility, type VisitorMobility } from "../mobility-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    mobility: {
      policy: "mobility";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly mobility?: VisitorMobility;
  }
}

export const mobilityDeclaration: VisitorDeclaration<"mobility"> = {
  id: "mobility",
  policy: {
    mobility: {
      order: 140,
      read: (value, at, { spaceIds, entityIds }) =>
        parseVisitorMobility(value, at, spaceIds, entityIds),
    },
  },
};
