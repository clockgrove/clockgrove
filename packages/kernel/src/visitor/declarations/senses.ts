import type { FactSense } from "../plain-facts.js";

declare module "../map.js" {
  interface VisitorMap {
    /**
     * The senses its visitors' bodies have, when they lack any. Without sight a look names what is
     * there and describes none of it.
     */
    readonly bodySenses?: readonly (FactSense | "taste")[];
  }
}
