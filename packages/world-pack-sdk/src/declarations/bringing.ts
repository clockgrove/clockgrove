import type { BringingPolicy } from "@clockgrove/contracts";
import { parseBringing } from "../bringing-policy.js";
import type { VisitorDeclaration } from "../declaration.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    bringing: {
      policy: "bringing";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /** What visitors may bring in as photographs and recordings; absent, visitors bring nothing. */
    readonly bringing?: BringingPolicy;
  }
}

export const bringingDeclaration: VisitorDeclaration<"bringing"> = {
  id: "bringing",
  policy: { bringing: { order: 110, read: (value, _at, { path }) => parseBringing(value, path) } },
};
