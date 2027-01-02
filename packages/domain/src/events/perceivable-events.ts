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
  "place.arrived",
  "place.returned",
  "lift.raised",
  "lift.carried",
  "lift.set-down",
  "way.released",
  "order.told",
  // Only of a thing taken up: a carrier who finds nothing does nothing to be seen.
  "order.tried",
  "resident.took",
  "resident.dropped",
  "resident.gave",
  "shop.paid",
  "structure.damaged",
  "visitor.fastening",
  "visitor.use",
  "visitor.media",
  "visitor.mobility",
  "visitor.commons",
] as const);

/** What a rule may have a character perceive: those events, and a visitor's words, sounds and close looks. */
export const PERCEPTION_RULE_EVENT_TYPES = Object.freeze([
  ...PERCEIVABLE_EVENT_TYPES,
  "visitor.examined",
  "visitor.sound",
  "VisitorSpeech",
] as const);

/**
 * What a visitor can be seen to do with a thing, as a rule tells one act from another: the three deeds
 * done with things, and handling one that is nobody's or already the visitor's to handle.
 */
export const PERCEIVED_ACTS = Object.freeze([
  "gave",
  "took",
  "returned",
  "picked-up",
  "put-down",
  "put-away",
  "claimed",
] as const);
export type PerceivedAct = (typeof PERCEIVED_ACTS)[number];

/** The events that say which of those acts a visitor did. */
export const PERCEIVED_ACT_EVENT_TYPES: readonly string[] = Object.freeze([
  "visitor.commons",
  "visitor.mobility",
  "visitor.use",
]);
