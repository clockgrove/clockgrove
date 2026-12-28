import type { ObjectUse } from "./uses.js";

declare module "../map.js" {
  interface VisitorExit {
    readonly requires?: {
      readonly entityId: string;
      readonly state: "held" | "burning" | "opened";
      readonly reason: string;
    };
  }
  interface VisitorMap {
    readonly stateConditions?: readonly {
      readonly entityId: string;
      readonly state: "picked-up" | "found" | "marked" | "broken" | "opened" | "consumed";
      readonly actions?: readonly (
        | ObjectUse
        | "listen"
        | "touch"
        | "smell"
        | "taste"
        | "referee"
      )[];
      readonly dark?: boolean;
      readonly soundId?: string;
      readonly reason: string;
    }[];
  }
}
