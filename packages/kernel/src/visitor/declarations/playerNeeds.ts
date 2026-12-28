declare module "../map.js" {
  interface VisitorMap {
    readonly playerNeeds?: {
      readonly finalDeath?: boolean;
      readonly harmSteps?: {
        readonly blow?: number;
        readonly fall?: number;
        readonly collapse?: number;
        readonly deepWater?: number;
        readonly battles?: readonly { readonly gameId: string; readonly loss: number }[];
        readonly residents?: boolean;
      };
      readonly dangers?: readonly {
        readonly spaceId: string;
        readonly warnings: readonly { readonly afterMs: number; readonly text: string }[];
        readonly fatalAfterMs: number;
        readonly residents?: boolean;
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
