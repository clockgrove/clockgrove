/** Fixed lengths shared by visitor families and pack readers given only configurable acts. */
// package-export
export const FIXED_ACT_LENGTHS = {
  holding: { lay: 0, "draw-card": 0, pass: 0, "play-piece": 0 },
  sensing: { listen: 0, touch: 0, smell: 0, taste: 0 },
  speech: { say: 0, emote: 0, whisper: 0, answer: 0 },
  tending: { show: 0 },
} as const;
