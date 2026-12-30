/**
 * The visitor command and event types that more than one family of act records or reads. A type only
 * one family uses is that family's own (docs: packages/kernel/docs/visitor-families.md).
 */
export const VISITOR_SENSE = "visitor.sense";
export const VISITOR_HEARING = "visitor.hearing";
/** What became of pieces held unseen: private evidence, like a sense. */
export const VISITOR_HOLDING = "visitor.holding";
export const VISITOR_MOBILITY = "visitor.mobility";
export const VISITOR_USE = "visitor.use";
export const VISITOR_COMMONS = "visitor.commons";
export const VISITOR_TRANSITION = "VisitorTransition";
/** A stay that ended for good while its player stood nowhere in the place. */
export const VISITOR_ENDED = "visitor.ended";
export const VISITOR_LEAVE = "visitor.leave";
export const VISITOR_SPEECH = "VisitorSpeech";
export const VISITOR_DECISION = "visitor.decision";
