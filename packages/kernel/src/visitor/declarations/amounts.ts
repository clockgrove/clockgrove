import type { AmountsPolicy } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    /** The kinds of the world's behaviour policy that come in amounts (`withAmounts`). */
    readonly amounts?: AmountsPolicy;
  }
}
