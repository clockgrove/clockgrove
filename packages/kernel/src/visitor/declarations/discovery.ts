declare module "../map.js" {
  interface VisitorEntity {
    readonly discoverBy?: "listen" | "touch";
    readonly group?: string;
  }
}

export type {};
