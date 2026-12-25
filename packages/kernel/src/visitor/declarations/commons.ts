import type { CommonsPolicy } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    readonly commons?: CommonsPolicy;
  }
}
