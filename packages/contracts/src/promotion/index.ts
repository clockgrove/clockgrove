/** Creator answers address one exact fork/live difference on the displayed live head. */
export interface PromotionAnswer {
  readonly questionId: string;
  readonly choice: "apply_proposed" | "cancel_promotion";
}

export interface PromotionConfirmation {
  readonly decision: "confirm";
  readonly operationsHash: string;
}

/** A physical conflict witnessed on the immutable parent and current live partition. */
export interface PromotionReferenceQuestion {
  readonly questionId: string;
  readonly kind: "modified_reference" | "moved_reference" | "deleted_reference";
  readonly choices: readonly PromotionAnswer["choice"][];
  readonly opId: string;
  readonly reference: string;
  readonly before: unknown;
  readonly current: unknown;
}
