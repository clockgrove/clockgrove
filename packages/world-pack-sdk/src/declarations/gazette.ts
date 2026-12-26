import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { exact, text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    gazette: {
      policy: "gazette";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    /** The world's paper: its name and masthead line, for the guest `gazette` edition. */
    readonly gazette?: { readonly name: string; readonly masthead: string };
  }
}

export const gazetteDeclaration: VisitorDeclaration<"gazette"> = {
  id: "gazette",
  policy: {
    gazette: {
      order: -20,
      read(value, at) {
        const raw = exact(value, ["name", "masthead"], [], at, "INVALID_POLICY");
        const name = text(raw.name, `${at}.name`, "INVALID_POLICY");
        if (name.length > 80)
          fail("INVALID_POLICY", `${at}.name`, "expected at most 80 characters");
        const masthead = text(raw.masthead, `${at}.masthead`, "INVALID_POLICY");
        if (masthead.length > 200)
          fail("INVALID_POLICY", `${at}.masthead`, "expected at most 200 characters");
        return { name, masthead };
      },
    },
  },
};
