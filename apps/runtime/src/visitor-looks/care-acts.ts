import type { VisitorMap } from "@clockgrove/kernel";

/** Every answer to the harm question: a player may change theirs at any time. */
export const harmActs = ({ playerNeeds }: VisitorMap) =>
  playerNeeds?.harmSteps
    ? (["present", "including-away", "withdraw"] as const).map((choice) => ({
        kind: "harm-agreement" as const,
        choice,
      }))
    : [];
