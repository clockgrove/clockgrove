import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    opening: {
      policy: "opening";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly opening?: string;
  }
}

export const openingDeclaration: VisitorDeclaration<"opening"> = {
  id: "opening",
  policy: {
    opening: {
      order: -30,
      read(value, at) {
        const opening = text(value, at, "INVALID_POLICY");
        // The scene protocol's 512-character cap on spoken text.
        if (opening.length > 512) fail("INVALID_POLICY", at, "expected at most 512 characters");
        return opening;
      },
    },
  },
};
