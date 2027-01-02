export const uses = ["strike", "open", "pry", "consume"] as const;
const senses = ["listen", "touch", "light", "extinguish"] as const;
/** How a test of skill went, as the player's app reports it; `fair` is what the rules give without one. */
export const SKILL_RESULTS = ["good", "fair", "poor"] as const;
export type SkillResult = (typeof SKILL_RESULTS)[number];

export type GameFact =
  | { readonly kind: "sound-stopped" | "sound-returned"; readonly soundId: string }
  | { readonly kind: "sensed"; readonly sense: (typeof senses)[number] }
  | { readonly kind: "moved"; readonly spaceId: string }
  | { readonly kind: "put"; readonly objectId: string; readonly containerId: string }
  | { readonly kind: "pickup" | "drop"; readonly objectId: string }
  | { readonly kind: "use"; readonly use: (typeof uses)[number]; readonly targetId: string }
  /** A test of skill's result: earned only by the act the test covers, at that result. */
  | { readonly kind: "skill"; readonly test: string; readonly result: SkillResult };
