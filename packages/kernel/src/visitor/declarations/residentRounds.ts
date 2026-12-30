export interface ResidentRound {
  readonly actorId: string;
  readonly startSpaceId: string;
  readonly intervalMs: number;
  readonly repeat?: boolean;
  readonly learnFromDrops?: boolean;
  readonly attendAtConfidence?: number;
  readonly steps: readonly (
    | { readonly kind: "inspect" }
    | { readonly kind: "go"; readonly exit: string }
    | { readonly kind: "take" | "drop"; readonly objectId: string }
    | { readonly kind: "strike"; readonly objectId: string; readonly targetId?: string }
    | { readonly kind: "give"; readonly objectId: string; readonly recipientId: string }
    | { readonly kind: "swap"; readonly objectId: string; readonly leaveId: string }
  )[];
}
declare module "../map.js" {
  interface VisitorMap {
    readonly residentRounds?: readonly ResidentRound[];
  }
}
