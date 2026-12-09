/** Creator answers address one exact fork/live difference on the displayed live head. */
export interface PromotionAnswer {
  readonly questionId: string;
  readonly choice: "apply_proposed" | "cancel_promotion";
}

export interface PromotionConfirmation {
  readonly decision: "confirm";
  readonly operationsHash: string;
}

/** A conflict witnessed on the immutable parent and current live partition or catalog.
 * Cancellation-only questions cannot be waived by answering apply_proposed.
 */
export interface PromotionReferenceQuestion {
  readonly questionId: string;
  readonly kind:
    | "modified_reference"
    | "moved_reference"
    | "deleted_reference"
    | "occupancy"
    | "rule_policy_incompatibility"
    | "permission"
    | "asset_version"
    | "schema_migration"
    | "pack_change"
    | "budget";
  readonly choices: readonly PromotionAnswer["choice"][];
  readonly opId: string;
  readonly reference: string;
  readonly before: unknown;
  readonly current: unknown;
}

/** Durable acknowledgment of one confirmed live stock transfer. */
export interface TransferPromotionReceipt {
  readonly status: "committed" | "rejected";
  readonly promotionId: string;
  readonly requestHash: string;
  readonly operationsHash: string;
  readonly commandId: string;
  readonly authorityDecisionId: string;
  readonly canonicalEventIds: readonly string[];
  readonly receipts: readonly {
    readonly commandId: string;
    readonly authorityDecisionId: string;
    readonly status: "committed" | "rejected";
    readonly canonicalEventIds: readonly string[];
  }[];
}
