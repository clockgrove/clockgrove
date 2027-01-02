import type { VisitorDeclaration } from "../declaration.js";
import { validatePhrase } from "../perception-description.js";
import { list, unique } from "../validation/policy-fields.js";
import { exact, text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    phrasing: {
      policy: "eventPhrasing";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly eventPhrasing?: readonly { readonly type: string; readonly text: string }[];
  }
}

export const phrasingDeclaration: VisitorDeclaration<"phrasing"> = {
  id: "phrasing",
  policy: {
    eventPhrasing: {
      order: 30,
      read(value, path) {
        const types = new Set<string>();
        return list(value, path).map((raw, i) => {
          const at = `${path}[${i}]`;
          const phrase = exact(raw, ["type", "text"], [], at, "INVALID_POLICY");
          const type = unique(phrase.type, `${at}.type`, types);
          const wording = text(phrase.text, `${at}.text`, "INVALID_POLICY");
          validatePhrase(wording, `${at}.text`);
          return { type, text: wording };
        });
      },
    },
  },
};
