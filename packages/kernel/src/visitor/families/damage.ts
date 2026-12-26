import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    damage: true;
  }
}
// Hits and mends use the duration of a tool use.
export const damageFamily: VisitorFamily<"damage"> = { id: "damage", lengths: {} };
