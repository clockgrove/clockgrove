import type { GameDeclaration } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    /** The games the pack declares ([games](../../../../domain/docs/games.md)). */
    readonly games?: readonly GameDeclaration[];
  }
}
