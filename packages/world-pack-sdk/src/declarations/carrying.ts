import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    carrying: {
      policy: "carrying";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /** What a body carries depends on its hands, its strength and the thing; absent leaves it out. */
    readonly carrying?: true;
  }
}

export const carryingDeclaration: VisitorDeclaration<"carrying"> = {
  id: "carrying",
  policy: {
    carrying: {
      order: 60,
      read(value, at) {
        if (value !== true) fail("INVALID_POLICY", at, "expected true; omit carrying otherwise");
        return true;
      },
    },
  },
};
