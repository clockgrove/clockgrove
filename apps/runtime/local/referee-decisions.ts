type ScriptedRuling = {
  /** Fetched before a shared world is given this ruling, so a test can act meanwhile. */
  readonly during?: string;
} & (
  | { readonly kind: string; readonly [key: string]: unknown }
  | { readonly refused: "referee-off" | "referee-budget" | "referee-unavailable" }
  | { readonly refused: "referee-unavailable"; readonly afterDispatch: true }
  | {
      readonly kind: "act";
      readonly act: Readonly<Record<string, unknown>>;
      /** What the act takes from the words, as each question's label; the first is `first`. */
      readonly answers?: Readonly<Record<string, string>>;
    }
);
export type RefereeScript = Readonly<Record<string, ScriptedRuling | readonly ScriptedRuling[]>>;
