declare module "../map.js" {
  interface VisitorSpace {
    readonly dark?: boolean;
    readonly lights?: readonly string[];
  }
  interface VisitorExit {
    readonly lit?: boolean;
  }
  interface VisitorEntity {
    readonly light?: boolean;
  }
}

export type {};
