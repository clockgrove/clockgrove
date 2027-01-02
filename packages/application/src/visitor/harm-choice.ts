import { actionOf } from "./reading.js";

/** A player's own choice is outside the game's turns and cannot be ordered for later. */
export function isHarmChoice({ type, payload }: { type: string; payload: unknown }) {
  return type === "visitor.care" && actionOf(payload)?.kind === "harm-agreement";
}
