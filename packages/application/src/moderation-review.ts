/**
 * Break-glass review of a moderation case (issue 270): a reviewer's grant on one open case lasts
 * this long. The same hour is set by `clockgrove.open_moderation_case_grant`.
 */
export const MODERATION_REVIEW_GRANT_SECONDS = 3600;
/** Messages before the flagged one a grant reads until a second reviewer approves a widening. */
export const MODERATION_REVIEW_EARLIER_MESSAGES = 3;
/** The most earlier messages a widening may ask for (`moderation_case_widenings`). */
export const MODERATION_REVIEW_MAX_EARLIER_MESSAGES = 20;

/** One message of a case's bounded exchange: earlier messages, the flagged one, the actor reply. */
export interface ModerationExchangeMessage {
  readonly sequence: number;
  readonly role: "caretaker" | "actor";
  readonly messageId: string;
  readonly text: string;
  /** The participant message the case names. */
  readonly flagged: boolean;
}

export const MODERATION_REVIEW_ACTIONS = [
  "grant",
  "read",
  "reviewed",
  "widen_request",
  "widen_approve",
  "label",
  // The operator's retention actions (moderation-retention.ts): dismissal and legal holds.
  "dismiss",
  "hold",
  "release",
] as const;
export type ModerationReviewAction = (typeof MODERATION_REVIEW_ACTIONS)[number];

/** One append-only, contentless audit row of a review action. */
export interface ModerationReviewAuditEntry {
  readonly auditId: string;
  readonly worldId: string;
  readonly caseId: string;
  readonly principalId: string;
  readonly action: ModerationReviewAction;
  readonly grantId: string | null;
  readonly wideningId: string | null;
  /** Messages a read returned; null for any other action. */
  readonly messageCount: number | null;
  readonly recordedAt: string;
}

/** Any refused review action (SQLSTATE `CG062`): the reviewer learns no more than that. */
export class ModerationReviewRefusedError extends Error {
  constructor() {
    super("moderation review refused");
  }
}

/**
 * A reviewer's eval label on one judgement case, stored only where its world's owner opted in
 * (`moderation_eval_label_settings`, off by default). Contentless: the stored judgement's input
 * hash, never its text.
 */
export interface ModerationEvalLabel {
  readonly labelId: string;
  readonly worldId: string;
  readonly caseId: string;
  readonly inputSha256: string;
  readonly disposition: "allow" | "flag" | "block";
  readonly injection: boolean;
  readonly labelledBy: string;
  readonly labelledAt: string;
}
