import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    undoing: true;
  }
}

/** Going back is the journal's work, and takes no time: the kernel has no other rule for it. */
export const undoingFamily: VisitorFamily<"undoing"> = {
  id: "undoing",
  timeless: ["undo", "undo-save", "undo-replace", "undo-return", "undo-agree", "undo-decline"],
  lengths: {
    undo: 0,
    "undo-save": 0,
    "undo-replace": 0,
    "undo-return": 0,
    "undo-agree": 0,
    "undo-decline": 0,
  },
};
