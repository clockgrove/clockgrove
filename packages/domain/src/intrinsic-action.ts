import { isBeliefAct } from "./belief-acts.js";

/** Names whose physical or belief effects cannot be replaced by pack activities. */
export function isIntrinsicAction(kind: string): boolean {
  return (
    isBeliefAct(kind) ||
    ["confront", "stay", "rest", "seek-food", "seek-water", "seek-shelter"].includes(kind)
  );
}
