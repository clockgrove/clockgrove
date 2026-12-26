import type { ObjectUse } from "./uses.js";

declare module "../map.js" {
  interface VisitorMap {
    readonly stateConditions?: readonly {
      readonly entityId: string;
      readonly state: "picked-up" | "found" | "marked" | "broken" | "opened" | "consumed";
      readonly actions?: readonly (ObjectUse | "listen" | "touch" | "referee")[];
      readonly dark?: boolean;
      readonly soundId?: string;
      readonly reason: string;
    }[];
  }
}
