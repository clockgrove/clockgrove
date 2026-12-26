import type { WorldBehaviorPolicy } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    /** The currency players may post prices in. */
    readonly stallMoney?: NonNullable<WorldBehaviorPolicy["shops"]>["money"];
  }
}
