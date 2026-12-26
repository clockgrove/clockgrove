declare module "../map.js" {
  interface VisitorEntity {
    readonly pursuitMs?: number;
    readonly cover?: "in" | "behind";
    readonly smell?: boolean;
  }
}

export type {};
