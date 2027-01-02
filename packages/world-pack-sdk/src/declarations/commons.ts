import { type CommonsPolicy, parseCommonsPolicy } from "../commons-policy.js";
import type { VisitorDeclaration } from "../declaration.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    commons: {
      policy: "commons";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly commons?: CommonsPolicy;
  }
}

export const commonsDeclaration: VisitorDeclaration<"commons"> = {
  id: "commons",
  policy: {
    commons: {
      order: 150,
      read: (value, at, { policy, entityIds }) =>
        parseCommonsPolicy(value, at, policy.spaces, policy.entrySpaceId, entityIds),
    },
  },
};
