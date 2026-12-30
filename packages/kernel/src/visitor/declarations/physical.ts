import type { StructurePart } from "@clockgrove/domain";

declare module "../map.js" {
  interface VisitorMap {
    readonly fire?: true;
    readonly harm?: true;
    readonly structure?: readonly StructurePart[];
  }
}
