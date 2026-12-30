import type { Fastening } from "@clockgrove/domain";
import type { VisitorDeclaration } from "../declaration.js";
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
      read(value, at, { policy, report }) {
        return parseFastenings(value, at, policy, "living", report);
      },
    },
  },
};
