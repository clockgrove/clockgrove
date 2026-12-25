declare module "../map.js" {
  interface VisitorEntity {
    /** A character's own rules for what visitors offer it and ask of it. */
    readonly manner?: {
      readonly wants?: readonly string[];
      readonly keeps?: readonly string[];
      readonly heeds?: readonly AskedActKind[];
    };
  }
}

/** What a visitor may ask a character to do. */
// package-export
export type AskedActKind = "go" | "take" | "drop" | "give" | "use" | "teach" | "lift";
