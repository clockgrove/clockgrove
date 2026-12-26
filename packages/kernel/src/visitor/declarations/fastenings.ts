import type { Fastening } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    readonly fastenings?: readonly Fastening[];
  }
}
