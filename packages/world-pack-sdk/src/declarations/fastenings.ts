import type { Fastening } from "@clockgrove/domain";
import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
import { parseFastenings } from "../game/subjects/fastenings.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    fastenings: { policy: "fastenings" };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly fastenings?: readonly Fastening[];
  }
}
export const fasteningsDeclaration: VisitorDeclaration<"fastenings"> = {
  id: "fastenings",
  policy: {
    fastenings: {
      read(value, at, { policy }) {
        const list = parseFastenings(value, at, policy);
        for (const [i, item] of list.entries())
          if (item.word !== undefined)
            fail("INVALID_POLICY", `${at}[${i}].word`, "a living fastening opens by hand or key");
        return list;
      },
    },
  },
};
