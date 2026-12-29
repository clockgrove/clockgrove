export interface ResidentDecision {
  readonly id: string;
  readonly actorId: string;
  readonly spaceId: string;
  readonly when: { readonly kind: "enter" } | { readonly kind: "act"; readonly label: string };
  readonly model?: { readonly alias: string; readonly maxCostMicrousd: number };
  readonly choices: readonly {
    readonly id: string;
    readonly label: string;
    readonly cue?: "trust" | "doubt";
    readonly effect:
      | { readonly kind: "say"; readonly line: string }
      | { readonly kind: "quiet" }
      | { readonly kind: "go"; readonly exit: string };
  }[];
  readonly fallback: string;
}

declare module "../map.js" {
  interface VisitorMap {
    readonly residentDecisions?: readonly ResidentDecision[];
  }
}
