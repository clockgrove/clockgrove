import type { VisitorDeclaration } from "../declaration.js";
import { flag } from "../validation/policy-fields.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    notebook: {
      policy: "notebook";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /** Each player has a notebook the world fills in: what they perceived, and who told them what. */
    readonly notebook?: boolean;
  }
}

export const notebookDeclaration: VisitorDeclaration<"notebook"> = {
  id: "notebook",
  policy: { notebook: { read: flag } },
};
