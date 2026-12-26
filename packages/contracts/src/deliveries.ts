import type { BrowserScope } from "./browser-protocol.js";
import type { ConversationChannel } from "./channels.js";
import type { PrincipalId } from "./ids.js";

/** Private actor-to-person delivery. Public Say never becomes a private notification implicitly. */
export interface DeliveryRequested {
  readonly type: "DeliveryRequested";
  readonly version: 1;
  readonly scope: BrowserScope;
  readonly actorId: string;
  readonly sessionId: string;
  readonly recipientPrincipalId: PrincipalId;
  readonly channelBinding: { readonly channel: ConversationChannel; readonly threadId: string };
  readonly reason: {
    readonly kind: "event" | "goal" | "promise" | "subscription" | "response";
    readonly id: string;
  };
  readonly urgency: "normal" | "urgent";
  readonly contentArtifactId: string;
  readonly privacyClass: "conversation";
  readonly consentVersion: number;
  readonly policyVersion: "delivery-policy-v1";
  readonly dedupeKey: string;
  readonly quietHoursBehavior: "delay" | "silent" | "reject";
  readonly budgetReservation: { readonly id: string; readonly units: number };
}

/** One mutable preference per recipient/canonical actor/world timeline; budget never resets. */
export interface DeliveryConsent {
  readonly enabled: boolean;
  readonly timezone: string;
  /** Equal start/end disables the interval; boundaries are local minutes since midnight. */
  readonly quietHours: { readonly startMinute: number; readonly endMinute: number } | null;
  /** Decision: message units are recipient-authorized lifetime capacity, not money. */
  readonly budgetLimit: number;
  readonly version: number;
  readonly reservedUnits: number;
}

export interface DeliveryDecision {
  readonly status: "approved" | "delayed" | "downgraded" | "rejected";
  readonly reason:
    | "allowed"
    | "quiet_hours"
    | "consent_required"
    | "consent_changed"
    | "policy_changed"
    | "budget_exhausted"
    /** What it tells of happened too long ago to be news. */
    | "stale"
    /** An operator muted the actor or the conversation (issue 374, G8): nothing is sent. */
    | "actor_muted"
    /** The canonical death policy locked the addressed actor's session. */
    | "actor_dead";
  readonly effectiveUrgency: "normal" | "urgent" | "silent";
}

export interface DeliveryReceipt extends DeliveryDecision {
  readonly request: DeliveryRequested;
  readonly evaluatedAt: string;
  readonly reservedUnits: number;
  readonly sink: "fake" | "preview" | null;
}

/** Recorded preview deliveries for one conversation, ordered by deduplication key. */
export interface PreviewInboxPage {
  readonly receipts: readonly DeliveryReceipt[];
  readonly nextAfter: string | null;
}

export interface DeliveryResult {
  readonly disposition: "recorded" | "deduplicated";
  readonly receipt: DeliveryReceipt;
}
