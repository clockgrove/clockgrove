import type { VisitorDeclaration } from "../declaration.js";
import { fail, readTogether } from "../errors.js";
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
        return readTogether<Record<"name" | "masthead", string>>((attempt, report) => {
          const raw = exact(value, ["name", "masthead"], [], at, "INVALID_POLICY", report);
          const line = (key: "name" | "masthead", most: number) =>
            attempt(() => {
              const words = text(raw[key], `${at}.${key}`, "INVALID_POLICY");
              if (words.length > most)
                fail("INVALID_POLICY", `${at}.${key}`, `expected at most ${most} characters`);
              return words;
            });
          return { name: line("name", 80), masthead: line("masthead", 200) };
        });
      },
    },
  },
};
