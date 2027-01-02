import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    opening: {
      policy: "opening" | "title" | "description";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly opening?: string;
    readonly title?: string;
    readonly description?: string;
  }
}

function publicText(value: unknown, at: string) {
  const copy = text(value, at, "INVALID_POLICY");
  // The scene protocol's 512-character cap on spoken text.
  if (copy.length > 512) fail("INVALID_POLICY", at, "expected at most 512 characters");
  return copy;
}

export const openingDeclaration: VisitorDeclaration<"opening"> = {
  id: "opening",
  policy: {
    title: { order: -32, read: publicText },
    description: { order: -31, read: publicText },
    opening: { order: -30, read: publicText },
  },
};
