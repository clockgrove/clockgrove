/**
 * Sanctions (issue 270): a principal's journaled status in one world, decided by the world's
 * operator (its owner) on an open moderation case, checked when the principal starts a turn and
 * reversible. `clockgrove.apply_principal_sanction` enforces the ladder.
 */
export const MODERATION_SANCTION_STATUSES = ["rate_limited", "warned", "suspended"] as const;
export type ModerationSanctionStatus = (typeof MODERATION_SANCTION_STATUSES)[number];

export const MODERATION_SANCTION_REASONS = [
  "injection_probing",
  "real_world_threat",
  "illegal_content",
  "child_sexual_exploitation",
  "stated_minor",
] as const;
/** Why a sanction was applied; a lift is journaled as `reversed`. */
export type ModerationSanctionReason = (typeof MODERATION_SANCTION_REASONS)[number];

/** Turns a rate-limited (or delivered-warned) principal starts per hour in a world. */
export const MODERATION_RATE_LIMIT_TURNS_PER_HOUR = 10;

/** One append-only journal entry: a sanction applied or lifted. */
export interface ModerationSanctionEntry {
  readonly entryId: string;
  readonly worldId: string;
  readonly principalId: string;
  readonly status: ModerationSanctionStatus | "none";
  readonly previousStatus: ModerationSanctionStatus | "none";
  readonly reasonCode: ModerationSanctionReason | "reversed";
  /** The case the sanction rests on; null for a reversal. */
  readonly caseId: string | null;
  /** The statement of reasons, kept in shreddable storage; null once shredded. */
  readonly statement: string | null;
  /** The SHA-256 digest (hex) of the statement, kept in the immutable journal row. */
  readonly statementSha256: string;
  readonly decidedBy: string;
  readonly decidedAt: string;
}

/** Any refused sanction or lift (SQLSTATE `CG063`): the caller learns no more than that. */
export class ModerationSanctionRefusedError extends Error {
  constructor() {
    super("moderation sanction refused");
  }
}
