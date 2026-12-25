import type { VisitorMobility } from "../possessions.js";

declare module "../map.js" {
  interface VisitorMap {
    readonly mobility?: VisitorMobility;
  }
}
