declare module "../map.js" {
  interface VisitorMap {
    readonly playerNeeds?: {
      readonly clothing?: readonly string[];
      readonly diagnosis?: string;
    };
  }
}

export {};
