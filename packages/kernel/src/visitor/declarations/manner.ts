declare module "../map.js" {
  interface VisitorEntity {
    /** A character's own rules for what visitors offer it and ask of it. */
    readonly manner?: {
      readonly home?: string;
      readonly knew?: readonly { readonly question: string; readonly answer: string }[];
      readonly trusts?: readonly { readonly resident: string; readonly amount: number }[];
      readonly promise?: {
        readonly want: string;
        readonly ask: string;
        readonly kept: string;
        readonly unfasten?: string;
      };
      readonly wants?: readonly string[];
      readonly keeps?: readonly string[];
      readonly declines?: {
        readonly help: readonly import("../../together.js").HelpKind[];
        readonly line: string;
      };
      readonly heeds?: readonly AskedActKind[];
    };
  }
}

/** What a visitor may ask a character to do. */
// package-export
export type AskedActKind =
  | "go"
  | "take"
  | "drop"
  | "give"
  | "use"
  | "light"
  | "extinguish"
  | "teach"
  | import("../../together.js").HelpKind;
