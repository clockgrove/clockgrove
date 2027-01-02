import type { HoldingDeclaration } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    /** What the pack deals out unseen ([private holdings](../../../../domain/docs/private-holdings.md)). */
    readonly holdings?: readonly HoldingDeclaration[];
  }
}
