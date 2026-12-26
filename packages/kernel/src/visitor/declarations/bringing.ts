import type { BringingPolicy } from "@clockgrove/contracts";

declare module "../map.js" {
  interface VisitorMap {
    /** What visitors may bring into the world, from the pack's visitor policy. */
    readonly bringing?: BringingPolicy;
  }
}
