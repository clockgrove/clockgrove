import type { StandingSound } from "../../standing-sounds.js";

declare module "../map.js" {
  interface VisitorMap {
    readonly standingSounds?: readonly StandingSound[];
  }
}
