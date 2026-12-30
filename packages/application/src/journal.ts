import type {
  ActorAddress,
  AttributionEnvelope,
  AttributionIntent,
  AuthorityDecision,
  CommandEnvelope,
  CommandId,
  CorrelationId,
  EventEnvelope,
  EventId,
  PartitionId,
  PrivacyClass,
  QueueChannel,
  SimTimeMs,
  SpaceId,
  StreamId,
} from "@clockgrove/contracts";

import type { ConsolidationCadenceCommit } from "./consolidation.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type { WorldCommandAppend, WorldPartitionScope } from "./world-command.js";
import type { WorldCommandPerceptions } from "./world-perception.js";

/**
 * Application-owned append description. Sequence numbers, ingestion position,
 * recording time, and tenant/world/timeline scope are assigned by the journal.
 */
export interface JournalEventDraft<TType extends string = string, TPayload = unknown> {
  readonly schemaVersion: 2;
  readonly eventId: EventId;
  readonly type: TType;
  readonly partitionId: PartitionId;
  readonly spaceId: SpaceId;
  readonly streamId: StreamId;
  readonly simulationTime: SimTimeMs;
  readonly correlationId: CorrelationId;
  readonly causationId?: import("@clockgrove/contracts").CausationId;
  readonly attribution: AttributionEnvelope;
  readonly actor?: ActorAddress;
  readonly principalId?: import("@clockgrove/contracts").PrincipalId;
  readonly decisionTraceId?: import("@clockgrove/contracts").DecisionTraceId;
  readonly ruleFiringId?: import("@clockgrove/contracts").RuleFiringId;
  readonly policyVersions: Readonly<Record<string, string>>;
  readonly privacyClass: PrivacyClass;
  readonly payloadHash: string;
  readonly payload: TPayload;
}

export interface JournalDispatchIntent {
  readonly dispatchId: string;
  readonly eventId: EventId;
  readonly channel: QueueChannel;
  readonly privacyClass: PrivacyClass;
  readonly payload: unknown;
}

export interface JournalExecuteRequest<
  TCommandType extends string = string,
  TCommandPayload = unknown,
  TResult = unknown,
> {
  readonly authorization: RuntimeAuthorizationContext;
  readonly command: CommandEnvelope<TCommandType, TCommandPayload>;
  /** Exact accepted bytes. Their SHA-256 and bytes form the receipt identity. */
  readonly commandBytes: Uint8Array;
  /**
   * Primary stream/partition against which the command's expected values apply. Required for an
   * allow decision; a deny decision appends nothing and needs no route.
   */
  readonly route?: Readonly<{
    partitionId: PartitionId;
    spaceId: SpaceId;
    streamId: StreamId;
  }>;
  /**
   * The command's allow or deny decision, built by trusted composition code. The journal records it
   * once, with the receipt; every event draft must seal its `authorityDecisionId`. A deny decision
   * commits a rejected receipt and must carry no events or dispatches.
   */
  readonly authorityDecision: JournalAuthorityDecision;
  readonly events: readonly JournalEventDraft[];
  readonly dispatches: readonly JournalDispatchIntent[];
  readonly stableResult: TResult;
  readonly projectionDelta: unknown;
  /** The words of a writing, which the commit keeps beside the journal: the command has only their id. */
  readonly writing?: HeldWords;
  /** An undo in a world of several places, each of which records it too. */
  readonly everyPlace?: true;
  /** The admitted recall searches across independently owned places. */
  readonly recallElsewhere?: true;
  /** The owner is submitting an act from its queue. The journal must still find it waiting. */
  readonly waitingTurn?: true;
  /** A rollback-only visitor snapshot also judges the replies open to this player, or to everyone here. */
  readonly previewReplies?: "own" | "everyone";
  /** The undo line the world must still be on: what it answers was read there. */
  readonly undoLine?: bigint;
  /** As `WorldCommandRequest.byActor`. */
  readonly byActor?: true;
  /** The rule firing whose command this is; refused with `RuleFiringTakenBackError` once an undo set it aside. */
  readonly ruleFiringId?: import("@clockgrove/contracts").RuleFiringId;
  /** As `WorldCommandRequest.authorizedSpaceId`. */
  readonly authorizedSpaceId?: SpaceId;
}

/** Words kept apart from the journal, and the id a command and its event carry in their place. */
export interface HeldWords {
  readonly id: string;
  readonly words: string;
}

/** An AuthorityDecision before the journal assigns its `decidedAt`. */
export type JournalAuthorityDecision = Omit<AuthorityDecision, "decidedAt">;

export interface JournalExecuteResult<TResult = unknown> {
  readonly receiptVersion?: 2;
  readonly value: TResult;
  readonly events: readonly EventEnvelope<string, unknown>[];
  readonly projectionDelta: unknown;
  /** Present when the stored outcome is a rejected (denied) command. */
  readonly outcome?: "rejected";
  /** The perceptions a command committed by this call computed; never on a stored outcome. */
  readonly perceptions?: WorldCommandPerceptions;
  /** Only on a newly committed physical result, for an off-command-path consolidation hint. */
  readonly consolidationCadence?: ConsolidationCadenceCommit;
}

/** Provider-neutral canonical mutation seam. */
export interface Journal {
  execute<TResult>(
    request: JournalExecuteRequest<string, unknown, TResult>,
  ): Promise<JournalExecuteResult<TResult>>;
}

/** The stored outcome of an already decided command. */
export interface StoredJournalOutcome<TResult = unknown> {
  readonly status: "committed" | "rejected";
  readonly attribution?: AttributionIntent;
  readonly result: JournalExecuteResult<TResult>;
}

/**
 * Optional journal capability: read the stored outcome of an exact retry (same tenant, command ID
 * and bytes) without deciding anything. Returns undefined when the command is not decided or its
 * stored bytes differ.
 */
export interface JournalOutcomeReader {
  storedOutcome<TResult>(
    authorization: RuntimeAuthorizationContext,
    commandId: CommandId,
    commandBytes: Uint8Array,
  ): Promise<StoredJournalOutcome<TResult> | undefined>;
}

export function readsStoredOutcomes(journal: Journal): journal is Journal & JournalOutcomeReader {
  return typeof (journal as Partial<JournalOutcomeReader>).storedOutcome === "function";
}

/** Best-effort notification after PostgreSQL truth is committed. */
export interface JournalPostCommitNotifier {
  notify(
    result: JournalExecuteResult,
    unshown?: UnshownCommit,
    timelineKind?: "live" | "branch",
    /** True only for a fresh append. Stored outcomes can also send reconciliation hints. */
    newlyCommitted?: boolean,
    /**
     * The things its events are about, as they stood before it (`WorldCommandAppend.startingThings`):
     * a route active then may have been interrupted or replaced by commit time.
     */
    startingThings?: WorldCommandAppend["startingThings"],
  ): Promise<void>;
}

/**
 * Where a command's own events end, when its result does not show it: an eventless continuation has no
 * event, a visitor's receipt withholds what was sensed or heard, and a command's receipt what other
 * players' standing instructions did. It goes to the owner's passes alone.
 */
export interface UnshownCommit {
  readonly commandId?: CommandId;
  readonly scope: WorldPartitionScope;
  readonly partitionSequence: bigint;
}

export type JournalRevisionConflictKind =
  | "stream"
  | "partition"
  | "routing-epoch"
  | "clock-policy"
  | "undo-line"
  | "owner-generation";

export class JournalRevisionConflictError extends Error {
  constructor(
    readonly kind: JournalRevisionConflictKind,
    readonly expected: bigint | number,
    readonly actual: bigint | number,
  ) {
    super(`${kind} revision conflict: expected ${expected}, actual ${actual}`);
    this.name = "JournalRevisionConflictError";
  }
}

export class JournalRouteNotFoundError extends Error {
  constructor(readonly route: string) {
    super(`journal route was not found: ${route}`);
    this.name = "JournalRouteNotFoundError";
  }
}

/** An event draft sealed a different authority decision than the request's. Nothing was written. */
export class JournalAuthorityDecisionMismatchError extends Error {
  constructor(readonly authorityDecisionId: string) {
    super(`event drafts must seal authority decision ${authorityDecisionId}`);
    this.name = "JournalAuthorityDecisionMismatchError";
  }
}

/** A cached turn no longer has an outstanding act in the journal. */
export class WaitingActTakenBackError extends Error {}

/** A player took back what the rule fired on. Nothing was written, and the rule fires anew if it still would. */
export class RuleFiringTakenBackError extends Error {
  constructor(readonly ruleFiringId: string) {
    super(`rule firing ${ruleFiringId} was taken back`);
    this.name = "RuleFiringTakenBackError";
  }
}

/**
 * The command waited longer than the journal transaction allows: for a lock held by another command
 * (`lock`, PostgreSQL `lock_timeout`), for one statement (`statement`, `statement_timeout`), or with
 * the transaction idle while the kernel ran (`idle`, `idle_in_transaction_session_timeout`, which ends
 * the session). Nothing was written; the command is retryable.
 */
export type JournalTimeoutKind = "lock" | "statement" | "idle";

export class JournalTimeoutError extends Error {
  readonly code?: string;
  readonly sqlState?: string;
  readonly where?: string;
  constructor(readonly kind: JournalTimeoutKind) {
    super(`journal ${kind} timeout`);
    this.name = "JournalTimeoutError";
  }
}

/**
 * A drafted event ID already exists for the tenant (or repeats in one batch). Event IDs derive from
 * the command ID, so this is a defect or a squatting attempt, never a retry. Nothing was written.
 */
export class JournalEventIdCollisionError extends Error {
  constructor(readonly commandId: string) {
    super(`an event ID of command ${commandId} already exists`);
    this.name = "JournalEventIdCollisionError";
  }
}

/**
 * The command records an external effect (an `external-effects` dispatch) on a timeline that is not
 * `live`. Preview timelines cannot record external effects; nothing of the command was written.
 */
export class JournalPreviewEffectRefusedError extends Error {
  constructor(readonly commandId: string) {
    super(`command ${commandId} records an external effect on a timeline that is not live`);
    this.name = "JournalPreviewEffectRefusedError";
  }
}
