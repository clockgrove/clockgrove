import type { ObjectUse } from "./uses.js";

declare module "../map.js" {
  interface VisitorMap {
    /** What people here can know how to do ([people](../../../../domain/docs/people.md)). */
    readonly knowHow?: readonly {
      readonly id: string;
      readonly name: string;
      /** The uses only those who know it may do. */
      readonly opens: readonly { readonly use: ObjectUse; readonly targetId: string }[];
      readonly readIn?: readonly string[];
      readonly workedOutBy?: { readonly use: ObjectUse; readonly targetId: string };
    }[];
    /** Each act of work takes `restMs` of world time to rest from, and `limit` of them wear one out. */
    readonly tiredness?: { readonly limit: number; readonly restMs: number };
  }
}
