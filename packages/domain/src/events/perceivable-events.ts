// package-export: *

/** Semantic event types (version 1) the audience resolver knows how to place in space. */
export const PERCEIVABLE_EVENT_TYPES = Object.freeze([
  "belief.acted",
  "containment.put",
  "containment.removed",
  "containment.transferred",
  "movement.completed",
  "claim.lapsed",
  "lifecycle.died",
  "movement.interrupted",
  "movement.region-entered",
  "movement.region-exited",
  "movement.replanned",
  "movement.started",
  "object.created",
  "object.retired",
  "resource.consumed",
  "resource.offered",
  "resource.transferred",
  "amount.divided",
  "amount.joined",
  "amount.made",
  "confrontation.resolved",
  "social.told",
  "social.taught",
  "social.demonstrated",
  "social.lead-offered",
  "character.turned",
  "character.called",
  "character.left",
  "character.arrived",
  "visitor.use",
  "visitor.media",
  "visitor.mobility",
  "visitor.commons",
] as const);

/** What a rule may have a character perceive: those events, and a visitor's words and sounds. */
export const PERCEPTION_RULE_EVENT_TYPES = Object.freeze([
  ...PERCEIVABLE_EVENT_TYPES,
  "visitor.sound",
  "VisitorSpeech",
] as const);
