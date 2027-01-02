/**
 * Retention of moderation records (issue 270), in four tiers: judgements without a case end with
 * their conversation (the session's deletion); a case's evidence, sealed under its own key at its
 * first break-glass read, is shredded at dismissal, one year after the principal's sanction is
 * lifted or two years after the case opened, whichever comes first; the content-free record lasts
 * the principal's life in the world plus two years; a legal hold in force stops every shredding
 * and retirement of its case. `clockgrove.retire_moderation_records` enforces the clock.
 */
export const MODERATION_LEGAL_HOLD_REASONS = ["cybertipline_report", "legal_request"] as const;
/** Why a case is held: a CyberTipline report's preservation or another legal request. */
export type ModerationLegalHoldReason = (typeof MODERATION_LEGAL_HOLD_REASONS)[number];

/** The shortest and longest legal hold, counted from its placing. */
export const MODERATION_LEGAL_HOLD_MIN_DAYS = 1;
export const MODERATION_LEGAL_HOLD_MAX_YEARS = 3;
/** Cases and principals one sweep handles at most; the next scheduled run takes the rest. */
export const MODERATION_RETENTION_SWEEP_LIMIT = 100;

/** What one sweep did: cases whose evidence it shredded and principals whose record it retired. */
export interface ModerationRetentionSweep {
  readonly shredded: number;
  readonly retired: number;
}

/** Any refused dismissal or legal hold (SQLSTATE `CG064`): the caller learns no more than that. */
export class ModerationRetentionRefusedError extends Error {
  constructor() {
    super("moderation retention refused");
  }
}
