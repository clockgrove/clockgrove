// package-export: *

/** Local simulator commands; no hosted runtime grant permits these actions. */
export const CONFRONTATION_COMMAND_DEFINITIONS = Object.freeze([
  { type: "confrontation.start", version: 1 },
  { type: "confrontation.act", version: 1 },
] as const);
