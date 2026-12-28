declare module "../map.js" {
  interface VisitorMap {
    /** Per-look overrides for public IDs that would name several things. */
    readonly handles?: ReadonlyMap<string, string>;
  }
  interface VisitorEntity {
    readonly discoverBy?: "listen" | "touch" | "smell" | "taste";
    readonly group?: string;
  }
}

export type {};
