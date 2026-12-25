import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    undoing: true;
  }
}

/** Going back is the journal's work: the kernel has no rule for it. */
export const undoingFamily: VisitorFamily<"undoing"> = { id: "undoing" };
