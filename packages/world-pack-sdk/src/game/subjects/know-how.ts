/** How a person came to know something. Nothing else gives know-how, a purchase included. */
export const knowHowCauses = ["taught", "read", "worked-out"] as const;
export type KnowHowCause = (typeof knowHowCauses)[number];
