declare module "../map.js" {
  interface VisitorMap {
    readonly playerNeeds?: {
      readonly dangers?: readonly {
        readonly spaceId: string;
        readonly warnings: readonly { readonly afterMs: number; readonly text: string }[];
        readonly fatalAfterMs: number;
      }[];
      readonly setback?: {
        readonly wakeSpaceId: string;
        readonly drop: "all" | readonly string[];
        readonly extinguish: boolean;
        readonly healthCost: number;
      };
      readonly clothing?: readonly string[];
      readonly diagnosis?: string;
    };
  }
}

export {};
