declare module "../map.js" {
  interface VisitorEntity {
    readonly oneLessonPerRead?: boolean;
  }
  interface VisitorMap {
    readonly bodies?: readonly {
      readonly id: string;
      readonly needs?: readonly ("food" | "water")[];
      readonly mendedBy?: string;
      readonly tiredness?: NonNullable<VisitorMap["tiredness"]> | false;
    }[];
    /** What people here can know how to do ([people](../../../../domain/docs/people.md)). */
    readonly knowHow?: readonly {
      readonly id: string;
      readonly name: string;
      /** The uses only those who know it may do. */
      readonly opens: readonly { readonly use: string; readonly targetId: string }[];
      readonly readsScript?: string;
      readonly writingIn?: string;
      readonly readIn?: readonly string[];
      readonly teaching?: "shown" | "told";
      readonly workedOutBy?:
        | { readonly use: string; readonly targetId: string }
        | { readonly kind: "act"; readonly act: string }
        | { readonly kind: "sound-stopped" | "sound-returned"; readonly soundId: string };
    }[];
    /** Each act of work takes `restMs` of world time to rest from, and `limit` of them wear one out. */
    readonly tiredness?: {
      readonly limit: number;
      readonly restMs: number;
      readonly warm?: readonly string[];
      readonly easeOnEat?: boolean;
    };
  }
}
