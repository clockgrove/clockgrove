import type {
  AttributionEnvelope,
  AuthorityDecisionInputs,
  BeliefRevisedPayload,
  CommandEnvelope,
  CommandId,
  EpisodeRecordedPayload,
  EventEnvelope,
  ObjectId,
  PartitionId,
  RuleFiringId,
  SimTimeMs,
  SpaceId,
  StreamId,
  TenantId,
  TimelineId,
  WorldId,
} from "@clockgrove/contracts";
import {
  ContractDecodeError,
  decodeAttributionEnvelope,
  decodeOpaqueId,
  decodePrivacyCategory,
  isAuthoringCommandType,
} from "@clockgrove/contracts";
import type {
  LearnedCognition,
  WorldBehaviorPack,
  WorldEntity,
  WorldState,
} from "@clockgrove/domain";
import {
  createWorldState,
  describeTendingRefusal,
  MAX_SCRIPTED_ENTRIES,
  validateWorldBehaviorPack,
  withResourcePerception,
} from "@clockgrove/domain";
import type {
  BeliefPolicy,
  LiveWorld,
  PlaceSeeds,
  RelationshipPolicy,
  ThingLookup,
  UtilityDecisionResolution,
  WorldKernelInput,
  WorldKernelOutcome,
  WorldSemanticEvent,
  WorldVersion,
} from "@clockgrove/kernel";
import {
  audibleStandingSounds,
  burningSpaces,
  canonicalBytes,
  cognitionTime,
  commonsVisitorMap,
  createDeterministicIdSource,
  decideCommons,
  decideVisitorMedia,
  decideVisitorPlot,
  decideVisitorTrade,
  decideVisitorUse,
  emptyVisitorSenses,
  executeWorldKernel,
  learningOn,
  mediaModality,
  PERCEPTION_POLICY_TYPE,
  perceiveVisitorSpeech,
  perceiveVisitorUse,
  perceptionIdOf,
  RULE_FIRING_ID_PREFIX,
  requestSuccessorIntent,
  resolveLiveDecision,
  resolveVisitorSource,
  resolveVisitorTarget,
  restoreNamedRandomState,
  serializeNamedRandomState,
  sha256Hex,
  thingsOf,
  versionOf,
  visitorInventory,
  visitorItemById,
  WholeWorldRefused,
  worldLearnedCognition,
} from "@clockgrove/kernel";
import {
  allowDecision,
  callerDecisionInputs,
  isTrustedId,
  TRUSTED_ID_PREFIX,
} from "./authority-decision.js";
import { changesetCommandId } from "./branch-changesets.js";
import { CanonicalNodeError, decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import {
  type EncodedDecisionCognitionReads,
  type EncodedUtilityInput,
  encodeUtilityInputs,
  routineCognitionReads,
} from "./decision-cognition-reads.js";
import {
  CLOCK_POLICY_CHANGED,
  JOURNAL_EVENT_REGISTRY,
  RULE_CONTROL_CHANGED,
  VISITOR_ANSWER,
  VISITOR_BRING,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_PLAY,
  VISITOR_REFEREE,
  VISITOR_SENSE,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  VISITOR_USE,
  VISITOR_WITHDRAW,
  VISITOR_WITHDRAWN,
} from "./event-registry.js";
import type {
  JournalAuthorityDecision,
  JournalDispatchIntent,
  JournalEventDraft,
  JournalExecuteRequest,
  JournalExecuteResult,
} from "./journal.js";
import { JournalRevisionConflictError } from "./journal.js";
import { computePayloadHash, verifyJournalRequest } from "./journal-verification.js";
import type { LivePartition } from "./live-partition.js";
import { type RuntimeMetrics, recordMetric } from "./metrics.js";
import type {
  EncodedPartitionState,
  EncodedScheduleItem,
  PartitionStateDocument,
  ScheduleChanges,
  StateRowChanges,
} from "./partition-state.js";
import {
  encodePartitionCognition,
  encodePartitionState,
  PartitionStateIntegrityError,
  scheduleChanges,
} from "./partition-state.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import { encodeUtilityDecisions, replayUtilityCommand } from "./replay.js";
import { decodeRuleControl, isRuleControlCommand, type RuleControl } from "./rule-controls.js";
import { BranchRefusedError } from "./timeline-branches.js";
import type { ClockCommand, TimelineClockPolicy } from "./timeline-clock.js";
import {
  decodeClockCommand,
  decodeTimelineClockPolicy,
  isClockCommand,
  transitionTimelineClockPolicy,
} from "./timeline-clock.js";
import {
  type BringingItem,
  type BroughtThing,
  bringThing,
  type Withdrawal,
  withBrought,
  withdrawThing,
} from "./visitor-bring.js";
import {
  characterPresent,
  type InstalledVisitorPolicy,
  isVisitorCommand,
  isVisitorPlotAction,
  isVisitorTradeAction,
  recordedVisitorFact,
  type VisitorCommonsAction,
  visitorAction,
  witnessedSpeech,
  witnessedVisit,
} from "./visitor-command.js";
import {
  movePossessions,
  putDownPossessions,
  resolveVisitorOperands,
  type VisitorHoldings,
} from "./visitor-mobility.js";
import {
  prepareVisitorReferee,
  publicVisitorRefereePayload,
  settleVisitorReferee,
} from "./visitor-referee.js";
import { settlePhysicalSounds, settleVisitorSenses } from "./visitor-senses.js";
import type { VisitorUsePayload } from "./visitor-use.js";
import type { EncodedWorldContinuation, WorldContinuationRecord } from "./world-continuation.js";
import { continuationCommandId, encodeWorldContinuation } from "./world-continuation.js";
import {
  isEmptyGraphBatch,
  projectsToGraph,
  projectWorldEvents,
  type WorldGraphBatch,
  worldGraphEntitiesOf,
} from "./world-graph.js";
import type { WorldCommandPerceptions, WorldPerceptionPolicy } from "./world-perception.js";
import {
  perceivePage,
  perceiveWorldCognition,
  physicalSources,
  visitorSpeechSource,
} from "./world-perception.js";

/**
 * The deterministic-ID stream of a world command's kernel call. It is the Wave 1 simulator's scenario
 * stream, so a command through the Journal derives the same IDs as the same pure kernel call.
 */
export const WORLD_COMMAND_ID_STREAM = "scenario";

/** Every Wave 1 kernel event is journaled with this privacy class. */
export const KERNEL_EVENT_PRIVACY_CLASS = decodePrivacyCategory("public_scene");

/**
 * The kernel budget of one trusted `world.advance` call. It bounds how long one kernel call (and so
 * one transaction holding the partition lock) runs; a call that reaches it stops with a continuation
 * and the rest runs as further chunks, each in its own transaction. `maxEvents` is the kernel's
 * per-call maximum (`@clockgrove/kernel` `world.advance` validation); `maxInputs` 16 is issue 931's
 * decision (the kernel admits up to 1024). The Wave 3 load curves saw at most 646
 * events per due-work advance. On the recorded host an advance of 64 inputs took a median of about
 * 2.0 s, 8 times `OWNER_ACTIVATION_BUDGET.startWithinMs`, which is checked only between commands;
 * one of 16 took about 0.36 s, but only in a world of 16 keepers. The time per input grows with
 * the keepers in the world, so 16 inputs of 96 keepers should take about 1 s by issue 900's figures.
 * 16 shortens each lock hold at the cost of more continuation chunks
 * (docs/runbooks/runtime.md#runtime-budgets-and-load-curves).
 */
export const DUE_WORK_ADVANCE_BUDGET = Object.freeze({ maxInputs: 16, maxEvents: 4096 });

/** Trusted commands derive every byte from their identity, so a retry sends identical bytes. */
export const TRUSTED_COMMAND_ISSUED_AT = "1970-01-01T00:00:00.000Z";

/** The partition state `begin` locked for this command, decoded and verified. */
export interface LockedPartitionState {
  readonly warningActHash?: string;
  readonly visitorSenses?: Settlement["senses"];
  readonly visitorListeners?: Settlement["listeners"];
  readonly utilityAnswer?: unknown;
  readonly refereeDecision?: { prepared: PreparedReferee; answer: RefereeAnswer };
  readonly holdings?: VisitorHoldings;
  readonly visitorAnchor?: SpaceId | null;
  /** The things brought into this partition, which a visitor sees and carries like any other. */
  readonly brought?: readonly BroughtThing[];
  /** A bring's desk item, when the caller holds it: its kind and words' fingerprint only. */
  readonly bringing?: BringingItem;
  /** As whom the caller may delete the thing a withdrawal names; absent, they may not. */
  readonly withdrawal?: Withdrawal;
  /** A preview branch keeps cognition in timeline-local rows rather than the physical document. */
  readonly physicalBranch?: true;
  /** The journal verified the registered authoring operation in this transaction. */
  readonly branchAuthoringAuthorized?: true;
  readonly livePromotionAuthorized?: true;
  readonly branchPriorRule?: WorldKernelInput["branchPriorRule"];
  readonly policyProposalAuthorized?: boolean;
  readonly clockPolicy?: TimelineClockPolicy;
  readonly revision: bigint;
  /** The journal head the stored state covers. */
  readonly coveredHeadSequence: bigint;
  /** The content hash of the world's installed pack, when the world has an installation. */
  readonly packContentHash: string | undefined;
  /** The installed pack's id and version, when the read joins its installation. */
  readonly packId?: string;
  readonly packVersion?: string;
  readonly document: PartitionStateDocument;
  /**
   * The partition as its owner keeps it between acts, when one does: the act then runs on its live
   * world, and `document.state` is put together only if something reads it. A visitor's act that runs
   * alone has one too, opened for that act.
   */
  readonly live?: LivePartition;
  /** The pending schedule rows the document was rebuilt from, in queue order. */
  readonly schedules: readonly EncodedScheduleItem[];
  /** The open continuation of an incomplete kernel result, and the ID of its next chunk. */
  readonly continuation?: Readonly<{ commandId: CommandId; record: WorldContinuationRecord }>;
  /**
   * The learning actors' current beliefs and `direct` episodes as recorded when the command started
   * (issue 498); present only when the command asked for them (`WorldLearningRead`).
   */
  readonly learned?: StoredLearnedCognition;
  readonly witnessedLead?: WorldKernelInput["witnessedLead"];
}

/**
 * The actors whose learned cognition a command reads at its start: the world's declared actors that
 * learn under its belief policy. The journal reads only those holding a pending decision schedule.
 * A Lead acceptance separately asks for one original perception of the acting recipient.
 */
export interface WorldLearningRead {
  readonly actorIds: readonly string[];
  readonly lead?: Omit<NonNullable<WorldKernelInput["witnessedLead"]>, "movementId"> & {
    readonly perceptionId: string;
  };
}

/** The most beliefs, and the most episodes, a command reads of one actor: the per-decision bound. */
export const LEARNED_READ_LIMIT = MAX_SCRIPTED_ENTRIES;

/**
 * What the journal read of the learning actors' private cognition, under the world owner's ceiling, in
 * the command's transaction: each actor's held beliefs (its current-belief rows, `active` or
 * `weakened`, most confident first) and its `direct` episodes (by episode ID), at most
 * `LEARNED_READ_LIMIT` of each per actor, the most a decision can read. A world with no rows reads
 * none.
 */
export interface StoredLearnedCognition {
  readonly beliefs: readonly BeliefRevisedPayload[];
  readonly episodes: readonly EpisodeRecordedPayload[];
}

/** What the one kernel call decided: append its events and new state, or commit a rejected receipt. */
export interface WorldCommandAppend {
  readonly clockPolicy?: TimelineClockPolicy;
  readonly outcome: "committed" | "rejected";
  readonly visitorDenial?: string;
  readonly referee?: ReturnType<typeof settleVisitorReferee>["evidence"];
  readonly mobility?: AuthorityDecisionInputs["mobility"];
  readonly events: readonly JournalEventDraft[];
  /** Outbox intent written with the events; absent means none. A rejected outcome carries none. */
  readonly dispatches?: readonly JournalDispatchIntent[];
  readonly stableResult: unknown;
  readonly projectionDelta: unknown;
  /** The new partition state; present exactly when the outcome is `committed`. */
  readonly state?: EncodedPartitionState;
  /**
   * The rows the act changed, when it ran on its owner's live world; otherwise they are the
   * difference between the rows it was given and those of `state`.
   */
  readonly rowChanges?: StateRowChanges;
  /** Where each declared perceiver stands after the act, when it ran on a live world. */
  readonly perceiverSpaces?: ReadonlyMap<string, SpaceId>;
  /** The schedule mutations; present exactly when `state` is. */
  readonly schedules?: ScheduleChanges;
  /** The continuation the new state carries (`null` when the kernel call completed). */
  readonly continuation?: EncodedWorldContinuation | null;
  /** The kernel inputs (scheduled decisions) a committed kernel call dispatched; absent without one. */
  readonly inputs?: number;
  /**
   * The private cognition each committed routine decision read (`private_cognition`, written beside
   * the receipt); absent or empty when none read any.
   */
  readonly cognitionReads?: readonly EncodedDecisionCognitionReads[];
  readonly utilityInputs?: readonly EncodedUtilityInput[];
  /**
   * The perceptions the committed events give the world's declared actors; present only for a world
   * that declares perception. Nothing is written with the command: they are recorded after commit.
   */
  readonly perceptions?: WorldCommandPerceptions;
  /**
   * Why the command's decisions read no learned cognition although it asked for some: a learned row
   * that did not decode, or a fold that refused what was read. The command commits as if its actors
   * had learned nothing (issue 498: physical commands commit whatever the cognition path does), and
   * the journal counts it as `learned_read_failures`. Absent when the read held.
   */
  readonly learnedReadFailure?: LearnedReadFailure;
  /**
   * The world graph rows the committed events project (issue 543), written in this transaction as
   * the world's system principal; absent when they project none.
   */
  readonly graph?: WorldGraphBatch;
  /** The things the committed events are about (`eventSubject`), as they stood before the act. */
  readonly startingThings?: ReadonlyMap<string, WorldEntity>;
}

/** Why a command that asked for learned cognition read none (`learned_read_failures`). */
export type LearnedReadFailure = "malformed-row" | "fold-refused";

/** Runs while the command's locks are held. It must be synchronous and pure: no I/O, no awaiting. */
export type WorldCommandStep = (locked: LockedPartitionState) => WorldCommandAppend;

/**
 * Canonical journal transaction for a world command: begin (receipt, decision, sorted head locks,
 * expected revisions, the locked partition state and schedules), `step`, append, commit. A command
 * that is already decided, or denied, returns its stored outcome and `step` is not called.
 */
export interface WorldCommandJournal {
  recordUtilityAnswer?(
    request: JournalExecuteRequest,
    answer: ReturnType<typeof encodeUtilityDecisions>,
  ): Promise<void>;
  recordRefereeAnswer?(request: JournalExecuteRequest, answer: RefereeAnswer): Promise<void>;
  executeWorldCommand(
    request: JournalExecuteRequest,
    step: WorldCommandStep,
    learning?: WorldLearningRead,
    changesetId?: string,
    previewStep?: PreviewRunFence,
    visitorPolicy?: InstalledVisitorPolicy["policy"],
  ): Promise<JournalExecuteResult>;
}

/** The installed pack's behavior for a world. Read before the transaction begins. */
/** Reconstruct the same immutable installed pack for a world command or a proposed stock debit. */
export function installedWorldBehaviorPack(
  installed: {
    packId: string;
    packVersion: string;
    contentHash: string;
    resources: readonly { kind: string; id: string; version: number }[];
  },
  policies: readonly unknown[],
): WorldBehaviorPack {
  const decoded = policies.find(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === "clockgrove.world-behavior-policy",
  );
  if (typeof decoded !== "object" || decoded === null || !("policy" in decoded))
    throw new Error("installed behavior policy absent");
  const pack = {
    schemaVersion: 1,
    packId: installed.packId,
    packVersion: installed.packVersion,
    contentHash: installed.contentHash,
    archetypes: installed.resources
      .filter((resource) => resource.kind === "archetypes")
      .map((resource) => `${resource.id}@${resource.version}`),
    policy: withResourcePerception(
      decoded.policy as WorldBehaviorPack["policy"],
      policies.find(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          "type" in item &&
          item.type === PERCEPTION_POLICY_TYPE,
      ),
    ),
  } as WorldBehaviorPack;
  validateWorldBehaviorPack(pack);
  return pack;
}

export interface WorldBehaviorSource {
  /** Read from the same installed resources as behaviorFor. */
  visitorPolicyFor?(): Promise<InstalledVisitorPolicy["policy"] | undefined>;
  behaviorFor(scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
  }): Promise<WorldBehaviorPack>;
}

export type WorldKernel = (input: WorldKernelInput) => WorldKernelOutcome;

/** The installed pack's perception declaration for a world. Read before the transaction begins. */
export interface WorldPerceptionSource {
  policyFor(scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
  }): Promise<WorldPerceptionPolicy | undefined>;
  /**
   * The belief policy the world's declared actors learn under, asked only when the world declares
   * perception, and resolved as the scenario engine resolves it (`beliefPolicyOf`): the world's
   * `clockgrove.belief-policy`, else `DEFAULT_BELIEF_POLICY` (learning on); a policy that opts out
   * turns learning off (`worldBeliefPolicy`, apps/runtime). Absent: the pass revises no belief and no
   * command reads one.
   */
  beliefPolicyFor?(scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
  }): Promise<BeliefPolicy | undefined>;
  /**
   * The relationship policy the world's declared actors relate under, asked only when the world
   * declares perception, and resolved as the scenario engine resolves it (`relationshipPolicyOf`):
   * the world's `clockgrove.relationship-policy`, else the default (on); a policy that opts out turns
   * relationships off (`worldRelationshipPolicy`, apps/runtime). Absent: the pass revises no
   * relationship.
   */
  relationshipPolicyFor?(scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
  }): Promise<RelationshipPolicy | undefined>;
}

type PreparedReferee = Parameters<typeof settleVisitorReferee>[1];
type RefereeAnswer =
  | {
      readonly ok: false;
      readonly code?: "referee-off" | "referee-budget" | "referee-unavailable";
      readonly reason: string;
    }
  | { readonly ok: true; readonly reply: Parameters<typeof settleVisitorReferee>[2] };
export class RefereePrepared extends Error {
  constructor(
    readonly prepared: PreparedReferee,
    readonly anchor: SpaceId,
  ) {
    super("Referee prepared");
  }
}

type UtilityPick = (subject: UtilityDecisionResolution) => Promise<string | null | undefined>;

export class UtilityPrepared extends Error {
  constructor(readonly resolve: () => Promise<readonly UtilityDecisionResolution[]>) {
    super("Utility choices prepared");
  }
}

export interface WorldCommandPorts {
  readonly utilityRun?: (
    policy: NonNullable<WorldBehaviorPack["policy"]["utility"]>,
  ) => UtilityPick | undefined;
  readonly referee?: {
    readonly alias: string;
    dispatch(prepared: PreparedReferee, anchor: SpaceId): Promise<RefereeAnswer>;
  };
  readonly visitors?: InstalledVisitorPolicy;
  readonly branchAuthoringDefinitions?: WorldKernelInput["branchAuthoringDefinitions"];
  readonly journal: WorldCommandJournal;
  readonly behavior: WorldBehaviorSource;
  /** When present and the world declares perception, a committed command computes its perceptions. */
  readonly perception?: WorldPerceptionSource;
  /** The pure kernel; `executeWorldKernel` unless a test supplies a counting double. */
  readonly kernel?: WorldKernel;
}

export type WorldRoute = Readonly<{
  partitionId: PartitionId;
  spaceId: SpaceId;
  streamId: StreamId;
}>;

/** Identifies an immutable pair declaration and the current journaled lifecycle of its owner. */
export interface PreviewRunFence {
  readonly runKey: string;
  readonly declarationHash: string;
}

export function previewStepCommandId(fence: PreviewRunFence, timelineId: TimelineId) {
  return decodeOpaqueId(
    "trusted:preview-step:" + sha256Hex(canonicalBytes([fence.runKey, timelineId])),
    "CommandId",
  );
}

export interface WorldCommandRequest {
  /** Internal atomic preview prefix accounting; never accepted from the transport. */
  readonly previewAccounting?: true;
  readonly previewStartRevision?: string;
  readonly previewRoots?: readonly CommandId[];
  readonly previewPrefix?: readonly unknown[];
  /** Internal paired authoring step. No incomplete kernel prefix may escape its declared budgets. */
  readonly previewStep?: PreviewRunFence;
  readonly clockCommand?: ClockCommand;
  /** Trusted server time sampled once after command locks are acquired. */
  readonly trustedWallTime?: () => bigint;
  readonly authorization: RuntimeAuthorizationContext;
  /** A Wave 1 kernel command (`world.*`, containment or movement), targeted at the world. */
  readonly command: CommandEnvelope<string, unknown>;
  /** Exact accepted bytes. Their SHA-256 and bytes form the receipt identity. */
  readonly commandBytes: Uint8Array;
  /** The partition and stream that hold the world's kernel state. */
  readonly route: WorldRoute;
  readonly authorityDecision: JournalAuthorityDecision;
  /**
   * The time a client command runs at (earned time), when ahead of the stored state. Canonical time
   * moves there with the command's own events; no integration of actors or plants is written.
   * Unprocessed environment boundaries up to `runAt` refuse with `WorldTimeWorkPendingError`.
   */
  readonly runAt?: bigint;
  /** The rule firing whose command this is (`executeRuleCommand`); its events carry the firing's ID. */
  readonly ruleFiringId?: RuleFiringId;
}

/**
 * Environment boundaries (or an unusable probe) lie between the stored time and `runAt`: only an
 * advance emits them, so they run as their own trusted step first. Nothing is written.
 */
export class WorldTimeWorkPendingError extends Error {
  constructor(readonly runAt: bigint) {
    super(`work is pending before ${runAt}`);
    this.name = "WorldTimeWorkPendingError";
  }
}

export type WorldCommandValue =
  | Readonly<{
      status: "committed";
      /** The kernel revision after the command: the partition revision the client sees. */
      revision: string;
      simulationTime: string;
      complete: boolean;
      eventCount: number;
      stateHash: string;
      visitorSpaceId?: SpaceId;
      refereeTargetId?: ObjectId;
      inventory?: readonly string[];
      found?: SenseResult["found"];
      sounds?: readonly string[];
      soundChanges?: SenseResult["changes"];
      clockPolicy?: TimelineClockPolicy;
    }>
  | Readonly<{
      status: "refused";
      refusal: Readonly<{ code: string; path: string; check?: string; reason?: string }>;
    }>
  | Readonly<{ status: "denied"; reasonCode: string }>;

export interface WorldCommandResult {
  readonly commandId: CommandId;
  readonly outcome: "committed" | "rejected";
  readonly value: WorldCommandValue;
  readonly events: readonly EventEnvelope<string, unknown>[];
}

/** The behavior source names a different pack than the one the world has installed. Nothing is written. */
export class WorldBehaviorMismatchError extends Error {
  constructor(
    readonly installed: string | undefined,
    readonly supplied: string,
  ) {
    super(`world behavior ${supplied} is not the installed pack ${installed ?? "(none)"}`);
    this.name = "WorldBehaviorMismatchError";
  }
}

/**
 * A client command named an ID in the trusted namespace. Only trusted code mints those IDs (due-work
 * advances, continuation chunks), so a client can never take over their receipts or event IDs.
 * Nothing is written.
 */
export class TrustedCommandIdRefusedError extends Error {
  constructor(readonly commandId: string) {
    super(`command ID ${commandId} is reserved for trusted commands`);
    this.name = "TrustedCommandIdRefusedError";
  }
}

/**
 * The partition has an open continuation and this command is not its next chunk (or a chunk found no
 * open continuation). The chain runs to completion first, as in the simulator. Nothing is written;
 * the command is retryable once the continuation completes.
 */
export class WorldContinuationPendingError extends Error {
  constructor(
    readonly commandId: string,
    readonly openCommandId: string | undefined,
  ) {
    super(
      openCommandId === undefined
        ? `continuation chunk ${commandId} has no open continuation`
        : `partition has an open continuation; its next chunk is ${openCommandId}`,
    );
    this.name = "WorldContinuationPendingError";
  }
}

/**
 * Executes one client world command through the Wave 1 kernel inside the canonical journal
 * transaction: exactly one synchronous pure kernel call between begin and append, no I/O while the
 * locks are held. Trusted IDs require the matching internal submission path. A kernel
 * refusal commits a rejected receipt under the allow decision; a stale expected revision is a
 * retryable `JournalRevisionConflictError` with no receipt; an exact retry returns the stored outcome
 * without running the kernel. An incomplete kernel result persists its continuation; the partition
 * then accepts its chunks (`continueWorldCommand`, `advanceDueWork`) and clock controls until it completes.
 */
export async function executeWorldCommand(
  request: WorldCommandRequest,
  ports: WorldCommandPorts,
  internal?: { readonly capturedWeather: boolean },
): Promise<WorldCommandResult> {
  if (
    request.command.type === "confrontation.start" ||
    request.command.type === "confrontation.act"
  )
    throw new ContractDecodeError("command.type", "reserved for the local confrontation host");
  const capturedWeather =
    internal?.capturedWeather === true &&
    request.authorization.callerKind === "system" &&
    request.authorization.authentication?.method === "system" &&
    request.command.type === "world.weather.set" &&
    /^trusted:observation:[a-f0-9]{64}$/u.test(request.command.commandId);
  const previewStep =
    request.previewStep !== undefined &&
    request.command.type === "world.advance" &&
    request.authorization.callerKind === "person" &&
    request.command.expected.partitionRevision !== undefined &&
    request.command.commandId ===
      previewStepCommandId(request.previewStep, request.command.target.timelineId);
  if (
    (isTrustedId(request.command.commandId) && !capturedWeather && !previewStep) ||
    (request.previewStep && !previewStep)
  ) {
    throw new TrustedCommandIdRefusedError(request.command.commandId);
  }
  const clockCommand =
    request.clockCommand ??
    (isClockCommand(request.command.type)
      ? decodeClockCommand(request.command.type, request.command.payload)
      : undefined);
  const ruleControl = isRuleControlCommand(request.command.type)
    ? decodeRuleControl(request.command.type, request.command.payload)
    : undefined;
  return runWorldCommand(
    { ...request, ...(clockCommand === undefined ? {} : { clockCommand }) },
    ports,
    ruleControl,
  );
}

/** Dispatch one registered operation. The journal checks the branch, current grant and order. */
export function executeBranchChangesetCommand(
  request: WorldCommandRequest,
  changesetId: string,
  ports: WorldCommandPorts,
): Promise<WorldCommandResult> {
  const { command, authorization, authorityDecision } = request;
  const { tenantId, worldId, timelineId: branchTimelineId } = command.target;
  const payload = command.payload;
  if (
    !isAuthoringCommandType(command.type) ||
    !payload ||
    typeof payload !== "object" ||
    !("schemaVersion" in payload) ||
    payload.schemaVersion !== 1 ||
    !("opId" in payload) ||
    typeof payload.opId !== "string" ||
    command.commandId !==
      changesetCommandId({ tenantId, worldId, branchTimelineId }, changesetId, payload.opId) ||
    authorityDecision.outcome !== "allow" ||
    !authorityDecision.inputs.grants.some((grant) => grant === "runtime:world-author") ||
    !command.attribution.worldMembershipId ||
    command.attribution.worldMembershipId !== authorityDecision.inputs.worldMembershipId ||
    command.attribution.principalId !== authorization.principalId ||
    authorityDecision.inputs.principalId !== authorization.principalId ||
    request.clockCommand ||
    request.ruleFiringId ||
    request.runAt !== undefined
  )
    throw new TrustedCommandIdRefusedError(command.commandId);
  return runWorldCommand(request, ports, undefined, changesetId);
}

/** Submit one confirmed, fresh operation to the ordinary live kernel. */
export function executePromotedOperation(
  request: WorldCommandRequest,
  ports: WorldCommandPorts,
): Promise<WorldCommandResult> {
  const { command, authorization, authorityDecision } = request;
  const { promotion, grants, principalId, worldMembershipId } = authorityDecision.inputs;
  if (
    !promotion ||
    authorityDecision.outcome !== "allow" ||
    !/^world\.(?:environment|resource)\.seed$|^world\.(?:entity|component|relationship|portal|space|schedule|policy-reference|asset-binding)\.(?:create|update|remove)$|^world\.rule\.(?:put|remove)$|^world\.space\.move$/u.test(
      command.type,
    ) ||
    !/^trusted:promotion:[a-f0-9]{64}$/u.test(command.commandId) ||
    command.expected.partitionRevision === undefined ||
    promotion.branchTimelineId === command.target.timelineId ||
    !worldMembershipId ||
    worldMembershipId !== command.attribution.worldMembershipId ||
    authorization.principalId !== principalId ||
    command.attribution.principalId !== principalId ||
    !grants.some((g) => g === "runtime:world-command") ||
    !grants.some((g) => g === "runtime:world-author") ||
    request.clockCommand ||
    request.ruleFiringId ||
    request.runAt !== undefined
  )
    throw new TrustedCommandIdRefusedError(command.commandId);
  return runWorldCommand(request, ports);
}

/** Runs a client or trusted world command. Callers decide which command IDs they may use. */
async function runWorldCommand(
  request: WorldCommandRequest,
  ports: WorldCommandPorts,
  ruleControl?: RuleControl,
  changesetId?: string,
  /** The brought thing the world itself takes out, its desk item gone. */
  goneThing?: ObjectId,
): Promise<WorldCommandResult> {
  const { authorization, command, commandBytes, route, authorityDecision } = request;
  const visit =
    authorityDecision.outcome === "allow" && isVisitorCommand(command.type)
      ? visitorAction(request, ports.visitors)
      : undefined;
  const kernel = ports.kernel ?? executeWorldKernel;
  const behavior =
    authorityDecision.outcome === "allow" &&
    request.clockCommand === undefined &&
    ruleControl === undefined &&
    goneThing === undefined
      ? await ports.behavior.behaviorFor({
          tenantId: command.target.tenantId,
          worldId: command.target.worldId,
          timelineId: command.target.timelineId,
        })
      : undefined;
  const worldScope = {
    tenantId: command.target.tenantId,
    worldId: command.target.worldId,
    timelineId: command.target.timelineId,
  };
  const roomSpeech =
    visit !== undefined &&
    (command.type === "visitor.say" ||
      command.type === VISITOR_ANSWER ||
      command.type === "visitor.emote" ||
      command.type === "visitor.whisper");
  const speechPolicy = roomSpeech ? await ports.perception?.policyFor(worldScope) : undefined;
  const placementPolicy =
    visit === undefined && behavior !== undefined
      ? (ports.visitors?.policy ?? (await ports.behavior.visitorPolicyFor?.()))
      : undefined;
  const perception =
    (visit === undefined ||
      command.type === VISITOR_USE ||
      command.type === VISITOR_REFEREE ||
      command.type === VISITOR_PLAY ||
      roomSpeech) &&
    behavior !== undefined &&
    ports.perception !== undefined
      ? roomSpeech
        ? speechPolicy
        : await ports.perception.policyFor(worldScope)
      : undefined;
  const beliefs =
    perception !== undefined ? await ports.perception?.beliefPolicyFor?.(worldScope) : undefined;
  const relationships =
    perception !== undefined
      ? await ports.perception?.relationshipPolicyFor?.(worldScope)
      : undefined;
  // A decision reads its actor's learned cognition only in a world whose declared actors learn: one
  // that declares perception and does not opt out of learning. The playground declares no perception.
  const learners =
    beliefs === undefined ? [] : (perception?.actors ?? []).filter((id) => learningOn(beliefs, id));
  const journalRequest: JournalExecuteRequest = {
    authorization,
    command,
    commandBytes,
    route,
    authorityDecision,
    events: [],
    dispatches: [],
    stableResult:
      authorityDecision.reasonCode === undefined
        ? null
        : { status: "denied", reasonCode: authorityDecision.reasonCode },
    projectionDelta: null,
  };
  const fields = command.payload;
  const recipientId = command.attribution.effectiveActorId;
  const lead =
    ["social.lead", "social.follow", "social.refuse"].includes(command.type) &&
    recipientId &&
    fields !== null &&
    typeof fields === "object" &&
    "guideId" in fields &&
    typeof fields.guideId === "string" &&
    fields.guideId.length <= 512 &&
    "invitationId" in fields &&
    typeof fields.invitationId === "string" &&
    fields.invitationId.length <= 512
      ? {
          guideId: fields.guideId,
          invitationId: fields.invitationId,
          recipientId,
          perceptionId: perceptionIdOf(`${fields.invitationId}:event:0`, recipientId),
        }
      : undefined;
  const learning =
    request.clockCommand === undefined && (learners.length > 0 || lead)
      ? { actorIds: learners, ...(lead ? { lead } : {}) }
      : undefined;
  const pick =
    ports.utilityRun && ports.journal.recordUtilityAnswer && behavior?.policy.utility
      ? ports.utilityRun(behavior.policy.utility)
      : undefined;
  const execute = () =>
    ports.journal.executeWorldCommand(
      journalRequest,
      (locked) => {
        if (
          changesetId !== undefined &&
          (!locked.physicalBranch || !locked.branchAuthoringAuthorized)
        )
          throw new TrustedCommandIdRefusedError(command.commandId);
        if (
          request.previewStep &&
          (!locked.physicalBranch || locked.clockPolicy?.running !== false)
        )
          throw new BranchRefusedError("branch_clock_running");
        const anchor = locked.visitorAnchor;
        if (visit) {
          if (anchor === undefined || !ports.visitors)
            throw new TypeError("visitor action requires an authorized anchor");
          if (locked.packContentHash !== ports.visitors.contentHash)
            throw new WorldBehaviorMismatchError(
              locked.packContentHash,
              ports.visitors.contentHash,
            );
        }
        if (request.clockCommand !== undefined) {
          if (request.trustedWallTime === undefined)
            throw new TypeError("trusted clock wall time required");
          return runClock(journalRequest, request.clockCommand, request.trustedWallTime(), locked);
        }
        if (ruleControl !== undefined) {
          return appendControl(journalRequest, locked, RULE_CONTROL_CHANGED, ruleControl);
        }
        if (goneThing !== undefined) return withdrawGone(journalRequest, locked, goneThing);
        if (behavior === undefined) throw new TypeError("a denied command never runs the kernel");
        const folded: FoldedLearned =
          learning === undefined || beliefs === undefined || locked.learned === undefined
            ? {}
            : foldLearned(learning.actorIds, locked.learned, beliefs);
        const append = runKernel(
          journalRequest,
          behavior,
          kernel,
          locked,
          request.runAt,
          perception === undefined
            ? undefined
            : {
                policy: perception,
                ...(beliefs === undefined ? {} : { beliefs }),
                ...(relationships === undefined ? {} : { relationships }),
              },
          folded.cognition,
          request.ruleFiringId,
          ports.branchAuthoringDefinitions,
          request.previewStep !== undefined || request.previewAccounting === true,
          request.previewPrefix,
          request.previewStartRevision,
          request.previewRoots,
          visit && anchor !== undefined && ports.visitors
            ? {
                run: (state, senses) => visit(anchor, { state, senses }),
                installed: locked.brought?.length
                  ? {
                      ...ports.visitors,
                      policy: withBrought(ports.visitors.policy, locked.brought),
                    }
                  : ports.visitors,
                speechPolicy,
                referee: ports.referee,
                decision: locked.refereeDecision,
              }
            : undefined,
          placementPolicy,
          pick,
        );
        if (request.previewStep && append.continuation) {
          return {
            outcome: "rejected",
            events: [],
            stableResult: {
              status: "refused",
              refusal: {
                code: "preview_step_budget",
                path: "payload",
              },
            },
            projectionDelta: null,
          };
        }
        return folded.failure === undefined
          ? append
          : { ...append, learnedReadFailure: folded.failure };
      },
      learning,
      changesetId,
      request.previewStep,
      visit ? ports.visitors?.policy : placementPolicy,
    );
  const result = await execute().catch(async (error: unknown) => {
    if (error instanceof UtilityPrepared && ports.journal.recordUtilityAnswer) {
      const decisions = await error.resolve();
      await ports.journal.recordUtilityAnswer(journalRequest, encodeUtilityDecisions(decisions));
      return execute();
    }
    if (!(error instanceof RefereePrepared) || !ports.referee || !ports.journal.recordRefereeAnswer)
      throw error;
    // The committed pending receipt owns the call. Persist the answer before reacquiring
    // partition locks so a settlement conflict can resume without repeating inference.
    const answer = await ports.referee.dispatch(
      { ...error.prepared, partitionId: request.route.partitionId },
      error.anchor,
    );
    await ports.journal.recordRefereeAnswer(journalRequest, answer);
    return execute();
  });
  return {
    commandId: command.commandId,
    outcome: result.outcome === "rejected" ? "rejected" : "committed",
    value: restoreWorldCommandValue(result.value),
    events: result.events,
  };
}

type FoldedLearned = Readonly<{ cognition?: LearnedCognition; failure?: LearnedReadFailure }>;

/**
 * Folds what the journal read into the kernel's learned input, as the scenario engine does. A fold
 * that refuses the rows (two revisions of one belief, an entry the kernel would not admit) leaves the
 * command's decisions with no learned cognition, never the command uncommitted.
 */
function foldLearned(
  actorIds: readonly string[],
  learned: StoredLearnedCognition,
  policy: BeliefPolicy,
): FoldedLearned {
  try {
    return {
      cognition: worldLearnedCognition(actorIds, learned.beliefs, learned.episodes, policy),
    };
  } catch (error) {
    if (error instanceof Error) return { failure: "fold-refused" };
    throw error;
  }
}

/** Restores typed clock metadata from the journal's JSON result without losing bigint values. */
export function restoreWorldCommandValue(value: unknown): WorldCommandValue {
  const result = value as WorldCommandValue;
  if (result.status !== "committed" || result.clockPolicy === undefined) return result;
  try {
    return {
      ...result,
      clockPolicy: decodeTimelineClockPolicy(decodeCanonicalNode(result.clockPolicy)),
    };
  } catch (error) {
    if (error instanceof TypeError || error instanceof CanonicalNodeError)
      throw new PartitionStateIntegrityError("malformed-document");
    throw error;
  }
}

function runClock(
  request: JournalExecuteRequest,
  control: ClockCommand,
  wallTime: bigint,
  locked: LockedPartitionState,
): WorldCommandAppend {
  if (locked.clockPolicy === undefined)
    throw new PartitionStateIntegrityError("malformed-document");
  const clockPolicy = transitionTimelineClockPolicy(
    locked.clockPolicy,
    control,
    headOf(locked).simulationTime,
    wallTime,
  );
  return appendControl(
    request,
    locked,
    CLOCK_POLICY_CHANGED,
    {
      reason: request.command.type,
      previousVersion: locked.clockPolicy.version.toString(),
      clockPolicy: encodeCanonicalNode(clockPolicy),
    },
    clockPolicy,
  );
}

/** A locked partition's state as far as its own fields go (revision, time, ids), never its things. */
function headOf(locked: LockedPartitionState): WorldState {
  return locked.live?.head ?? locked.document.state;
}

function controlEventId(request: JournalExecuteRequest) {
  return decodeOpaqueId(`${request.command.commandId}:event:0`, "EventId");
}

type Settlement = Parameters<typeof settleVisitorSenses>[0];
type SenseResult = Extract<ReturnType<typeof settleVisitorSenses>, { ok: true }>;

function visitorRefusal({ code, reason }: { code: string; reason: string }): WorldCommandAppend {
  return {
    outcome: "rejected",
    visitorDenial: code,
    events: [],
    projectionDelta: null,
    stableResult: { status: "refused", refusal: { code, path: "payload", reason } },
  };
}

/** The world's own `visitor.withdrawn`: the journal's check says whether it may. */
function withdrawGone(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  thing: ObjectId,
): WorldCommandAppend {
  if (locked.continuation !== undefined)
    throw new WorldContinuationPendingError(
      request.command.commandId,
      locked.continuation.commandId,
    );
  const { state } = locked.document;
  const withdrawn = withdrawThing(state, locked.brought ?? [], thing, locked.withdrawal);
  if (!withdrawn.ok) {
    // No visitor asked, so there is no visitor's denial to record.
    const { visitorDenial: _, ...refused } = visitorRefusal(withdrawn);
    return refused;
  }
  return appendControl(
    request,
    locked,
    VISITOR_WITHDRAWN,
    withdrawn.payload,
    undefined,
    withdrawn.payload.spaceId,
    state.simulationTime,
    undefined,
    undefined,
    [],
    undefined,
    withdrawn.next,
  );
}

function refereeDeathEvents(
  state: WorldState,
  objectId: ObjectId,
  commandId: CommandId,
  attribution: AttributionEnvelope,
  behavior: WorldBehaviorPack,
): WorldSemanticEvent[] {
  const { tenantId, worldId, timelineId, partitionId, simulationTime } = state;
  function scope(offset: number) {
    const eventIndex = Number(state.revision) + offset;
    if (!Number.isSafeInteger(eventIndex)) throw new RangeError("Event index exhausted");
    return {
      schemaVersion: 1 as const,
      tenantId,
      worldId,
      timelineId,
      partitionId,
      simulationTime,
      attribution,
      commandId,
      eventIndex,
      eventId: createDeterministicIdSource({
        commandId,
        eventIndex,
        randomStream: WORLD_COMMAND_ID_STREAM,
      }).next("EventId"),
      policyVersions: { routine: behavior.policy.version },
    };
  }
  const events: WorldSemanticEvent[] = [
    {
      ...scope(0),
      type: "lifecycle.died",
      payload: { objectId, cause: "health", health: 0 },
    },
  ];
  const intent = requestSuccessorIntent(state, behavior.policy, objectId);
  if ("successorId" in intent)
    events.push({
      ...scope(1),
      type: "lifecycle.successor-intended",
      payload: { objectId, successorId: intent.successorId, rule: intent.rule },
    });
  return events;
}

function appendControl(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  type:
    | typeof CLOCK_POLICY_CHANGED
    | typeof RULE_CONTROL_CHANGED
    | typeof VISITOR_SENSE
    | typeof VISITOR_TRANSITION
    | typeof VISITOR_REFEREE
    | typeof VISITOR_USE
    | typeof VISITOR_MEDIA
    | typeof VISITOR_BROUGHT
    | typeof VISITOR_WITHDRAWN
    | typeof VISITOR_SPEECH
    | typeof VISITOR_COMMONS,
  payload: object | null,
  clockPolicy?: TimelineClockPolicy,
  visitorSpaceId?: SpaceId,
  simulationTime = headOf(locked).simulationTime,
  movement?: Extract<ReturnType<typeof movePossessions>, { ok: true }>,
  settlement?: Omit<Settlement, "firstEventIndex">,
  lifecycle: readonly WorldSemanticEvent[] = [],
  refereeTargetId?: ObjectId,
  /** The state the act made, when it changed the world otherwise than by `movement`. */
  changed?: WorldState,
  /** The schedules the act left, when it ended some. */
  remaining?: LockedPartitionState["document"]["schedules"],
  /** What the visitor put down first; `changed` holds the state it left. */
  putDown?: ReturnType<typeof putDownPossessions>,
): WorldCommandAppend {
  const route = request.route;
  if (route === undefined) throw new TypeError("control command route required");
  const envelope = {
    ...route,
    simulationTime,
    correlationId: request.command.context.correlationId,
    attribution: {
      ...request.command.attribution,
      authorityDecisionId: request.authorityDecision.authorityDecisionId,
    },
    ...(request.command.attribution.principalId === undefined
      ? {}
      : { principalId: request.command.attribution.principalId }),
    policyVersions: clockPolicy === undefined ? {} : { clock: clockPolicy.version.toString() },
  };
  const events: JournalEventDraft[] = [];
  const nextEventId = () =>
    decodeOpaqueId(`${request.command.commandId}:event:${events.length}`, "EventId");
  const journalMobility = (payload: NonNullable<typeof movement>["payload"]) =>
    events.push({
      ...envelope,
      schemaVersion: 2,
      eventId: nextEventId(),
      type: VISITOR_MOBILITY,
      policyVersions: Object.fromEntries(
        payload.versions.map((v) => [v.policyId, v.policyVersion]),
      ),
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payloadHash: computePayloadHash(payload),
      payload,
    });
  putDown?.payloads.forEach(journalMobility);
  if (payload !== null)
    events.push({
      ...envelope,
      schemaVersion: 2,
      eventId: nextEventId(),
      type,
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payloadHash: computePayloadHash(payload),
      payload,
    });
  if (movement) journalMobility(movement.payload);
  for (const event of lifecycle)
    events.push(draftOf(request, event.attribution, event, events.length, lifecycle));
  // The public receipt must not reveal how many other visitors heard the act.
  const eventCount = events.length;
  const dispatches = lifecycle.length ? worldReactionDispatches(request, events) : undefined;
  const sensory = settlement && settleVisitorSenses({ ...settlement, firstEventIndex: eventCount });
  if (sensory) {
    if (!sensory.ok) return visitorRefusal(sensory);
    for (const draft of sensory.events) events.push({ ...envelope, ...draft });
  }
  verifyJournalRequest({ ...request, events }, JOURNAL_EVENT_REGISTRY);
  const next = movement?.next ?? changed;
  const mobility = (movement ?? putDown)?.evidence;
  const live = next ? locked.live?.move(next, remaining) : locked.live?.unchanged();
  const state =
    live?.state ??
    encodePartitionState(
      next
        ? { ...locked.document, state: next, ...(remaining && { schedules: remaining }) }
        : locked.document,
    );
  return {
    outcome: "committed",
    events,
    ...(clockPolicy === undefined ? {} : { clockPolicy }),
    state,
    ...(live && { rowChanges: live.rowChanges }),
    ...(dispatches && { dispatches }),
    ...(lifecycle.length && {
      startingThings: thingsBefore(lifecycle, thingsOf(versionOf(locked.document.state))),
    }),
    schedules: lifecycle.length
      ? scheduleChanges(locked.schedules, state.schedules)
      : { done: [], put: [] },
    continuation:
      locked.continuation === undefined
        ? null
        : encodeWorldContinuation(locked.continuation.record),
    stableResult: {
      status: "committed",
      revision: state.revision.toString(),
      simulationTime: simulationTime.toString(),
      complete: locked.continuation === undefined,
      eventCount,
      ...(settlement?.action.kind === "listen" &&
        settlement.policy.standingSounds?.length && {
          sounds: audibleStandingSounds(
            settlement.policy,
            settlement.spaceId,
            new Set(burningSpaces(settlement.current.state, settlement.senses)),
            settlement.current.state,
          ),
        }),
      ...(sensory?.found.length ? { found: sensory.found } : {}),
      ...(sensory?.changes.length ? { soundChanges: sensory.changes } : {}),
      ...(visitorSpaceId === undefined ? {} : { visitorSpaceId }),
      ...(refereeTargetId && { refereeTargetId }),
      ...(movement ? { inventory: movement.inventory } : {}),
      stateHash: state.stateHash,
      ...(clockPolicy === undefined ? {} : { clockPolicy: encodeCanonicalNode(clockPolicy) }),
    },
    ...(mobility && { mobility }),
    projectionDelta:
      next && (type !== VISITOR_REFEREE || locked.revision.toString() !== state.revision.toString())
        ? { fromRevision: locked.revision.toString(), toRevision: state.revision.toString() }
        : null,
  };
}

function countDispatchIntents(intents: readonly JournalDispatchIntent[]) {
  const counts: Record<JournalDispatchIntent["channel"], number> = {
    "world-reactions": 0,
    "cognitive-indexing": 0,
    "external-effects": 0,
  };
  for (const intent of intents) counts[intent.channel] += 1;
  return counts;
}

function totalRandomDraws(state: WorldKernelInput["randomState"]): string {
  return Object.values(state)
    .reduce((sum, stream) => sum + stream.draws, 0n)
    .toString();
}

/** Each thing in both states, as it was and as it is. */
function* thingPairs(before: WorldState, after: WorldState): Iterable<ThingPair> {
  const next = new Map(after.entities.map((entity) => [entity.objectId, entity]));
  for (const entity of before.entities) {
    const updated = next.get(entity.objectId);
    if (updated) yield [entity, updated];
  }
}

type ThingPair = readonly [before: WorldEntity, after: WorldEntity];

function exceedsMobilityCeiling(
  things: Iterable<ThingPair>,
  policy: InstalledVisitorPolicy["policy"],
) {
  if (!policy.mobility) return false;
  const ceilings = new Map(policy.mobility.archetypes.map(({ id, mobility }) => [id, mobility]));
  for (const [entity, updated] of things)
    if (
      visitorItemById(policy, entity.objectId) !== undefined &&
      exceedsCeiling(entity, updated, ceilings)
    )
      return true;
  return false;
}

function exceedsCeiling(
  entity: WorldEntity,
  updated: WorldEntity,
  ceilings: ReadonlyMap<string, string>,
): boolean {
  const profile = ceilings.get(entity.archetypeId.split("@")[0]!);
  if (!profile && entity.containment?.kind !== "object" && updated.containment?.kind !== "object")
    return false;
  if (updated.containment?.kind !== entity.containment?.kind) return true;
  const ceiling = profile ?? "anchored";
  if (entity.spaceId !== updated.spaceId) return ceiling !== "world";
  return (
    ceiling === "anchored" &&
    (updated.containment?.containerId !== entity.containment?.containerId ||
      updated.pose.frameId !== entity.pose.frameId ||
      updated.pose.frameVersion !== entity.pose.frameVersion ||
      entity.pose.coordinates.some(
        (coordinate, index) => updated.pose.coordinates[index] !== coordinate,
      ))
  );
}

type ThingChange = readonly [before: WorldEntity | undefined, after: WorldEntity | undefined];

/** Every thing of either state, as it was and as it is. */
function* everyThing(before: WorldState, after: WorldState): Iterable<ThingChange> {
  const next = new Map(after.entities.map((entity) => [entity.objectId, entity]));
  for (const entity of before.entities) {
    yield [entity, next.get(entity.objectId)];
    next.delete(entity.objectId);
  }
  for (const entity of next.values()) yield [undefined, entity];
}

/** The things an act on a live world changed, made or removed, and everything possessed. */
function* possessionsAndChanges(
  live: LivePartition,
  world: LiveWorld,
  holdings: VisitorHoldings,
): Iterable<ThingChange> {
  for (const { table, before, after } of live.changes())
    if (table === "thing")
      yield [before as WorldEntity | undefined, after as WorldEntity | undefined];
  for (const thing of world.within(holdings.possessions.map(({ objectId }) => objectId)))
    yield [thing, thing];
}

// Kernel parents stop at an inventory root. Only visitor commands may change that subtree.
function changesPossessions(
  things: Iterable<ThingChange>,
  before: ThingLookup,
  holdings: VisitorHoldings,
) {
  const held = new Set<string>(holdings.possessions.map(({ objectId }) => objectId));
  function possessed(id: string | undefined) {
    while (id !== undefined) {
      if (held.has(id)) return true;
      id = before(id)?.containment?.containerId;
    }
    return false;
  }
  for (const [entity, after] of things) {
    const updated = after?.lifecycle?.status === "retired" ? undefined : after;
    if (
      entity &&
      (!updated ||
        updated.spaceId !== entity.spaceId ||
        updated.containment?.kind !== entity.containment?.kind ||
        updated.containment?.containerId !== entity.containment?.containerId ||
        (!entity.conversationMode && updated.conversationMode)) &&
      possessed(entity.objectId)
    )
      return true;
    const parent = updated?.containment?.containerId;
    if (parent !== entity?.containment?.containerId && possessed(parent)) return true;
  }
  return false;
}

/** Every text in `value`, at any depth, with the names of its fields. */
function* textsIn(value: unknown): Iterable<string> {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const item of value) yield* textsIn(item);
  else if (typeof value === "object" && value !== null)
    for (const [name, item] of Object.entries(value)) {
      yield name;
      yield* textsIn(item);
    }
}

/** Everything a world's perception policy names: whoever perceives, and what its rules are about. */
export function perceptionNames({ actors, policy }: WorldPerceptionPolicy): Iterable<string> {
  return textsIn([actors, policy]);
}

/**
 * What a visitor's act on a live world reads (#1964): the room they are in, or enter by, and the one
 * they move to; and, wherever they are, the things the act names, what its visitor and whoever it
 * gives to hold, what burns, what sounds, and whoever the world's perception policy names. The kernel's
 * place adds every actor, and what is inside the things the act names or those people hold.
 * `undefined` for an act that makes or removes things or tends plants, and for a referee's, which
 * read the world whole.
 */
function visitorPlace(
  command: CommandEnvelope<string, unknown>,
  policy: InstalledVisitorPolicy["policy"],
  locked: LockedPartitionState,
  personaId: string,
  world: Pick<WorldState, "commons" | "simulationTime">,
  perceivers: readonly (WorldPerceptionPolicy | undefined)[],
): PlaceSeeds | undefined {
  const payload = command.payload as { readonly action?: unknown; readonly exit?: unknown };
  const named = new Set<string>();
  switch (command.type) {
    case VISITOR_COMMONS: {
      const action = payload.action as VisitorCommonsAction;
      if (isVisitorPlotAction(action) || isVisitorTradeAction(action)) return undefined;
      break;
    }
    case VISITOR_MOBILITY:
    case VISITOR_SENSE:
    case VISITOR_USE:
    case VISITOR_PLAY:
      for (const text of textsIn(payload)) named.add(text);
      break;
    case "visitor.join":
    case "visitor.move":
    case "visitor.say":
    case "visitor.emote":
    case "visitor.whisper":
      break;
    default:
      return undefined;
  }
  const anchor = locked.visitorAnchor ?? undefined;
  const spaces = [anchor ?? policy.entrySpaceId];
  if (command.type === "visitor.move" && anchor !== undefined)
    // The rooms visitors build have exits too.
    for (const { id, exits } of commonsVisitorMap(
      policy,
      world.commons,
      personaId,
      world.simulationTime,
      anchor,
    ).spaces)
      if (id === anchor)
        for (const { name, to } of exits) if (name === payload.exit) spaces.push(to);
  const referenced = new Set<string>();
  const receivers = new Set(named).add(personaId);
  for (const { objectId, holder } of locked.holdings?.possessions ?? [])
    if (receivers.has(holder.kind === "persona" ? holder.personaId : holder.objectId))
      named.add(objectId);
  for (const id of locked.visitorSenses?.burning ?? []) referenced.add(id);
  for (const { entityId } of policy.standingSounds ?? [])
    if (entityId !== undefined) referenced.add(entityId);
  for (const perceiver of perceivers)
    if (perceiver) for (const name of perceptionNames(perceiver)) referenced.add(name);
  return { spaces, named: [...named], referenced: [...referenced] };
}

function runKernel(
  request: JournalExecuteRequest,
  behavior: WorldBehaviorPack,
  kernel: WorldKernel,
  locked: LockedPartitionState,
  runAt?: bigint,
  perception?: {
    readonly policy: WorldPerceptionPolicy;
    readonly beliefs?: BeliefPolicy;
    readonly relationships?: RelationshipPolicy;
  },
  learned?: LearnedCognition,
  ruleFiringId?: RuleFiringId,
  authoringDefinitions?: WorldKernelInput["branchAuthoringDefinitions"],
  previewAccounting = false,
  previewPrefix: readonly unknown[] = [],
  previewStartRevision?: string,
  previewRoots?: readonly CommandId[],
  visit?: {
    referee: WorldCommandPorts["referee"];
    decision: { prepared: PreparedReferee; answer: RefereeAnswer } | undefined;
    run: (
      state: WorldState,
      senses: Settlement["senses"],
    ) => ReturnType<ReturnType<typeof visitorAction>>;
    installed: InstalledVisitorPolicy;
    speechPolicy: WorldPerceptionPolicy | undefined;
  },
  placementPolicy?: InstalledVisitorPolicy["policy"],
  pick?: UtilityPick,
): WorldCommandAppend {
  if (locked.packContentHash !== behavior.contentHash) {
    throw new WorldBehaviorMismatchError(locked.packContentHash, behavior.contentHash);
  }
  const { command, authorityDecision } = request;
  // The journal attribution of this command's events: its own, sealed with its own decision.
  const attribution = decodeAttributionEnvelope({
    ...command.attribution,
    authorityDecisionId: authorityDecision.authorityDecisionId,
  });
  // A chunk resumes the origin call: the kernel binds the continuation to that call's command,
  // attribution, ID seed and kept random state, so the chunk passes exactly those.
  const open = locked.continuation;
  if (open !== undefined && (visit || open.commandId !== command.commandId)) {
    throw new WorldContinuationPendingError(command.commandId, open.commandId);
  }
  if (open === undefined && isContinuationCommand(command)) {
    throw new WorldContinuationPendingError(command.commandId, undefined);
  }
  // The rule's receipt identifies the firing independently of when it reaches this partition.
  // Only its kernel input binds the revision protected by the command transaction's lock.
  // An owner that keeps the partition live hands the kernel its live world, so the act decodes and
  // encodes only what it touches; whichever act comes first opens it, which checks the whole state. A
  // visitor's act reads the visitor's place (`visitorPlace`) and stores its clock only with a change of
  // its own. A kernel a test supplies runs on a state of its own, as it always did.
  const live = kernel === executeWorldKernel ? locked.live : undefined;
  let world: LiveWorld | undefined;
  try {
    world = live?.begin(behavior);
  } catch (error) {
    if (!(error instanceof WholeWorldRefused)) throw error;
    // What the kernel answers when it is handed the state whole.
    const { code, path, check } = error.refusal;
    return {
      outcome: "rejected",
      ...(visit && { visitorDenial: "unavailable" }),
      events: [],
      projectionDelta: null,
      stableResult: {
        status: "refused",
        refusal: {
          code: String(code),
          path: String(path),
          ...(check === undefined ? {} : { check: String(check) }),
        },
      },
    };
  }
  const run: WorldKernel =
    world === undefined
      ? kernel
      : (input) => {
          const outcome = executeWorldKernel(input, { mode: "production", live: world });
          // Only a live world that does not hold its own state is refused there: a defect of the
          // owner's memory, never the command's answer.
          if (!outcome.ok && outcome.error.path.startsWith("options.live"))
            throw new TypeError("the live world refused its own state");
          return outcome;
        };
  const isRuleCommand =
    ruleFiringId !== undefined && command.commandId === ruleCommandId(ruleFiringId);
  const bindLockedRevision = isRuleCommand || locked.branchAuthoringAuthorized === true;
  const kernelCommand =
    open?.record.originCommand ??
    (bindLockedRevision
      ? { ...command, expected: { partitionRevision: headOf(locked).revision } }
      : command);
  const kernelAttribution = open?.record.attribution ?? attribution;
  const { schedules, randomState } = locked.document;
  const inputOf = (
    kernelCommand: CommandEnvelope<string, unknown>,
    state: WorldState,
  ): WorldKernelInput =>
    ({
      ...(request.route === undefined ? {} : { authorizedSpaceId: request.route.spaceId }),
      partition: {
        schemaVersion: 1,
        partitionId: state.partitionId,
        revision: state.revision,
        state,
      },
      input: { kind: "command", command: kernelCommand },
      simulationTime: state.simulationTime,
      attribution: kernelAttribution,
      policies: {
        schemaVersion: 1,
        policyVersions: { routine: behavior.policy.version },
        policy: behavior.policy,
      },
      pack: {
        schemaVersion: 1,
        packId: behavior.packId,
        packVersion: behavior.packVersion,
        pack: behavior,
      },
      randomState: restoreNamedRandomState(randomState),
      ids: createDeterministicIdSource({
        commandId: kernelCommand.commandId,
        eventIndex: 0,
        randomStream: WORLD_COMMAND_ID_STREAM,
      }),
      schedules,
      policyProposalAuthorized: locked.policyProposalAuthorized,
      ...(locked.branchAuthoringAuthorized
        ? {
            branchAuthoringAuthorized: true,
            branchAuthoringDefinitions: authoringDefinitions,
            branchPriorRule: locked.branchPriorRule,
          }
        : {}),
      ...(locked.livePromotionAuthorized
        ? {
            livePromotionAuthorized: true as const,
            branchPriorRule: locked.branchPriorRule,
            branchAuthoringDefinitions: authoringDefinitions,
          }
        : {}),
      ...(open === undefined ? {} : { continuation: open.record.continuation }),
      // Fixed for the command, like scripted cognition; the kernel binds neither into a continuation.
      ...(learned === undefined ? {} : { learnedCognition: learned }),
      ...(locked.witnessedLead === undefined ? {} : { witnessedLead: locked.witnessedLead }),
    }) as unknown as WorldKernelInput;
  // On a live world, `state` names its version and holds only its own fields until read whole.
  let state = world?.current ?? locked.document.state;
  let moved = false;
  if (open === undefined && runAt !== undefined && runAt > state.simulationTime) {
    // A pure lazy advance probes the span: with only `time.advanced` in it, no boundary lies there
    // and the command's own events carry canonical time to `runAt`.
    const trial = world?.hold();
    let probe: ReturnType<WorldKernel>;
    try {
      probe = run(
        inputOf(
          {
            ...command,
            commandId: decodeOpaqueId(`${command.commandId}:time`, "CommandId"),
            type: "world.advance",
            expected: { partitionRevision: state.revision },
            payload: {
              schemaVersion: 1,
              targetTime: runAt,
              ...DUE_WORK_ADVANCE_BUDGET,
              lazy: true,
            },
          } as CommandEnvelope<string, unknown>,
          state,
        ),
      );
    } finally {
      trial?.undo();
    }
    // Work due by then is pending too, though a lazy advance passes over it: another writer may
    // have left some since `runAt` was decided.
    if (
      !probe.ok ||
      probe.result.events.some((event) => event.type !== "time.advanced") ||
      schedules.some((item) => item.dueAt <= runAt)
    )
      throw new WorldTimeWorkPendingError(runAt);
    world?.moveClock(runAt as SimTimeMs);
    state = world?.current ?? createWorldState({ ...state, simulationTime: runAt as SimTimeMs });
    moved = true;
  }
  const basis = world?.version() ?? versionOf(state);
  if (visit) {
    const seeds =
      live &&
      visitorPlace(
        command,
        visit.installed.policy,
        locked,
        authorityDecision.inputs.personaId!,
        state,
        [visit.speechPolicy, perception?.policy],
      );
    state = live && seeds ? live.place(seeds) : basis.state();
    const senses = locked.visitorSenses ?? emptyVisitorSenses;
    const result = visit.run(state, senses);
    if (!result.ok)
      return {
        outcome: "rejected",
        ...(result.code === "entry-denied" ||
        result.code === "too-dark" ||
        command.type === VISITOR_SENSE ||
        command.type === VISITOR_COMMONS ||
        command.type === VISITOR_MOBILITY ||
        command.type === VISITOR_USE ||
        command.type === VISITOR_REFEREE ||
        command.type === VISITOR_PLAY ||
        command.type === VISITOR_BRING ||
        command.type === VISITOR_WITHDRAW
          ? { visitorDenial: result.code }
          : {}),
        events: [],
        projectionDelta: null,
        stableResult: {
          status: "refused",
          refusal: { code: result.code, path: "payload", reason: result.reason },
        },
      };
    const holdings = locked.holdings;
    const { maximumPlayers } = visit.installed.policy;
    if (result.transition?.kind === "joined" && maximumPlayers !== undefined) {
      if (!locked.visitorListeners) throw new TypeError("placed visitors unavailable");
      // Counted as the journal knows them: people who share a persona are each a player.
      const { principalId, worldMembershipId, personaId } = authorityDecision.inputs;
      const others = locked.visitorListeners.filter(
        (visitor) =>
          visitor.principalId !== principalId ||
          visitor.worldMembershipId !== worldMembershipId ||
          visitor.personaId !== personaId,
      );
      // The journal records a full world as a policy denial; the caller gets its own code.
      if (others.length >= maximumPlayers)
        return {
          ...visitorRefusal({
            code: "world-full",
            reason: "This world has no room for another player.",
          }),
          visitorDenial: "policy-denied",
        };
    }
    if (result.speech) {
      const recipient = result.speech.recipientPersonaId;
      const character = result.speech.recipientActorId ?? result.speech.speakerActorId;
      if (
        (recipient !== undefined &&
          (recipient === authorityDecision.inputs.personaId ||
            holdings?.presentRecipient?.recipientPersonaId !== recipient)) ||
        (character !== undefined && !characterPresent(state, result.spaceId, character))
      )
        return {
          outcome: "rejected",
          visitorDenial: "absent",
          events: [],
          projectionDelta: null,
          stableResult: {
            status: "refused",
            refusal: {
              code: "absent",
              path: "payload.recipient",
              reason: "Recipient unavailable.",
            },
          },
        };
      const witnessed = witnessedSpeech(
        result.speech,
        result.spaceId,
        state,
        authorityDecision.inputs.personaId!,
        visit.speechPolicy,
      );
      const append = appendControl(
        request,
        locked,
        VISITOR_SPEECH,
        {
          ...witnessed,
          ...(recipient !== undefined ? holdings?.presentRecipient : {}),
        },
        undefined,
        result.spaceId,
        state.simulationTime,
      );
      if (!perception || (witnessed.kind === "whisper" && character === undefined)) return append;
      try {
        return {
          ...append,
          perceptions: {
            ...perception,
            perceptions: perceiveVisitorSpeech(
              state,
              visitorSpeechSource(witnessed, append.events[0]!.eventId, command.commandId),
              perception.policy,
              { seekingFood: perception.relationships?.relationships === true },
            ),
            end: {
              commandId: command.commandId,
              simulationTime: cognitionTime(state.simulationTime),
            },
          },
        };
      } catch {
        // Leave drafts absent for recovery, as for kernel commands.
        return { ...append, perceptions: perception };
      }
    }
    const { policy } = visit.installed;
    const { spaceId } = result;
    const principalId = request.authorization.principalId;
    const personaId = authorityDecision.inputs.personaId!;
    if (result.play) {
      const played = decideVisitorMedia(
        policy,
        { state, possessions: holdings?.possessions ?? [] },
        { personaId, spaceId, senses },
        result.play.target,
      );
      if (!played.ok) return visitorRefusal(played);
      const { objectId, kind, text, assetId, mediaId } = played.media;
      const append = appendControl(
        request,
        locked,
        VISITOR_MEDIA,
        mediaId !== undefined
          ? { objectId, spaceId, kind, mediaId }
          : { objectId, spaceId, kind, text, ...(assetId !== undefined && { assetId }) },
        undefined,
        spaceId,
        state.simulationTime,
      );
      if (!perception) return append;
      try {
        return {
          ...append,
          perceptions: {
            ...perception,
            perceptions: perceiveVisitorUse(
              state,
              {
                eventId: append.events[0]!.eventId,
                commandId: command.commandId,
                targetId: objectId,
                spaceId,
                type: VISITOR_MEDIA,
                modality: mediaModality(kind),
              },
              perception.policy,
              { seekingFood: perception.relationships?.relationships === true },
            ),
            end: {
              commandId: command.commandId,
              simulationTime: cognitionTime(state.simulationTime),
            },
          },
        };
      } catch {
        // Leave drafts absent for recovery, as for kernel commands.
        return { ...append, perceptions: perception };
      }
    }
    if (result.bring) {
      const brought = bringThing(
        policy,
        visit.installed.spaceDefinitions ?? [],
        state,
        locked.brought ?? [],
        locked.bringing?.item === result.bring.item ? locked.bringing : undefined,
        personaId,
        spaceId,
      );
      if (!brought.ok) return visitorRefusal(brought);
      const append = appendControl(
        request,
        locked,
        VISITOR_BROUGHT,
        brought.payload,
        undefined,
        spaceId,
        state.simulationTime,
        undefined,
        undefined,
        [],
        undefined,
        brought.next,
      );
      // The receipt names the new thing, so the player can carry, hide, put down or give it.
      const receipt = append.stableResult as Record<string, unknown>;
      return receipt.status === "committed"
        ? { ...append, stableResult: { ...receipt, brought: brought.payload.objectId } }
        : append;
    }
    if (result.withdraw) {
      const withdrawn = withdrawThing(
        state,
        locked.brought ?? [],
        result.withdraw.thing,
        locked.withdrawal,
      );
      if (!withdrawn.ok) return visitorRefusal(withdrawn);
      return appendControl(
        request,
        locked,
        VISITOR_WITHDRAWN,
        withdrawn.payload,
        undefined,
        withdrawn.payload.spaceId,
        state.simulationTime,
        undefined,
        undefined,
        [],
        undefined,
        withdrawn.next,
      );
    }
    if (result.transition?.kind === "left") {
      if (!holdings) throw new TypeError("visitor inventory unavailable");
      const putDown = putDownPossessions(state, holdings.possessions, personaId, spaceId);
      return appendControl(
        request,
        locked,
        VISITOR_TRANSITION,
        witnessedVisit(result.transition, state),
        undefined,
        undefined,
        state.simulationTime,
        undefined,
        undefined,
        [],
        undefined,
        putDown?.next,
        undefined,
        putDown,
      );
    }
    const worldMembershipId = authorityDecision.inputs.worldMembershipId!;
    const current = { state, possessions: holdings?.possessions ?? [] };
    const listenerAnchors = locked.visitorListeners ?? [];
    const listeners =
      result.transition?.kind === "moved"
        ? listenerAnchors.map((listener) =>
            listener.personaId === personaId &&
            listener.principalId === principalId &&
            listener.worldMembershipId === worldMembershipId
              ? { ...listener, spaceId }
              : listener,
          )
        : listenerAnchors;
    const settlement = {
      policy,
      current,
      senses,
      principalId,
      personaId,
      worldMembershipId,
      spaceId,
      commandId: command.commandId,
      listeners,
    };
    if (result.sense)
      return appendControl(
        request,
        locked,
        VISITOR_SENSE,
        null,
        undefined,
        spaceId,
        state.simulationTime,
        undefined,
        { ...settlement, action: result.sense },
      );
    if (result.commons) {
      // Plot and trade actions need no commons policy or role: any joined visitor may farm an
      // open plot and trade its goods.
      const decision = isVisitorPlotAction(result.commons)
        ? decideVisitorPlot(
            behavior.policy,
            state,
            {
              personaId,
              spaceId,
              sourceOf: (operand) =>
                resolveVisitorSource(policy, current, { personaId, spaceId, senses }, operand),
            },
            result.commons,
          )
        : isVisitorTradeAction(result.commons)
          ? decideVisitorTrade(behavior.policy, state, { personaId, spaceId }, result.commons)
          : decideCommons(
              policy,
              state.commons,
              { personaId, roles: authorityDecision.inputs.roles.map(String), spaceId },
              result.commons,
            );
      // The journal records a commons refusal as a policy denial; the caller gets its own code.
      if (!decision.ok) return { ...visitorRefusal(decision), visitorDenial: "policy-denied" };
      const next = createWorldState({
        ...("state" in decision ? decision.state : { ...state, commons: decision.commons }),
        revision: state.revision + 1n,
      });
      return appendControl(
        request,
        locked,
        VISITOR_COMMONS,
        {
          revision: next.revision.toString(),
          simulationTime: next.simulationTime.toString(),
          fact: recordedVisitorFact(decision.fact),
        },
        undefined,
        spaceId,
        state.simulationTime,
        undefined,
        undefined,
        [],
        undefined,
        next,
      );
    }
    const carry =
      result.transition?.kind === "moved" &&
      holdings &&
      visitorInventory(holdings.possessions, authorityDecision.inputs.personaId!).length > 0;
    const input = result.action ?? result.objectUse;
    if ((carry || input || result.referee) && (!holdings || !locked.visitorAnchor))
      throw new TypeError("visitor inventory unavailable");
    if ((carry || input || result.referee) && command.expected.partitionRevision === undefined)
      return {
        outcome: "rejected",
        visitorDenial: "invalid-input",
        events: [],
        projectionDelta: null,
        stableResult: {
          status: "refused",
          refusal: { code: "invalid-input", path: "command.expected.partitionRevision" },
        },
      };
    const resolved =
      input && resolveVisitorOperands(policy, current, { spaceId, personaId, senses }, input);
    if (resolved && !resolved.ok) return visitorRefusal(resolved);
    const action = resolved?.input ?? (carry ? spaceId : undefined);
    const isUse = action && typeof action !== "string" && "toolId" in action;
    if (result.referee || isUse) {
      const context = {
        policy,
        current,
        lifecycle: behavior.policy.lifecycle,
        visitor: { senses, spaceId, personaId, principalId },
      };
      const refuse = (code: string, reason: string) => visitorRefusal({ code, reason });
      let targetId: ObjectId;
      const confirmed = result.confirmCommandId !== undefined;
      const actHash = () =>
        sha256Hex(
          canonicalBytes({
            target: command.target,
            partitionId: state.partitionId,
            revision: state.revision,
            spaceId: result.spaceId,
            policy: visit.installed.contentHash,
            principalId: context.visitor.principalId,
            personaId: context.visitor.personaId,
            membership: authorityDecision.inputs.worldMembershipId,
            type: command.type,
            act: result.objectUse ?? result.referee,
          }),
        );
      if (confirmed && (locked.warningActHash !== actHash() || (result.referee && !visit.decision)))
        return refuse("invalid-input", "This confirmation does not match the warned act.");
      const warning = (
        targetId: string,
        effect: VisitorUsePayload["condition"],
        killed = false,
      ): WorldCommandAppend | undefined => {
        if (confirmed) return;
        const target = visitorItemById(context.policy, targetId)!;
        if (
          !killed &&
          !(result.referee && effect.broken) &&
          !target.irreversible &&
          !target.irreversibleUses?.some((use) => use === (result.objectUse?.use ?? "strike"))
        )
          return;
        const verb = effect.broken ? "break" : effect.consumed ? "consume" : "change";
        const reason = killed
          ? `This will end ${target.name}’s life.`
          : `This will permanently ${verb} ${target.name}.`;
        return {
          outcome: "rejected",
          visitorDenial: "policy-denied",
          events: [],
          projectionDelta: null,
          stableResult: {
            status: "refused",
            refusal: { code: "confirmation-required", path: "payload", reason, actHash: actHash() },
          },
        };
      };
      let next: WorldState;
      let append: WorldCommandAppend;
      const eventId = controlEventId(request);
      if (result.referee) {
        if (!visit.decision) {
          const resolve = (operand: string) =>
            resolveVisitorTarget(context.policy, context.current, context.visitor, operand);
          const tool = result.referee.toolId ? resolve(result.referee.toolId) : undefined;
          const target = result.referee.targetId ? resolve(result.referee.targetId) : undefined;
          if (target && !target.ok && target.code === "group")
            return refuse(target.code, target.reason);
          if (tool && !tool.ok && tool.code === "group") return refuse(tool.code, tool.reason);
          if (!visit.referee)
            return refuse("unavailable", "The referee is unavailable for this action.");
          if (tool && !tool.ok) return refuse(tool.code, tool.reason);
          if (target && !target.ok) return refuse(target.code, target.reason);
          const prepared = prepareVisitorReferee(
            context,
            { alias: visit.referee.alias, action: result.referee.action, callId: eventId },
            {
              ...(tool && { toolId: tool.objectId }),
              ...(target && { targetId: target.objectId }),
            },
          );
          if (!prepared.ok)
            return refuse("code" in prepared ? prepared.code : "invalid-input", prepared.reason);
          throw new RefereePrepared(prepared, result.spaceId);
        }
        const { prepared, answer } = visit.decision;
        if (!answer.ok)
          return {
            ...refuse(answer.code ?? "unavailable", answer.reason),
            // The journal classifies dispatch failures as unavailable even for a more specific player refusal.
            visitorDenial: "unavailable",
          };
        const settled = settleVisitorReferee(context, prepared, answer.reply, eventId);
        const transition = settled.effect.transition;
        if (transition) {
          const refused = warning(transition.targetId, transition.condition, transition.killed);
          if (refused) return { ...refused, referee: settled.evidence };
        }
        const payload = publicVisitorRefereePayload(settled);
        const lifecycle = transition?.killed
          ? refereeDeathEvents(
              settled.state,
              transition.targetId,
              command.commandId,
              attribution,
              behavior,
            )
          : [];
        next = lifecycle.length
          ? createWorldState({
              ...settled.state,
              revision: settled.state.revision + BigInt(lifecycle.length),
            })
          : settled.state;
        // Death ends both the actor's decisions and any outstanding region dwells.
        const remaining = transition?.killed
          ? schedules.filter((item) => item.payload.objectId !== transition.targetId)
          : schedules;
        append = {
          ...appendControl(
            request,
            locked,
            VISITOR_REFEREE,
            confirmed && transition
              ? { ...payload, outcome: { ...payload.outcome, confirmed: true } }
              : payload,
            undefined,
            spaceId,
            next.simulationTime,
            undefined,
            "discovery" in settled
              ? { ...settlement, action: { kind: "referee", discovery: settled.discovery } }
              : transition
                ? { ...settlement, action: { kind: "referee", after: next } }
                : undefined,
            lifecycle,
            "publicTargetId" in settled ? settled.publicTargetId : undefined,
            next,
            remaining,
          ),
          referee: settled.evidence,
        };
        if (!transition || append.outcome === "rejected") return append;
        targetId = transition.targetId;
        if (lifecycle.length && perception)
          return {
            ...append,
            perceptions: commandPerceptions(
              perception,
              state,
              next,
              append.events,
              command.commandId,
            ),
          };
      } else if (isUse) {
        targetId = action.targetId;
        const settled = decideVisitorUse(
          context.policy,
          context.current,
          context.visitor,
          action,
          eventId,
        );
        if (!settled.ok) return refuse(settled.code, settled.reason);
        const refused = warning(settled.transition.targetId, settled.transition.condition);
        if (refused) return refused;
        next = createWorldState({ ...settled.state, revision: state.revision + 1n });
        const { personaId: _persona, ...facts } = settled.transition;
        const payload: VisitorUsePayload = {
          ...(confirmed && { confirmed: true }),
          ...facts,
          revision: next.revision.toString(),
          simulationTime: next.simulationTime.toString(),
        };
        append = appendControl(
          request,
          locked,
          VISITOR_USE,
          payload,
          undefined,
          spaceId,
          next.simulationTime,
          undefined,
          { ...settlement, action: { kind: "use", after: next } },
          [],
          undefined,
          next,
        );
      } else throw new TypeError("Missing visitor use action");
      if (!perception) return append;
      try {
        return {
          ...append,
          perceptions: {
            ...perception,
            perceptions: perceiveVisitorUse(
              next,
              {
                eventId: append.events[0]!.eventId,
                commandId: command.commandId,
                targetId,
                spaceId: result.spaceId,
              },
              perception.policy,
              { seekingFood: perception.relationships?.relationships === true },
            ),
            end: {
              commandId: command.commandId,
              simulationTime: cognitionTime(next.simulationTime),
            },
          },
        };
      } catch {
        // Leave drafts absent for recovery, as for kernel commands.
        return { ...append, perceptions: perception };
      }
    }
    const movement = action
      ? movePossessions(
          visit.installed,
          state,
          holdings!,
          authorityDecision.inputs,
          locked.visitorAnchor!,
          action,
          senses,
          result.transition?.kind === "moved" ? result.transition.exit : undefined,
        )
      : undefined;
    if (movement && !movement.ok)
      return {
        outcome: "rejected",
        visitorDenial: movement.code,
        mobility: movement.evidence,
        events: [],
        projectionDelta: null,
        stableResult: {
          status: "refused",
          refusal: { code: movement.code, path: "payload", reason: movement.reason },
        },
      };
    return appendControl(
      request,
      locked,
      VISITOR_TRANSITION,
      result.transition &&
        witnessedVisit(
          movement?.laden && result.transition.kind === "moved"
            ? { ...result.transition, laden: true }
            : result.transition,
          state,
        ),
      undefined,
      result.spaceId,
      state.simulationTime,
      movement,
      result.transition?.kind === "moved"
        ? {
            ...settlement,
            action: { kind: "move", transition: result.transition, after: movement?.next ?? state },
          }
        : movement && result.action
          ? {
              ...settlement,
              action: { kind: result.action.kind, after: movement.next },
            }
          : undefined,
    );
  }
  const input = inputOf(kernelCommand, state);
  // The lazy time probe above never commits its drafts. Only the real command retains inputs.
  const committedInput = locked.physicalBranch
    ? input
    : { ...input, retainUtilityInputs: true as const };
  const outcome =
    locked.utilityAnswer !== undefined
      ? replayUtilityCommand(committedInput, locked.utilityAnswer, run)
      : run(committedInput);
  if (!outcome.ok) {
    const { code, path, check } = outcome.error;
    const reason = describeTendingRefusal(behavior.policy, kernelCommand, {
      path: String(path),
      ...(check === undefined ? {} : { check: String(check) }),
    });
    return {
      outcome: "rejected",
      events: [],
      stableResult: {
        status: "refused",
        refusal: {
          code: String(code),
          path: String(path),
          ...(check === undefined ? {} : { check: String(check) }),
          ...(reason === undefined ? {} : { reason }),
        },
      },
      projectionDelta: null,
    };
  }
  const result = outcome.result;
  if (
    locked.utilityAnswer === undefined &&
    pick &&
    !locked.physicalBranch &&
    !previewAccounting &&
    result.utilityDecisions
  ) {
    // The journal commits a dispatch claim before provider I/O. Only a changed action invalidates
    // the remaining trial menus. Each new trial starts with fresh random and ID sources.
    // The trials run after the step, when the live world may have moved on: on a state of their own.
    const initial = result.utilityDecisions;
    throw new UtilityPrepared(async () => {
      let trial = initial;
      const answers: (string | null | undefined)[] = [];
      const decisions: UtilityDecisionResolution[] = [];
      while (answers.length < trial.length) {
        const subject = trial[answers.length]!;
        const answer = await pick(subject);
        answers.push(answer);
        const record = resolveLiveDecision(subject.record, answer);
        if (record.choice !== record.fallback) {
          const next = kernel({
            ...inputOf(kernelCommand, basis.state()),
            utilityAnswers: answers,
          });
          if (
            !next.ok &&
            next.error.code === "invalid-input" &&
            next.error.path === "payload.maxEvents"
          ) {
            // The alternative cannot fit even the first dispatch. Keep the previous valid trial.
            answers[answers.length - 1] = undefined;
            decisions.push({ ...subject, record: { ...subject.record, status: "invalid" } });
            continue;
          }
          if (!next.ok || !next.result.utilityDecisions) throw new Error("Utility trial failed");
          trial = next.result.utilityDecisions;
          const changed = trial[answers.length - 1];
          if (!changed) throw new Error("Utility trial mismatch");
          decisions.push(changed);
        } else decisions.push({ ...subject, record });
      }
      return decisions;
    });
  }
  const possessionChange =
    locked.holdings?.possessions.length &&
    changesPossessions(
      live === undefined || world === undefined
        ? everyThing(basis.state(), result.state)
        : possessionsAndChanges(live, world, locked.holdings),
      thingsOf(basis),
      locked.holdings,
    );
  if (
    possessionChange ||
    (placementPolicy?.mobility &&
      exceedsMobilityCeiling(
        live === undefined ? thingPairs(state, result.state) : changedThings(live),
        placementPolicy,
      ))
  )
    return {
      outcome: "rejected",
      events: [],
      projectionDelta: null,
      stableResult: {
        status: "refused",
        refusal: {
          code: "precondition-failed",
          path: "payload",
          check: possessionChange ? "containment.possession" : "containment.mobility",
        },
      },
    };
  // Receipt-owned evidence is committed atomically with this chunk, never rebuilt on inspection.
  const drafts = result.decisionDrafts.filter((draft) => draft.kind === "routine");
  const events = result.events.map((event, index) =>
    draftOf(request, attribution, event, index, result.events, ruleFiringId),
  );
  const dispatches = worldReactionDispatches(request, events);
  const prefixes = previewPrefix as readonly {
    fromRevision: string;
    decisionTraces: { drafts: unknown };
    previewRandomDraws: { before: string; after: string };
    previewDispatchIntents: ReturnType<typeof countDispatchIntents>;
  }[];
  const retainedDrafts = [
    ...prefixes.flatMap(
      (prefix) => decodeCanonicalNode(prefix.decisionTraces.drafts) as typeof drafts,
    ),
    ...drafts,
  ];
  const dispatchCounts = countDispatchIntents(dispatches);
  for (const prefix of prefixes)
    for (const channel of Object.keys(dispatchCounts) as (keyof typeof dispatchCounts)[])
      dispatchCounts[channel] += prefix.previewDispatchIntents[channel];

  const sensory =
    placementPolicy?.standingSounds?.length && events.length && locked.visitorListeners?.length
      ? settlePhysicalSounds({
          policy: placementPolicy,
          before: thingsOf(basis),
          senses: locked.visitorSenses ?? emptyVisitorSenses,
          listeners: locked.visitorListeners,
          commandId: command.commandId,
          firstEventIndex: events.length,
          principalId: request.authorization.principalId,
          ...(authorityDecision.inputs.personaId && authorityDecision.inputs.worldMembershipId
            ? {
                personaId: authorityDecision.inputs.personaId,
                worldMembershipId: authorityDecision.inputs.worldMembershipId,
              }
            : {}),
          action: {
            kind:
              command.type === "containment.put"
                ? "placeInContainer"
                : command.type === "containment.remove"
                  ? "removeFromContainer"
                  : "referee",
            after: thingsOf(world?.version() ?? versionOf(result.state)),
          },
        })
      : undefined;
  if (sensory && !sensory.ok) throw new TypeError("Physical sound settlement failed");
  const journalEvents = sensory?.events.length
    ? [...events, ...sensory.events.map((draft) => ({ ...events[events.length - 1]!, ...draft }))]
    : events;
  verifyJournalRequest({ ...request, events: journalEvents }, JOURNAL_EVENT_REGISTRY);
  // Private cognition is fixed at birth and stored apart (`partition_cognition`), so the state written
  // below never carries it; a kernel that changed it would lose that change, which is a defect.
  const before = world === undefined ? locked.document.state : basis.current();
  const after = world === undefined ? result.state : world.current;
  if (
    after.scriptedCognition !== before.scriptedCognition &&
    encodePartitionCognition(after)?.cognitionHash !==
      encodePartitionCognition(before)?.cognitionHash
  )
    throw new TypeError("the kernel changed private cognition");
  // Time moves only with an event: a command that wrote none leaves the stored time alone.
  const unmoved = moved && events.length === 0;
  const beside = {
    schedules: result.schedules,
    randomState: serializeNamedRandomState(result.updatedRandomState),
  };
  const commit = live?.encode(beside, unmoved);
  const next =
    commit?.state ??
    encodePartitionState({
      ...beside,
      state: unmoved ? locked.document.state : result.state,
    });
  if (!result.complete && result.continuation === undefined) {
    throw new TypeError("an incomplete kernel result omitted its continuation");
  }
  const continuation =
    result.complete || result.continuation === undefined
      ? null
      : encodeWorldContinuation({
          originCommand: kernelCommand,
          attribution: kernelAttribution,
          chunk: (open?.record.chunk ?? 0) + 1,
          continuation: result.continuation,
        });
  return {
    outcome: "committed",
    events: journalEvents,
    dispatches,
    stableResult: {
      status: "committed",
      revision: next.revision.toString(),
      simulationTime: next.simulationTime.toString(),
      complete: result.complete,
      eventCount: events.length,
      ...(sensory?.changes.length ? { soundChanges: sensory.changes } : {}),
      stateHash: next.stateHash,
    },
    projectionDelta: {
      fromRevision: locked.revision.toString(),
      toRevision: next.revision.toString(),
      ...(previewRoots ? { previewRootCommands: previewRoots } : {}),
      ...(previewAccounting && result.complete
        ? {
            // An eventless checkpoint still has an exact historical partition position.
            ...(events.length === 0
              ? { previewCoveredSequence: locked.coveredHeadSequence.toString() }
              : {}),
            ...(previewStartRevision ? { previewFromRevision: previewStartRevision } : {}),
            previewDispatchIntents: dispatchCounts,
            previewRandomDraws: {
              before: prefixes[0]?.previewRandomDraws.before ?? totalRandomDraws(input.randomState),
              after: totalRandomDraws(result.updatedRandomState),
            },
          }
        : {}),
      ...(result.utilityDecisions && !locked.physicalBranch && !previewAccounting
        ? { utilityDecisions: encodeUtilityDecisions(result.utilityDecisions) }
        : {}),
      decisionTraces: {
        drafts: encodeCanonicalNode(retainedDrafts),
        hash: sha256Hex(canonicalBytes(retainedDrafts)),
      },
    },
    state: next,
    ...(commit === undefined ? {} : { rowChanges: commit.rowChanges }),
    schedules: scheduleChanges(locked.schedules, next.schedules),
    continuation,
    // The kernel keeps one routine draft per dispatched input, the quantity `maxInputs` bounds.
    inputs: drafts.length,
    ...graphOf(events, result.events, basis),
    startingThings: thingsBefore(result.events, thingsOf(basis)),
    cognitionReads: routineCognitionReads(
      drafts.map((draft) => draft.decision),
      before.scriptedCognition,
      learned,
    ),
    ...(result.utilityInputs
      ? { utilityInputs: encodeUtilityInputs(result.utilityInputs, drafts.length) }
      : {}),
    ...(perception === undefined
      ? {}
      : {
          perceptions: commandPerceptions(
            perception,
            // An act on part of a live world is perceived there: it holds every actor.
            result.place !== undefined && holdsAll(result.place, perception.policy.actors)
              ? result.place
              : locked.document.state,
            after,
            events,
            command.commandId,
          ),
          ...(world === undefined
            ? {}
            : { perceiverSpaces: spacesOf(perception.policy.actors, (id) => world.thing(id)) }),
        }),
  };
}

/** The things an act on a live world changed and did not make or remove. */
function changedThings(live: LivePartition): readonly ThingPair[] {
  return live
    .changes()
    .flatMap(({ table, before, after }) =>
      table === "thing" && before !== undefined && after !== undefined
        ? [[before as WorldEntity, after as WorldEntity] as const]
        : [],
    );
}

function holdsAll(state: WorldState, ids: readonly string[]): boolean {
  const held = new Set<string>(state.entities.map(({ objectId }) => objectId));
  return ids.every((id) => held.has(id));
}

/** The space of each thing in `ids` that `thing` finds. */
function spacesOf(
  ids: readonly string[],
  thing: (id: string) => Pick<WorldEntity, "spaceId"> | undefined,
): ReadonlyMap<string, SpaceId> {
  return new Map(
    ids.flatMap((id) => {
      const spaceId = thing(id)?.spaceId;
      return spaceId === undefined ? [] : [[id, spaceId] as const];
    }),
  );
}

/**
 * The perceptions of a command's events, folded from the state the kernel stepped from, each episode
 * with the holder or shelter it is evidence about, for the post-commit pass to revise beliefs from, and, under a
 * relationship policy, each perception with the food holder its observer seeks and where the command
 * left the world, for the pass to revise relationships from. A failure, or a fold that does not reach
 * the kernel's own revision, leaves the drafts absent: a failing cognition path never refuses a
 * physical command.
 */
function commandPerceptions(
  declared: {
    readonly policy: WorldPerceptionPolicy;
    readonly beliefs?: BeliefPolicy;
    readonly relationships?: RelationshipPolicy;
  },
  before: WorldState,
  after: WorldState,
  events: readonly JournalEventDraft[],
  commandId: CommandId,
): WorldCommandPerceptions {
  try {
    const options = { seekingFood: declared.relationships?.relationships === true };
    const folded =
      events[0]?.type === VISITOR_REFEREE
        ? perceivePage(
            before,
            physicalSources(events.map((draft) => ({ ...draft, commandId }))),
            declared.policy,
            options,
          )
        : perceiveWorldCognition(
            before,
            events.map((draft) => ({
              eventId: draft.eventId,
              commandId,
              kernelEvent: decodeCanonicalNode(
                (draft.payload as { kernelEvent: never }).kernelEvent,
              ) as never,
            })),
            declared.policy,
            options,
          );
    if (folded.state.revision !== after.revision) return declared;
    return {
      ...declared,
      perceptions: folded.perceptions,
      end: {
        simulationTime: cognitionTime(after.simulationTime),
        commandId,
        ownerDeaths: folded.ownerDeaths,
      },
    };
  } catch {
    return declared;
  }
}

/** The thing a kernel event is about: whoever moved, acted or changed. */
export function eventSubject({ type, payload }: WorldSemanticEvent): ObjectId | undefined {
  if (type === "surface.interacted") return payload.actorId;
  // A portal crossing names both the mover and the portal. The mover owns the step.
  if ("objectId" in payload) return decodeOpaqueId(payload.objectId, "ObjectId");
  if ("fromObjectId" in payload) return payload.fromObjectId;
  if ("portalId" in payload) return payload.portalId;
  if ("object" in payload) return payload.object.objectId;
  return undefined;
}

function thingsBefore(
  events: readonly WorldSemanticEvent[],
  thing: ThingLookup,
): ReadonlyMap<string, WorldEntity> {
  const things = new Map<string, WorldEntity>();
  for (const event of events) {
    const id = eventSubject(event);
    const found = id === undefined ? undefined : thing(id);
    if (found !== undefined) things.set(found.objectId, found);
  }
  return things;
}

/**
 * The graph a command's committed events project, keyed by their journal IDs. The entities (node
 * kinds and spaces) are read from the state the kernel stepped from, as a rebuild reads them from the
 * birth state and the events before.
 */
function graphOf(
  drafts: readonly JournalEventDraft[],
  events: readonly WorldSemanticEvent[],
  before: Pick<WorldVersion, "item">,
): { readonly graph?: WorldGraphBatch } {
  if (!drafts.some(({ type }) => projectsToGraph(type))) return {};
  const graph = projectWorldEvents(
    drafts.map((draft, index) => ({
      eventId: draft.eventId,
      type: draft.type,
      simulationTime: BigInt(draft.simulationTime),
      payload: events[index]?.payload,
    })),
    worldGraphEntitiesOf(before),
  );
  return isEmptyGraphBatch(graph) ? {} : { graph };
}

/**
 * The outbox intent of a committed world command: one `world-reactions` dispatch for the whole
 * command (the semantic action), anchored on its first event, with an ID derived from the journal
 * command ID like its event IDs. A command without events dispatches nothing.
 */
function worldReactionDispatches(
  request: JournalExecuteRequest,
  events: readonly JournalEventDraft[],
): readonly JournalDispatchIntent[] {
  const first = events[0];
  if (first === undefined) return [];
  return [
    {
      dispatchId: `${request.command.commandId}:dispatch:world-reactions`,
      eventId: first.eventId,
      channel: "world-reactions",
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payload: { eventId: first.eventId, eventCount: events.length },
    },
  ];
}

function isContinuationCommand(command: CommandEnvelope<string, unknown>): boolean {
  return command.commandId.startsWith(`${TRUSTED_ID_PREFIX}continue:`);
}

/**
 * One kernel event as a journal draft on the command's route. The complete kernel event is the
 * payload (typed-node encoded, so bigints survive storage); its journal event ID derives from the
 * journal command ID and the event's position in the result.
 */
function draftOf(
  request: JournalExecuteRequest,
  attribution: AttributionEnvelope,
  event: WorldSemanticEvent,
  index: number,
  batch: readonly WorldSemanticEvent[],
  ruleFiringId?: RuleFiringId,
): JournalEventDraft {
  const { command, route } = request;
  if (route === undefined) throw new TypeError("a world command always has a route");
  const payload = {
    kernelEvent: encodeCanonicalNode(event),
    ...(event.type === "lifecycle.died" ? { lifecycleActorId: event.payload.objectId } : {}),
    ...(event.type === "rule.authored" ? { ruleId: event.payload.ruleId } : {}),
  };
  let causationId: JournalEventDraft["causationId"];
  if (event.type === "social.demonstrated") {
    const physicalIndex = batch.findIndex(
      (source) =>
        source.type === "resource.consumed" &&
        source.eventId === event.payload.consumptionKernelEventId,
    );
    if (physicalIndex < 0 || physicalIndex >= index)
      throw new TypeError("demonstration must follow its consumption");
    causationId = decodeOpaqueId(`${command.commandId}:event:${physicalIndex}`, "CausationId");
  } else if (
    event.type === "social.promise-kept" ||
    event.type === "social.promise-broken" ||
    event.type === "social.promise-expired"
  ) {
    causationId = decodeOpaqueId(`${event.payload.promiseId}:event:0`, "CausationId");
  } else if (event.type === "social.lead-followed" || event.type === "social.refused") {
    causationId = decodeOpaqueId(`${event.payload.invitationId}:event:0`, "CausationId");
  } else if (
    event.type === "movement.started" &&
    (batch[0]?.type === "social.lead-offered" || batch[0]?.type === "social.lead-followed")
  ) {
    causationId = decodeOpaqueId(`${command.commandId}:event:0`, "CausationId");
  }
  return {
    schemaVersion: 2,
    eventId: decodeOpaqueId(`${command.commandId}:event:${index}`, "EventId"),
    type: event.type,
    ...route,
    simulationTime: event.simulationTime,
    correlationId: command.context.correlationId,
    ...(causationId === undefined ? {} : { causationId }),
    attribution,
    ...(command.attribution.principalId === undefined
      ? {}
      : { principalId: command.attribution.principalId }),
    ...(ruleFiringId === undefined ? {} : { ruleFiringId }),
    policyVersions: event.policyVersions,
    privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
    payloadHash: computePayloadHash(payload),
    payload,
  };
}

// ---------------------------------------------------------------------------------------------------
// Due work and continuations
// ---------------------------------------------------------------------------------------------------

export interface WorldPartitionScope {
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly partitionId: PartitionId;
}

/** What a partition has pending: read outside any command transaction, so it is only a hint. */
export interface PendingWorldWork {
  readonly revision: bigint;
  readonly simulationTime: bigint;
  /** The next deadline: the earliest pending schedule's due time, or `null` when nothing is queued. */
  readonly nextDueAt: bigint | null;
  /** The open continuation, verified, and the trusted ID of its next chunk. */
  readonly continuation?: Readonly<{ commandId: CommandId; record: WorldContinuationRecord }>;
}

/** A pending schedule occurrence as the due query returns it. */
export interface DueSchedule {
  readonly scheduleId: string;
  readonly idempotencyKey: string;
  readonly dueAt: bigint;
}

/** Reads due work from the durable schedule rows (the due index). */
export interface DueWorkReader {
  /** The next-deadline query, with the partition's revision and open continuation. */
  pendingWork(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
  ): Promise<PendingWorldWork | undefined>;
  /** Pending occurrences due at or before `through`, in the kernel queue's order. */
  dueSchedules(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    through: bigint,
  ): Promise<readonly DueSchedule[]>;
}

export interface DueWorkPorts extends WorldCommandPorts {
  readonly dueWork: DueWorkReader;
  /** Receives one `transaction_retries` point per command transaction this call runs again. */
  readonly metrics?: RuntimeMetrics;
}

export interface WorldPartitionRequest {
  readonly authorization: RuntimeAuthorizationContext;
  readonly target: Readonly<{ tenantId: TenantId; worldId: WorldId; timelineId: TimelineId }>;
  readonly route: WorldRoute;
}

export interface AdvanceDueWorkRequest extends WorldPartitionRequest {
  /** Advance through this simulation time: every schedule due at or before it runs. */
  readonly through: bigint;
  /** The kernel budget of each advance; defaults to `DUE_WORK_ADVANCE_BUDGET`. */
  readonly budget?: Readonly<{ maxInputs: number; maxEvents: number }>;
  /** At most this many commands (advances and chunks) per call; defaults to 64. */
  readonly maxCommands?: number;
  /** Also move time to `through` when nothing is due: a lazy advance (boundary events only). */
  readonly settle?: boolean;
}

export interface AdvanceDueWorkResult {
  /**
   * `idle`: nothing was due; `advanced`: due work ran and none is left; `pending`: the command bound
   * stopped it; `refused`: the kernel refused the last command (its rejected receipt is committed).
   */
  readonly status: "idle" | "advanced" | "pending" | "refused";
  readonly commands: readonly WorldCommandResult[];
}

function trustedRequest(
  request: WorldPartitionRequest,
  command: CommandEnvelope<string, unknown>,
): WorldCommandRequest {
  const { authorization, route } = request;
  return {
    authorization,
    command,
    commandBytes: canonicalBytes(command),
    route,
    authorityDecision: allowDecision({
      tenantId: command.target.tenantId,
      worldId: command.target.worldId,
      timelineId: command.target.timelineId,
      commandId: command.commandId,
      attribution: command.attribution,
      inputs: {
        principalId: authorization.principalId,
        roles: [],
        grants: [],
        privacyCeiling: authorization.privacyCeiling,
        ...callerDecisionInputs(authorization),
      },
    }),
  };
}

/**
 * The trusted command of the next chunk of an open continuation. Every byte derives from the stored
 * record, so a retry of the chunk sends identical bytes under the same trusted ID.
 */
export function continuationCommand(
  commandId: CommandId,
  record: WorldContinuationRecord,
): CommandEnvelope<string, unknown> {
  const origin = record.originCommand;
  if (commandId !== continuationCommandId(origin.commandId, record.chunk)) {
    throw new TypeError("a continuation chunk ID derives from its origin and chunk number");
  }
  return {
    schemaVersion: 1,
    commandId,
    type: origin.type,
    target: origin.target,
    expected: { partitionRevision: record.continuation.expectedRevision },
    issuedAt: origin.issuedAt,
    context: origin.context,
    attribution: { ...origin.attribution, immediateCauseId: origin.commandId },
    payload: origin.payload,
  };
}

/**
 * The trusted `world.advance` of due work: `trusted:advance:<timeline>:<partition>:<revision>:<target>`.
 * The ID is unforgeable (clients may not use the trusted namespace) and every byte derives from it.
 */
export function dueWorkAdvanceCommand(
  request: WorldPartitionRequest,
  revision: bigint,
  targetTime: bigint,
  budget: Readonly<{ maxInputs: number; maxEvents: number }>,
  lazy = false,
): CommandEnvelope<string, unknown> {
  const { tenantId, worldId, timelineId } = request.target;
  const commandId = decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}advance:${timelineId}:${request.route.partitionId}:${revision}:${targetTime}${lazy ? ":lazy" : ""}`,
    "CommandId",
  );
  return {
    schemaVersion: 1,
    commandId,
    type: "world.advance",
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected: { partitionRevision: revision },
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      effectiveActorId: "clockgrove:due-work",
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload: {
      schemaVersion: 1,
      targetTime,
      maxInputs: budget.maxInputs,
      maxEvents: budget.maxEvents,
      ...(lazy ? { lazy: true } : {}),
    },
  } as CommandEnvelope<string, unknown>;
}

/** Evidence fixed by the installed pack and a verified physical journal window. */
export interface EcologyControlEvidence {
  readonly packHash: string;
  readonly fromSimulationTime: bigint;
  readonly throughSequence: bigint;
  readonly throughSimulationTime: bigint;
  readonly ruleId: string;
  readonly violations: readonly {
    readonly measure: string;
    readonly value: number;
    readonly min: number;
    readonly max: number;
  }[];
}

/** Host-only, receipt-idempotent physical intervention; evidence stays in the command journal. */
export function executeEcologyControl(
  request: WorldPartitionRequest,
  evidence: EcologyControlEvidence,
  ports: WorldCommandPorts,
): Promise<WorldCommandResult> {
  const { authorization, target, route } = request;
  if (
    authorization.tenantId !== target.tenantId ||
    authorization.principalId !== `system:world:${target.worldId}`
  )
    throw new TypeError("ecology control requires the world system principal");
  const control = decodeRuleControl("DisableRule", { schemaVersion: 1, ruleId: evidence.ruleId });
  if (
    !/^[a-f0-9]{64}$/u.test(evidence.packHash) ||
    evidence.fromSimulationTime < 0n ||
    evidence.throughSequence < 1n ||
    evidence.throughSimulationTime <= evidence.fromSimulationTime ||
    evidence.violations.length < 1 ||
    evidence.violations.length > 6 ||
    evidence.violations.some(
      ({ measure, value, min, max }) =>
        ![
          "population",
          "foodAvailability",
          "averageUnmetNeeds",
          "shelterUse",
          "eventVolume",
          "storageGrowth",
        ].includes(measure) ||
        ![value, min, max].every((n) => Number.isSafeInteger(n) && n >= 0) ||
        min > max ||
        (value >= min && value <= max),
    )
  )
    throw new TypeError("invalid ecology control evidence");
  const digest = sha256Hex(
    canonicalBytes({
      tenantId: target.tenantId,
      worldId: target.worldId,
      timelineId: target.timelineId,
      partitionId: route.partitionId,
      evidence,
    }),
  );
  const commandId = decodeOpaqueId(`${TRUSTED_ID_PREFIX}ecology:${digest}`, "CommandId");
  const command: CommandEnvelope<string, unknown> = {
    schemaVersion: 1,
    commandId,
    type: "EcologyIntervention",
    target: {
      version: 1,
      tenantId: target.tenantId,
      worldId: target.worldId,
      timelineId: target.timelineId,
      kind: "world",
      id: target.worldId,
    },
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      principalId: authorization.principalId,
      effectiveActorId: "clockgrove:ecology",
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload: { schemaVersion: 1, ruleId: evidence.ruleId, evidence },
  };
  return runWorldCommand(trustedRequest(request, command), ports, control);
}

/** The world's own command that takes out a brought thing the media desk no longer keeps. */
export const MEDIA_WITHDRAWAL = "MediaWithdrawal";

/**
 * Host-only: takes `thing` out of the world as its system principal, once its desk item is gone and
 * its words are forgotten (issue 1930). The journal checks both under the partition's lock. `attempt`
 * makes each try a command of its own, so one refused is not the answer for ever.
 */
export function executeMediaWithdrawal(
  request: WorldPartitionRequest,
  thing: ObjectId,
  attempt: string,
  ports: WorldCommandPorts,
): Promise<WorldCommandResult> {
  const { authorization, target } = request;
  const { tenantId, worldId, timelineId } = target;
  if (
    authorization.tenantId !== tenantId ||
    authorization.principalId !== `system:world:${worldId}`
  )
    throw new TypeError("media withdrawal requires the world system principal");
  const commandId = decodeOpaqueId(`${TRUSTED_ID_PREFIX}media-gone:${attempt}`, "CommandId");
  const command: CommandEnvelope<string, unknown> = {
    schemaVersion: 1,
    commandId,
    type: MEDIA_WITHDRAWAL,
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      principalId: authorization.principalId,
      effectiveActorId: "clockgrove:media-desk",
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
    },
    payload: { schemaVersion: 1, thing },
  };
  return runWorldCommand(trustedRequest(request, command), ports, undefined, undefined, thing);
}

/** A rule firing's command as the post-commit rule pass submits it (issue 526). */
export interface RuleFiringCommand {
  readonly firingId: RuleFiringId;
  /** The committed command whose transition fired the rule. */
  readonly triggerCommandId: CommandId;
  readonly commandType: string;
  /** The command payload (`ruleCommandPayload` of the intent). */
  readonly payload: Readonly<Record<string, unknown>>;
}

/** `trusted:rule:<digest>`: a rule firing's request ID, the digest of its firing ID. */
export function ruleCommandId(firingId: RuleFiringId): CommandId {
  return decodeOpaqueId(
    `${TRUSTED_ID_PREFIX}rule:${firingId.slice(RULE_FIRING_ID_PREFIX.length)}`,
    "CommandId",
  );
}

/**
 * The trusted command of a rule firing. Every byte derives from the firing, so a retry sends the
 * same bytes under the same ID and finds the first attempt's receipt. It expects no revision: it
 * runs at whatever state the partition holds when it is submitted, after its trigger committed.
 */
export function ruleFiringCommand(
  request: WorldPartitionRequest,
  firing: RuleFiringCommand,
): CommandEnvelope<string, unknown> {
  const { tenantId, worldId, timelineId } = request.target;
  const commandId = ruleCommandId(firing.firingId);
  return {
    schemaVersion: 1,
    commandId,
    type: firing.commandType,
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context: {
      version: 1,
      correlationId: decodeOpaqueId(commandId, "CorrelationId"),
      requestId: commandId,
    },
    attribution: {
      effectiveActorId: "clockgrove:rule",
      causalRootActionId: decodeOpaqueId(`action:${commandId}`, "ActionId"),
      immediateCauseId: firing.triggerCommandId,
    },
    payload: firing.payload,
  } as CommandEnvelope<string, unknown>;
}

/**
 * Submits a rule firing's command through the ordinary world command path, under the partition's
 * system principal: the kernel validates and refuses it exactly as any command, and its events carry
 * the firing's ID. A retry of a decided command returns its stored outcome.
 */
export function executeRuleCommand(
  request: WorldPartitionRequest,
  firing: RuleFiringCommand,
  ports: WorldCommandPorts,
): Promise<WorldCommandResult> {
  return runWorldCommand(
    {
      ...trustedRequest(request, ruleFiringCommand(request, firing)),
      ruleFiringId: firing.firingId,
    },
    ports,
  );
}

function scopeOf(request: WorldPartitionRequest): WorldPartitionScope {
  return { ...request.target, partitionId: request.route.partitionId };
}

/**
 * Runs the next chunk of the partition's open continuation as its own transaction under its trusted
 * ID. Returns `undefined` when no continuation is open. A retry of a committed chunk returns its
 * stored outcome without running the kernel.
 */
export async function continueWorldCommand(
  request: WorldPartitionRequest,
  ports: DueWorkPorts,
): Promise<WorldCommandResult | undefined> {
  const pending = await ports.dueWork.pendingWork(request.authorization, scopeOf(request));
  const open = pending?.continuation;
  if (open === undefined) return undefined;
  return runWorldCommand(
    trustedRequest(request, continuationCommand(open.commandId, open.record)),
    ports,
  );
}

/**
 * Advances a partition through its due work: first the chunks of an open continuation, then, while a
 * schedule is due at or before `through`, one trusted `world.advance` to `through` (each kernel call
 * bounded by `budget`, each chunk its own transaction). A stale revision re-reads and retries; the
 * expected revision and trusted IDs make a retry of the whole call append nothing twice.
 * Only a `partition` conflict is transient: due work sets no stream expectation, and a stale routing
 * epoch, clock policy or owner generation refuses every retry alike, so those propagate.
 */
export async function advanceDueWork(
  request: AdvanceDueWorkRequest,
  ports: DueWorkPorts,
): Promise<AdvanceDueWorkResult> {
  const budget = request.budget ?? DUE_WORK_ADVANCE_BUDGET;
  const maxCommands = request.maxCommands ?? 64;
  const commands: WorldCommandResult[] = [];
  for (let attempt = 0; attempt < maxCommands; attempt += 1) {
    const pending = await ports.dueWork.pendingWork(request.authorization, scopeOf(request));
    if (pending === undefined)
      return { status: commands.length === 0 ? "idle" : "advanced", commands };
    let command: CommandEnvelope<string, unknown>;
    if (pending.continuation !== undefined) {
      command = continuationCommand(pending.continuation.commandId, pending.continuation.record);
    } else if (
      (pending.nextDueAt !== null && pending.nextDueAt <= request.through) ||
      (request.settle === true && pending.simulationTime < request.through)
    ) {
      const target =
        request.through > pending.simulationTime ? request.through : pending.simulationTime;
      const lazy = pending.nextDueAt === null || pending.nextDueAt > request.through;
      command = dueWorkAdvanceCommand(request, pending.revision, target, budget, lazy);
    } else {
      return { status: commands.length === 0 ? "idle" : "advanced", commands };
    }
    try {
      const result = await runWorldCommand(trustedRequest(request, command), ports);
      commands.push(result);
      if (result.outcome === "rejected") return { status: "refused", commands };
    } catch (error) {
      if (
        (error instanceof JournalRevisionConflictError && error.kind === "partition") ||
        error instanceof WorldContinuationPendingError
      ) {
        // Only a retry this call runs: at `maxCommands` it returns `pending` to its caller instead.
        if (attempt + 1 < maxCommands)
          recordMetric(ports.metrics, {
            name: "transaction_retries",
            tenantId: request.target.tenantId,
            worldId: request.target.worldId,
            label:
              error instanceof WorldContinuationPendingError
                ? "continuation_pending"
                : "revision_conflict",
            value: 1,
          });
        continue;
      }
      throw error;
    }
  }
  return { status: "pending", commands };
}
