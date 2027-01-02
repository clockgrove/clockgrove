/// <reference path="./cloudflare-adapter-types.d.ts" />

import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type ActivationAddress,
  type ActivationConfiguration,
  type ActivationInspection,
  type ActivationPolicy,
  type ActivationWake,
  type ActorActivation,
  type ActorCommandPolicy,
  type ActorReplyShadowRecord,
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  actorCommandPolicyOf,
  CAPABILITY_REGISTRY,
  type CapabilityDefinition,
  type CapabilityGrants,
  type CatchUpWorkflowEnvelope,
  type ConsolidationCadenceCommit,
  type ConversationParticipant,
  ConversationRefusedError,
  type ConversationResponder,
  type ConversationStore,
  type CrisisReferralPolicy,
  catchUpWorkflowReference,
  consolidationStepFor,
  crisisReferralPolicy,
  decodeCatchUpWorkflowEnvelope,
  decodeIngestionWorkflowEnvelope,
  decodeLifecycleWorkflowEnvelope,
  emitModerationJudgement,
  ForkRefusedError,
  type HeldChoice,
  INGESTION_STEP_RETRIES,
  type IngestionWorkflowEnvelope,
  type InLine,
  type InternalGrantView,
  ingestionStepFor,
  ingestionSystemAuthorization,
  isClockCommand,
  isRuleControlCommand,
  isVisitorCommand,
  JOURNAL_EVENT_TYPES,
  type JournalExecuteResult,
  type JournalPostCommitNotifier,
  JournalRevisionConflictError,
  judgeCrisisReferral,
  LateChoices,
  type LifecycleWorkflowEnvelope,
  type LoadedTalk,
  MAX_ACTOR_ACTIVATIONS,
  type ModerationJudgement,
  type ModerationShadowPolicy,
  type OpenConversation,
  type OwnerTalkRequest,
  operationRefusal,
  PAIRED_FIXTURE_MODEL,
  type PlaceMessage,
  ProvisioningCaseConflictError,
  type ProvisioningRefusal,
  ProvisioningStageError,
  type ProvisionWorldRequest,
  perceptionPolicyOf,
  placeMessageCommandId,
  placeSpeedPercent,
  planQuestion,
  promptCommunicationStyle,
  promptDisclosure,
  type RuleFiringCommand,
  type RuntimeAuthorizationContext,
  type RuntimeLogger,
  type RuntimeMetrics,
  recordMetric,
  ruleCommandId,
  runtimeLogRecord,
  type ShadowDecider,
  StaleTalkThreadError,
  type StanceAsked,
  type StoredCommandProposal,
  stanceLines,
  stancesInPrompt,
  type TurnCommandRecord,
  type TurnFiber,
  type UnshownCommit,
  uncommittedReason,
  VISITOR_TRANSITION,
  VISITOR_WAIT,
  VisitorBusyError,
  type WakeTriagePolicy,
  type WorldCommandResult,
  WorldGenesisDefectError,
  type WorldProvisioningPorts,
  WorldProvisioningRefusedError,
  type WorldProvisioningStore,
} from "@clockgrove/application";
import {
  type ActorProcess,
  type ActorProcessBudget,
  type ActorProcessMode,
  type AuthoringWorkflowRequest,
  authoredSources,
  type BrowserScope,
  CONSOLIDATION_STEPS,
  type ConsolidationJobState,
  ContractDecodeError,
  type ConversationSessionParticipant,
  decodeAuthoringWorkflowRequest,
  decodeOpaqueId,
  decodeSceneConnectionAttachment,
  encodeOperatorSceneMessage,
  parseSceneClientControl,
  SCENE_PROTOCOL,
  SceneCompatibilityError,
  type SceneConnectionAttachment,
  type SceneDisconnectReason,
  type SubjectId,
  type TalkStreamFrame,
  type TurnRequest,
  type TurnStatus,
  type TurnUsageAdmissionSource,
} from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import { callUsage, type DecisionAdapter, type ModelGateway } from "@clockgrove/model-gateway";
import {
  type ClockOwnerState,
  currentTrace,
  deferTalkCall,
  freshTraceId,
  guestClaimRevocations,
  type OwnerMeasurement,
  OwnerSeatTakenError,
  PostgreSqlActivations,
  PostgreSqlActorDocuments,
  PostgreSqlActorReplyShadow,
  PostgreSqlAuthoringWorkflowStore,
  type PostgreSqlClient,
  PostgreSqlGuideSharing,
  PostgreSqlLifecycleWorkflowStore,
  PostgreSqlModerationShadow,
  PostgreSqlPlaceJournal,
  type PostgreSqlPlaceJournalTestHooks,
  PostgreSqlRunRecorder,
  PostgreSqlWakeTriage,
  PostgreSqlWorldProvisioningStore,
  reservePilotModelCall,
  TOOL_EVIDENCE_HEADING,
  type TraceContext,
  takeGuestLoad,
  withClientTransaction,
  withTrace,
} from "@clockgrove/persistence";
import {
  decodeResource,
  parseWorldPackLimits,
  type WorldPackLimits,
} from "@clockgrove/world-pack-sdk";
import { Agent, type FiberRecoveryContext } from "agents";
import {
  ActivationGateBlockedError,
  type ActorAgentRecovery,
  type DirectMessageActivation,
  PerceptionInbox,
  type SelfOutcome,
  type TurnFiberHost,
  TurnFibers,
  type TurnResearchHost,
} from "./actor-agent.js";
import {
  type ActorModelDeps,
  type ActorModelKeys,
  type ActorWorldCommand,
  actorCommandId,
  actorContextSettings,
  actorGateway,
  actorModelConfiguration,
  actorPreparedResponder,
  actorResponder,
  actorWorldCommand,
  type PerceptionFocus,
  type PreparedResponder,
  RUBRIC_PILOT_MODEL,
  rubricPilotGateway,
  type SceneReferrer,
  standingOf,
} from "./actor-model.js";
import { type CanonicalRuntimeStateSource, canonicalStateFromRow } from "./canonical-state.js";
import { now as clockNow, fromPlatform, nowDate, toPlatform } from "./clock.js";
import {
  activationHintNotifier,
  answerPlaceTurn,
  composeArtifactStore,
  composeConversations,
  composePrivateArtifactStore,
  composeRuntime,
  composeWorldOwnerReader,
  durableObject,
  hintPerceivers,
  type IngestionWorkflowParams,
  outsidePlaySession,
  ownerObject,
  type PlaceTurn,
  perceiveListing,
  perceiveScene,
  previewArtifactStores,
  queueFailureClass,
  type RuntimeEnvironment,
  readSelfResults,
  reconcileWorldCatchUp,
  reconcileWorldProvisioning,
  recordBeliefCheckPass,
  recordPerceptionPass,
  recordRulePass,
  recordSalienceScoringPass,
  ruleExecutionEnabled,
  runtimeConnection,
  runtimeLogger,
  statementRefused,
  submitOwnedWorldCommand,
  TalkContexts,
  withActivations,
  withActorCapabilityClient,
  withActorProcesses,
  withCommandOwner,
  withGovernedDelivery,
  withIngestionPorts,
  withLifecycleWorkflowClient,
  withWakeTriageClient,
  worldReactionNotifier,
} from "./cloudflare-entry.js";
import { logActivationHintFailure } from "./cloudflare-logs.js";
import { analyticsEngineMetrics } from "./cloudflare-metrics.js";
import {
  type ConsolidationWorkflowEnvelope,
  decodeConsolidationWorkflowEnvelope,
  startDueConsolidation,
  withConsolidationPorts,
  withConsolidationStore,
} from "./consolidation.js";
import {
  CONVERSATION_REFUSAL_STATUS,
  type ConversationStores,
  encodeTalkFrame,
  lastTalkFrame,
  scriptedConversationReply,
  type TurnOwnerAnswer,
  transferAnswer,
} from "./conversations.js";
import {
  type CrisisReferralWorldPolicy,
  crisisReferralWorldPolicyOf,
  judgeCrisisReply,
  readCrisisReferralWorldPolicy,
  type TurnCrisisReferral,
} from "./crisis-referral.js";
import { compareDatabaseFlights, databaseRoundTrip } from "./database-distance.js";
import { retainWork } from "./database-work.js";
import { storeDecisionEvidence } from "./decision-evidence.js";
import {
  type DecisionRecorder,
  recordDecisionEvidence,
  turnDecider,
  utilityDriver,
} from "./decision-shadow.js";
import { engineSpan } from "./engine-telemetry.js";
import { type RuntimeIngestionPorts, UnrecordedGraphProviderRefusal } from "./graph-extraction.js";
import { type LookNews, runWithGuestCitations } from "./guest-citations.js";
import { plainLineOf, readPlainLine, spokenSession, spokenTurn } from "./guest-talk.js";
import { guestCommands } from "./guest-tools/listed-families.js";
import {
  actOperands,
  historyOutcome,
  lookedAct,
  performedFromReceipt,
} from "./guest-tools/outcomes.js";
import { message } from "./guest-tools/schema.js";
import {
  INSPECT_GRANT,
  OBSERVE_GRANT,
  OPERATE_GRANT,
  type OwnerRuntimeState,
} from "./inspector.js";
import { KeptLooks } from "./kept-looks.js";
import { LOCAL_CLOCK_GRANT } from "./local-clock.js";
import type { RuntimeLocalStorage } from "./local-storage.js";
import {
  OwnerMailbox,
  type OwnerMailboxBounds,
  type OwnerMailboxEntry,
  OwnerMailboxError,
  type OwnerMailboxLane,
  type OwnerMailboxRequest,
  type OwnerMailboxState,
  SPACE_MAILBOX_BOUNDS,
} from "./mailbox.js";
import {
  guestActorCapabilities,
  readActorCommandPolicy,
  scopedActorCapabilities,
} from "./mcp-actor-capabilities.js";
import { hasMemberPlay } from "./member-play-bindings.js";
import { shadowAccountingConnection } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { privateDecision } from "./model-players.js";
import {
  actorReplyShadowPolicy,
  moderationShadowDecider,
  moderationShadowPolicy,
  openProviderBlockCase,
  shadowActorMessage,
  shadowActorReply,
} from "./moderation-shadow.js";
import { PostgreSqlSceneStreamReader } from "./observation.js";
import { otlpTelemetrySink } from "./otlp-telemetry-sink.js";
import {
  OWNER_ACTIVATION_BUDGET,
  OwnerActivation,
  type OwnerActivationBudget,
} from "./owner-activation.js";
import { OWNER_SEAT_HEADER, OwnerMovedError } from "./owner-object.js";
import type { ReplaceableOwner } from "./owner-replacement.js";
import { measuresOwners, moveTo, OwnerSeat } from "./owner-seat.js";
import * as owners from "./owners.js";
import { placeAnswerFailure } from "./place-messages.js";
import { PlacePacer } from "./place-pace.js";
import {
  deferPlayHint,
  type PlayHints,
  playChecks,
  playDestination,
  turnHints,
} from "./play-caller.js";
import {
  bindPlayMetrics,
  countPlay,
  type ModelProgress,
  measuredOwner,
  placeRead,
  playStep,
  queuedPass,
  unstalled,
} from "./play-metrics.js";
import { POLICY_SHADOW_MODEL, policyShadowDecider, shadowPolicyWake } from "./policy-shadow.js";
import { evaluatePolicyWake } from "./policy-wakes.js";
import type { Leader } from "./private-worlds.js";
import { seedProvisioningBirth } from "./provisioning-birth.js";
import {
  observePlacement,
  type QualificationOwner,
  qualificationFailure,
  type RouteCheckpoint,
} from "./qualification.js";
import { LOAD_PROBE, type QualificationLoad, qualifyLoad } from "./qualification-load.js";
import {
  type ProbeAction,
  type ProbeRecord,
  RETRY_SECONDS,
  SERVICE_PROBE,
  serviceVersion,
} from "./qualification-services.js";
import { REPLY_JUDGE } from "./reply-claims.js";
import { runningTalkStep, storeTalkSource, talkSource } from "./rerun-source.js";
import {
  readPlanAnswer,
  readPriceAnswer,
  readTalkRegard,
  readVoteAnswer,
} from "./resident-regard.js";
import { ownerObjectName, runtimeRouteName } from "./routing.js";
import type { RulePassState, RulePassTarget } from "./rule-firings.js";
import { type SceneAuthorityFacts, sceneAuthorityFacts } from "./scene-audience.js";
import { SCENE_JOIN_HEADER, verifySceneJoin } from "./scene-connections.js";
import { collectSceneCues, type SceneCueHint } from "./scene-cues.js";
import { SCENE_SOCKET_BOUNDS, SceneDelivery, sceneReads } from "./scene-delivery.js";
import { readScenePerceptions } from "./scene-perceptions.js";
import {
  SCENE_REFERENCE_MODEL,
  SceneReferenceTurns,
  sceneReferenceDecider,
  sceneReferrer,
} from "./scene-reference.js";
import { UsageRefused } from "./space-spend.js";
import type {
  RuntimeEpochs,
  RuntimeInitializationDisposition,
  RuntimeInitializationResult,
  RuntimeInstanceId,
  RuntimeLocalState,
  RuntimeScope,
} from "./types.js";
import { RuntimeRouteKeyMismatchError } from "./types.js";
import { type AdmissionAnswer, admitSpend, admittedShadowDecider } from "./usage-admission.js";
import { waitedResult } from "./visitor-looks/families/waiting.js";
import { refereeModel } from "./visitor-referee.js";
import type { VisitorLease } from "./visitor-webhooks.js";
import { WaitingActs } from "./waiting-acts.js";
import {
  shadowActorWake,
  wakeDayLength,
  wakeTriageDecider,
  wakeTriagePolicy,
} from "./wake-triage.js";
import { qualifyAttachment } from "./wave5-attachment.js";
import * as workflows from "./workflows.js";
import {
  type AlarmPlan,
  assertWorldCommandContext,
  type ClockAdvanceTarget,
  callWorldOwner,
  clockAdvanceComplete,
  HINT_PASS_DEADLINE_MS,
  isWorldWatcher,
  OVERDUE_DEADLINE_LIMIT,
  type OwnedPlace,
  ownerLogIds,
  type PostgreSqlCommandOwner,
  runtimeFailureClass,
  type VisitorLook,
  visitorLogIds,
  WorldCatchingUpError,
  type WorldCommandInput,
  type WorldCommandRpcReply,
  WorldOwnerFailedError,
  worldAuthorization,
  worldCommandGrant,
  worldCommandRpc,
} from "./world-commands.js";

/**
 * How often an attended private world's alarm asks again whether anyone is still there. Decision (no
 * external source): ten minutes, a sixth of the hour after which nobody is, so a clock runs on for at
 * most that much longer and the question costs one short read in ten minutes.
 */
const REST_CHECK_MS = 10 * 60_000;
/** Decision: a pass takes a few database trips, so longer than this is a fault and play goes on. */
const REMEMBERED_BY_MS = 1000;

/** How long after an act starts its recovery alarm goes off, unless the act settles first. */
const RECOVERY_ALARM_MS = 1_000;

type ObjectStorageTransaction = Pick<
  DurableObjectState["storage"],
  "get" | "put" | "setAlarm" | "deleteAlarm"
>;

export interface DurableObjectState {
  readonly id: { readonly name?: string; toString(): string };
  readonly storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    deleteAll?(): Promise<void>;
    list<T>(options: { readonly prefix: string }): Promise<Map<string, T>>;
    /** Resolves once every write so far is on disk. */
    sync(): Promise<void>;
    transaction<T>(operation: (transaction: ObjectStorageTransaction) => Promise<T>): Promise<T>;
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
  abort(reason?: string): void;
  acceptWebSocket?(socket: WebSocket, tags?: string[]): void;
  getTags?(socket: WebSocket): string[];
  getWebSockets?(): WebSocket[];
}

abstract class OwnerAdapter extends DurableObject<RuntimeEnvironment> implements ReplaceableOwner {
  /** Whether this object still is its route's owner, and how far it is from the database. */
  protected readonly seat: OwnerSeat;
  protected readonly local: RuntimeLocalStorage;
  protected readonly instanceId: RuntimeInstanceId;
  constructor(
    protected readonly state: DurableObjectState,
    protected readonly environment: RuntimeEnvironment,
    private readonly ownerKind: "world" | "space",
  ) {
    super(state, environment);
    this.instanceId = `cloudflare:${crypto.randomUUID()}` as RuntimeInstanceId;
    this.local = {
      read: () => state.storage.get<RuntimeLocalState>("runtime-local-state"),
      replace: (value) => state.storage.put("runtime-local-state", value),
    };
    this.seat = new OwnerSeat({
      kind: this.ownerKind,
      name: state.id.name,
      storage: state.storage,
      connect: (work) => runtimeConnection(environment)(work),
      metrics: () => this.metrics,
      logger: () => this.logger,
      beside: (work) => keepWork(state, outsidePlaySession(work)),
      measures: () => this.measuresItself(),
      colo: () => this.dataCenter(),
      roundTrip: (client) => this.roundTrip(client),
      passOn: (scope, seat) => this.passOn(scope, seat),
    });
  }
  /** Internal RPC after canonical deletion. Drop live connections and in-memory state too. */
  async retireExpiredWorld() {
    await this.state.blockConcurrencyWhile(async () => {
      const { storage } = this.state;
      if (!storage.deleteAll) throw new Error("Owner storage cannot be cleared");
      for (const socket of this.state.getWebSockets?.() ?? []) socket.close(1001, "World expired");
      await storage.deleteAlarm();
      await storage.deleteAll();
      await storage.sync();
    });
    setTimeout(() => this.state.abort("World expired"), 0);
  }
  /** What this object still holds for its route goes to the route's owner in `seat`. */
  protected abstract passOn(
    scope: Pick<RuntimeScope, "tenantId" | "worldId" | "timelineId">,
    seat: string,
  ): Promise<void>;
  /** A local run has no data center and no distance; a native test owner says it does. */
  protected measuresItself(): boolean {
    return measuresOwners(this.environment);
  }
  protected dataCenter(): Promise<string> {
    return observePlacement();
  }
  protected roundTrip(client?: PostgreSqlClient): Promise<number> {
    if (client) return databaseRoundTrip(client);
    return runtimeConnection(this.environment)((client) => databaseRoundTrip(client));
  }
  /** For `replace-owner`: where this object runs, whether it is the owner or a new one is tried out. */
  async measureOwner(scope: RuntimeScope, context: TrustedExecutionContext) {
    await this.assertCommandRoute(this.ownerKind, scope, context, OPERATE_GRANT);
    return this.seat.measure();
  }
  abstract handOver(
    ...asked: Parameters<ReplaceableOwner["handOver"]>
  ): ReturnType<ReplaceableOwner["handOver"]>;
  /** Does nothing: the Worker beside the database asks it first, so that the object is created there. */
  async present(): Promise<void> {}
  // Independent digests can finish out of order and admit ResumeWorld before PauseWorld.
  // Share only the calculation, never the caller's grant or the current seat decision.
  private pendingRoute: { key: string; name: Promise<string> } | undefined;

  /** The route is this object's, and the object still its owner. */
  protected async assertOwner(kind: "world" | "space", scope: RuntimeScope): Promise<void> {
    const key = clockKey(scope, kind);
    if (this.pendingRoute?.key !== key)
      this.pendingRoute = { key, name: runtimeRouteName(kind, scope) };
    const pending = this.pendingRoute;
    try {
      if (this.seat.route !== (await pending.name)) throw new RuntimeRouteKeyMismatchError();
    } finally {
      if (this.pendingRoute === pending) this.pendingRoute = undefined;
    }
    await this.seat.held();
  }
  protected async assertCommandRoute(
    kind: "world" | "space",
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    grant?: string,
  ): Promise<void> {
    assertWorldCommandContext(context, scope, grant);
    await this.assertOwner(kind, scope);
  }
  protected get metrics() {
    return analyticsEngineMetrics(this.environment.METRICS);
  }
  /** This incarnation's start, and how it found its local storage: runtime state for the inspector. */
  protected readonly startedAt = clockNow();
  protected initialization:
    | { readonly disposition: RuntimeInitializationDisposition; readonly at: number }
    | undefined;
  /**
   * Records how this incarnation found its local storage, once: at its first initialization, or a
   * `SpaceDO`'s first clock-owner claim, whichever settles first. Later requests check that state
   * again, but they are not another rehydration or reconcile.
   */
  protected initialized(scope: RuntimeScope, disposition: RuntimeInitializationDisposition): void {
    if (this.initialization !== undefined) return;
    this.initialization = { disposition, at: clockNow() };
    recordMetric(this.metrics, {
      name: "owner_initializations",
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      label: disposition,
      value: 1,
    });
  }
  /** Initializes a request's owner shell; the incarnation's first initialization is recorded. */
  protected async initializeShell(
    shell: { initialize(context: TrustedExecutionContext): Promise<RuntimeInitializationResult> },
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<RuntimeInitializationResult> {
    const result = await shell.initialize(context);
    this.initialized(scope, result.disposition);
    return result;
  }
  #logger: RuntimeLogger | undefined;
  /** Composed once per isolate instance: the release and environment are fixed for its life. */
  protected get logger(): RuntimeLogger {
    this.#logger ??= runtimeLogger(this.environment);
    return this.#logger;
  }
  protected options(scope: RuntimeScope) {
    if (this.seat.route === undefined) throw new Error("named runtime route required");
    const dependencies = composeRuntime(this.environment);
    return {
      journal: dependencies.journal,
      scope,
      routeName: this.seat.route,
      runtimeInstanceId: this.instanceId,
      storage: this.local,
      canonical: dependencies.canonical,
    };
  }
}

function sealedDue(clock: ClockOwnerState | undefined, through: bigint) {
  return (
    clock?.policy.running &&
    !clock.previewStopped &&
    clock.sealedDeadline !== undefined &&
    clock.sealedDeadline <= through
  );
}

function sealedAct({ type, payload }: WorldCommandInput["command"]) {
  if (
    type !== "visitor.commons" ||
    !payload ||
    typeof payload !== "object" ||
    !("action" in payload)
  )
    return false;
  const { action } = payload;
  if (!action || typeof action !== "object" || !("kind" in action)) return false;
  return (
    action.kind === "game-orders" ||
    action.kind === "game-choose" ||
    action.kind === "game-withdraw"
  );
}

async function tracedCommand<T>(
  traceId: string,
  parentSpanId: string | undefined,
  worldId: string,
  commandId: string | undefined,
  work: () => Promise<WorldCommandRpcReply<T>>,
): Promise<WorldCommandRpcReply<T>> {
  const spanId = freshTraceId().slice(-16);
  const startMs = clockNow();
  let outcome = "failed";
  try {
    const reply = await withTrace(
      { traceId, spanId, ...(commandId === undefined ? {} : { commandId }) },
      work,
    );
    if (reply.ok) {
      const value = reply.value;
      outcome =
        typeof value === "object" &&
        value !== null &&
        "outcome" in value &&
        value.outcome === "rejected"
          ? "rejected"
          : "succeeded";
    }
    return reply;
  } finally {
    engineSpan({
      kind: "command",
      name: "clockgrove.command",
      traceId,
      spanId,
      parentSpanId,
      startMs,
      outcome,
      worldId,
    });
  }
}

async function tracedPass<T>(
  kind: "perception" | "rule" | "belief_check" | "salience_scoring" | "consolidation",
  parent: TraceContext,
  worldId: string,
  work: () => Promise<T>,
): Promise<T> {
  const spanId = freshTraceId().slice(-16);
  const startMs = clockNow();
  let outcome = "failed";
  try {
    const result = await withTrace({ ...parent, spanId }, work);
    outcome = "succeeded";
    return result;
  } finally {
    engineSpan({
      kind: "pass",
      name: `clockgrove.pass.${kind}`,
      traceId: parent.traceId,
      spanId,
      parentSpanId: parent.spanId,
      worldId,
      outcome,
      startMs,
    });
  }
}

export class WorldDO extends OwnerAdapter {
  constructor(state: DurableObjectState, environment: RuntimeEnvironment) {
    super(state, environment, "world");
  }
  /** A world's owner holds nothing for its route: no command comes through it. */
  protected async passOn(): Promise<void> {}
  async handOver(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    from: string | null,
    next: string,
    measurement: OwnerMeasurement,
  ): Promise<"replaced" | "busy"> {
    await this.assertCommandRoute("world", scope, context, OPERATE_GRANT);
    if (this.seat.seat !== from) return "busy";
    const to = moveTo(scope, context, next, measurement);
    return this.seat.give(scope, to, (placements, authorization) =>
      placements.replace(authorization, this.seat.owner(scope, null), to),
    );
  }

  // A dedicated object per SDK subscription id serializes all isolates. Keep secrets
  // only in memory: losing the object invalidates every outstanding sender.
  #visitorLease: VisitorLease | undefined;
  #leaseExpiry?: ReturnType<typeof setTimeout>;

  async readVisitorLease() {
    return this.#visitorLease;
  }

  async replaceVisitorLease(expected: string | undefined, next?: VisitorLease) {
    if (this.#visitorLease?.generation !== expected) return false;
    clearTimeout(this.#leaseExpiry);
    this.#visitorLease = next;
    if (next) {
      // SDK expiry is platform time. Keep the record one second for SDK expiry callbacks.
      this.#leaseExpiry = setTimeout(
        () => {
          if (this.#visitorLease === next) this.#visitorLease = undefined;
        },
        Math.max(0, next.record.expiresAt - toPlatform(clockNow())) + 1000,
      );
    }
    return true;
  }

  async initialize(scope: RuntimeScope, context: TrustedExecutionContext) {
    // Before the block: an error thrown out of it resets the object.
    await this.seat.held();
    return this.state.blockConcurrencyWhile(() =>
      this.initializeShell(new owners.WorldDO(this.options(scope)), scope, context),
    );
  }
  async validateRequestEpochs(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    epochs: RuntimeEpochs,
  ) {
    await this.seat.held();
    return this.state.blockConcurrencyWhile(async () => {
      const shell = new owners.WorldDO(this.options(scope));
      await this.initializeShell(shell, scope, context);
      shell.validateRequestEpochs(epochs);
    });
  }
}
type AlarmActivation = Readonly<{ id: string; policyVersion: bigint; ownerGeneration: bigint }>;
/**
 * The native alarm's wall time and why it was set: from the durable plan, or the recovery alarm
 * installed before work. Kept beside the alarm, for its lateness when delivered.
 */
type AlarmMark = Readonly<{ at: number; label: "planned" | "recovery" }>;
/** The catch-up an alarm hands its remaining work to, and its batch: why it stopped, and its ms. */
type AlarmOutcome = readonly [
  Awaited<ReturnType<PostgreSqlCommandOwner["registerCatchUp"]>>,
  Readonly<{ label: "drained" | "refused" | "continued" | "catch-up"; ms: number }> | undefined,
];
/** A client request's mailbox identity: its scope, trusted trace context, command and route epoch. */
/** A run step's summary within the 256 octets the journal keeps, cut between characters. */
function stepSummary(text: string): string {
  return text.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(256)).read);
}

/**
 * Decision (issue 2166): how long an act waits for the time it took to be lived through before it
 * answers `world_catching_up`: 20 s, inside the space mailbox's 30 s `requestDeadlineMs`, as the
 * guest tools wait for a world that catches up.
 */
export const PLAYED_TIME_WAIT_MS = 20_000;

/** Decision: after the mailbox's own 30 s deadline, which says more about why an act waited. */
const PLACE_TURN_DEADLINE_MS = 40_000;

/** Before a character's id, the key its held model answer is stored under (`LateChoices`). */
const LATE_CHOICE = "late-choice:";

function requestEntry(
  kind: "command" | "resume" | "inspect",
  scope: RuntimeScope,
  context: TrustedExecutionContext,
  input?: WorldCommandInput,
): OwnerMailboxRequest {
  const ids = {
    requestId: context.requestId,
    correlationId: context.correlationId,
    ...(input === undefined ? {} : { commandId: input.command.commandId }),
  };
  // The entry's IDs are only logged: a visitor's caller-made ones are kept in generated form only.
  return {
    kind,
    scope,
    ...(input !== undefined && isVisitorCommand(input.command.type) ? visitorLogIds(ids) : ids),
    ...(input === undefined ? {} : { routeEpoch: input.epochs.routingEpoch }),
    ...(input === undefined || input.previewStep ? {} : { act: true }),
  };
}
/** A catch-up entry; prepare and step requests for one Workflow run each share a waiting entry. */
function catchUpEntry(
  envelope: CatchUpWorkflowEnvelope,
  operation: "prepare" | "step",
): OwnerMailboxRequest {
  const run = envelope.applicationRunId;
  return { kind: "catch-up", requestId: run, clockKey: clockKey(envelope, operation, run) };
}
/** Clock work's coalescing key: what the entry serves, so only interchangeable requests join. */
function clockKey({ tenantId, worldId, timelineId, spaceId }: RuntimeScope, ...rest: string[]) {
  return JSON.stringify([tenantId, worldId, timelineId, spaceId, ...rest]);
}
function mailboxLogIds({ scope, correlationId, requestId, commandId }: OwnerMailboxEntry) {
  return { ...scope, correlationId, requestId, commandId };
}
interface SceneReadAuthority {
  readonly personaId: string;
  readonly key: string;
  readonly scope: RuntimeScope;
  readonly context: TrustedExecutionContext;
  readonly facts: SceneAuthorityFacts;
}
type LoadWake = { owner: QualificationOwner; due: number; commands?: number };

// The most bounded activations the Wave 3 catch-up storm probe runs before it fails.
const STORM_STEPS = 20;

/** Decision: well over a pass's usual second; a slower one is finished by the new owner's passes. */
const SETTLE_PASSES_MS = 5_000;

export class SpaceDO extends OwnerAdapter {
  // A mailbox entry or journal batch can run under another turn's async context.
  private readonly hintsByAct = new WeakMap<
    WorldCommandInput,
    { hints: PlayHints; rules: PlayHints }
  >();

  protected async sendPlayHints(hints: PlayHints) {
    await Promise.allSettled(hints.map((send) => send()));
  }

  // Only consuming reads share a turn, from reading the cursor through advancing it.
  // Never hold this across a command or a wait for news. PostgreSQL keeps the position.
  private readonly feeds = new Map<string, Promise<void>>();
  private async consume<T>(principal: string, read: () => Promise<T>): Promise<T> {
    const previous = this.feeds.get(principal);
    const done = Promise.withResolvers<void>();
    this.feeds.set(principal, done.promise);
    try {
      await previous;
      return await read();
    } finally {
      done.resolve();
      if (this.feeds.get(principal) === done.promise) this.feeds.delete(principal);
    }
  }

  private readonly readers = new Set<() => void>();

  private readonly joining = new AsyncLocalStorage<Promise<void>>();

  async playTurn(turn: PlaceTurn) {
    await this.assertCommandRoute(
      "space",
      turn.home,
      turn.context,
      isWorldWatcher(turn.context) ? "runtime:world-observe" : undefined,
    );
    const changes = (wake: () => void) => {
      this.readers.add(wake);
      return () => this.readers.delete(wake);
    };
    const handedOff = turn.answered?.().catch(() => undefined);
    const answer = () =>
      measuredOwner(true, () =>
        withTrace({ traceId: turn.traceId, spanId: turn.spanId }, () =>
          unstalled(PLACE_TURN_DEADLINE_MS, () =>
            answerPlaceTurn(
              this.environment,
              this,
              this.looks,
              turn,
              changes,
              (read) => this.consume(turn.context.principalId, read),
              (scope) => this.place?.journal.clockFacts(scope)?.revision,
              handedOff,
              () => this.loadPlayPlace(turn.home, turn.context),
              async (input, context) => {
                if (!this.joining.getStore() || input.scope.timelineId.startsWith("branch:"))
                  return;
                await this.assertCommandRoute(
                  "space",
                  input.scope,
                  context,
                  worldCommandGrant(input),
                );
                await this.assertTakesActs(input);
                await this.claimAlarmGeneration(input.scope, undefined, true);
              },
            ),
          ),
        ),
      );
    // A deferred join rule can move the revision a warning will bind to.
    if (this.movesWithPlay && turn.name === "play_act") await this.settledRules();
    if (turn.name !== "private_join") {
      const hints: PlayHints = [];
      const batch: { pending?: PlayHints; flush: () => Promise<void> } = {
        pending: hints,
        flush: () => outsidePlaySession(() => this.sendPlayHints(hints.splice(0))),
      };
      try {
        return await turnHints.run(batch, answer);
      } finally {
        // A timed-out clock can still commit. Its later hints must run immediately.
        delete batch.pending;
        // Yield the RPC answer before starting independent passes. Outside the turn these
        // use their own connections, never the caller's admission or its journal session.
        if (hints.length)
          keepWork(
            this.state,
            (handedOff ?? new Promise<void>((resolve) => setTimeout(resolve, 0))).then(() =>
              this.sendPlayHints(hints),
            ),
          );
      }
    }
    // If the door disappears after the commit, its lost answer must not strand work.
    return this.joining.run(handedOff ?? Promise.resolve(), answer);
  }

  constructor(state: DurableObjectState, environment: RuntimeEnvironment) {
    super(state, environment, "space");
  }

  /**
   * Gives this place to the new owner in `next` (issue 2072), as one entry of this owner's lane: every
   * act before it is written and answered here, and every act behind it is refused undecided and goes
   * to the new owner, so none is lost and none is decided twice. The recovery alarm is set first: should
   * this object die at any moment from here on, that alarm finds the seat given and passes the rest on.
   */
  async handOver(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    from: string | null,
    next: string,
    measurement: OwnerMeasurement,
  ): Promise<"replaced" | "busy"> {
    await this.assertCommandRoute("space", scope, context, OPERATE_GRANT);
    if (this.seat.seat !== from) return "busy";
    const to = moveTo(scope, context, next, measurement);
    // A rule's command re-enters this lane, so its pass is let finish before the hand-over joins it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([this.settledRules(), this.settledPerceptions()]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, SETTLE_PASSES_MS);
      }),
    ]);
    clearTimeout(timer);
    const entry = {
      kind: "reconcile-alarm",
      clockKey: clockKey(scope, "hand-over", next),
      inTurn: true,
    } as const;
    return this.admit(entry, scope, async () => {
      const generation = await this.claimAlarmGeneration(scope);
      await this.retainAlarm(scope, generation);
      return this.seat.give(
        scope,
        to,
        async (placements, authorization) => {
          await placements.handOver(
            authorization,
            this.seat.owner(scope, scope.spaceId),
            { ownerId: this.instanceId, generation },
            to,
          );
          await this.handedOver();
        },
        { ready: () => this.sendChoices(scope, next) },
      );
    });
  }
  /**
   * The model answers held here go to the object in `next` before the seat does: no step runs here any
   * more, and the new owner's first may be a retry of one that took an answer. Without them, no move.
   */
  private async sendChoices(scope: RuntimeScope, next: string): Promise<true> {
    const kept = await this.state.storage.list<HeldChoice | null>({ prefix: LATE_CHOICE });
    const choices = new Map([...kept].filter(([, held]) => held !== null));
    if (choices.size > 0) {
      const target = await this.ownerIn(scope, next);
      if (target.takeChoices === undefined) throw new Error("space owner hand-over unavailable");
      await target.takeChoices(choices);
    }
    return true;
  }
  /** What the old owner held (`sendChoices`), in an object that isn't the owner yet and does no work. */
  async takeChoices(choices: ReadonlyMap<string, HeldChoice | null>): Promise<void> {
    for (const [key, held] of choices) await this.state.storage.put(key, held);
    await this.state.storage.sync();
  }
  private async ownerIn(scope: RuntimeScope, seat: string) {
    const name = ownerObjectName(await runtimeRouteName("space", scope), seat);
    return durableObject(this.environment, this.environment.SPACE_DO, name);
  }
  /** Runs once the seat is given and before anything else; a test owner crashes here. */
  protected async handedOver(): Promise<void> {}

  /** The new owner's first work: the clock's alarm, and the rules of what was last committed. */
  async takeOver(scope: RuntimeScope): Promise<void> {
    await this.reconcileAlarm(scope);
    const generation = await this.claimAlarmGeneration(scope);
    const head = await this.withOwner((owner) =>
      owner.reader.clockOwner(scope, generation, {
        executionEnabled: ruleExecutionEnabled(this.environment),
      }),
    );
    if (head?.unsettledRuleHead !== undefined)
      this.queueRulePass({
        scope: { ...scope, partitionId: head.partitionId },
        partitionSequence: head.unsettledRuleHead,
      });
  }

  /**
   * The clock first: this object's alarm goes only once the new owner has set its own. Then the
   * scene's sockets, which can't move: each is told to reconnect, and finds the new owner.
   */
  protected async passOn(_scope: unknown, seat: string): Promise<void> {
    this.place = undefined;
    const scope = await this.state.storage.get<RuntimeScope>("clock-alarm-scope");
    if (scope !== undefined) {
      // A failure below leaves an alarm that tries again.
      await this.state.storage.setAlarm(toPlatform(clockNow() + RECOVERY_ALARM_MS));
      const next = await this.ownerIn(scope, seat);
      if (next.takeOver === undefined) throw new Error("space owner hand-over unavailable");
      await next.takeOver(scope);
    }
    await this.writeAlarm(async (transaction) => {
      // An act that was still settling here finds no generation of its own, and sets no alarm.
      await transaction.put("clock-alarm-generation", null);
      await transaction.deleteAlarm();
      return undefined;
    });
    for (const socket of this.state.getWebSockets?.() ?? [])
      try {
        this.sceneDelivery.moved(socket);
      } catch {
        /* A socket that is already gone has nothing to be told. */
      }
  }

  // The waiting RPC owns the wake. Eviction loses the request, never a durable authorization.
  private loadWake: LoadWake | undefined;

  private runLoad(owner: QualificationOwner, load: QualificationLoad) {
    const { context, scope } = owner;
    return this.admit(
      load === "hotSpace" ? requestEntry("command", scope, context) : { kind: "alarm" },
      scope,
      () =>
        withActorCapabilityClient(this.environment, (client) =>
          qualifyLoad(client, owner, load, async (clock, wallTime) => {
            const ownerGeneration = await clock.clockOwnerGeneration(scope);
            const before = await clock.reader.clockOwner(scope, ownerGeneration);
            if (!before || !(await clock.catchUpPending(scope, wallTime, ownerGeneration)))
              throw new Error("No overdue clock work");
            const run = crypto.randomUUID();
            let commands = 0;
            let pending = true;
            // One bounded activation per step, as the alarm and then its durable catch-up run them:
            // a slow database can end an activation before its due work is done (staging's did,
            // run 49762410766), and production carries the rest in catch-up steps. The probe rolls
            // back, so it cannot hand off and runs those steps here. Each step starts at least one
            // attempt; the waiting RPC gives up after 20 s, so this bound is only a backstop.
            for (let step = 0; pending && step < STORM_STEPS; step++) {
              const stopped = await this.activateClock(
                clock,
                scope,
                { id: `${run}:${step}`, policyVersion: before.policy.version, ownerGeneration },
                wallTime,
                performance.now(),
                (results) => {
                  if (results.some((result) => result.outcome !== "committed"))
                    throw new Error("Storm command refused");
                  commands += results.length;
                },
              );
              if (stopped === "refused") break;
              pending = await clock.catchUpPending(scope, wallTime, ownerGeneration);
            }
            if (pending) throw new Error("Incomplete catch-up");
            return commands;
          }),
        ),
    );
  }

  async qualificationLoad(owner: QualificationOwner, load: QualificationLoad, version: string) {
    if (
      this.state.id.name !== LOAD_PROBE ||
      !version ||
      version !== serviceVersion(this.environment)
    )
      throw new Error("Load qualification unavailable");
    assertWorldCommandContext(owner.context, owner.scope, "runtime:world-operate");
    const objectId = this.state.id.toString();
    if (load === "hotSpace") {
      assertWorldCommandContext(owner.context, owner.scope);
      const result = this.runLoad(owner, load);
      return { objectId, depth: this.mailboxState().depth, commands: await result };
    }
    assertWorldCommandContext(owner.context, owner.scope, "runtime:world-clock");
    if (this.loadWake) throw new Error("Storm already armed");
    const wake: LoadWake = { owner, due: clockNow() };
    this.loadWake = wake;
    try {
      await this.state.storage.setAlarm(toPlatform(wake.due));
      // Same 20s delivery budget and cadence as the service probe, outside the mailbox.
      for (let poll = 0; poll < 40; poll++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
        if (wake.commands !== undefined) {
          if (!wake.commands) throw new Error("Storm alarm failed");
          return { objectId, commands: wake.commands };
        }
      }
      throw new Error("Storm alarm missed");
    } finally {
      this.loadWake = undefined;
    }
  }

  async qualificationService(
    message: ProbeRecord["message"],
    action: ProbeAction,
  ): Promise<boolean> {
    if (
      this.state.id.name !== SERVICE_PROBE ||
      !message.version ||
      serviceVersion(this.environment) !== message.version
    )
      return false;
    const storage = this.state.storage;
    if (action.kind === "start") {
      // The single-alarm limit: arm for two retry intervals and replace with one.
      const due = clockNow() + RETRY_SECONDS * 1000;
      await storage.put<ProbeRecord>(SERVICE_PROBE, { message, due });
      await storage.setAlarm(toPlatform(due + RETRY_SECONDS * 1000));
      if ((await storage.getAlarm()) !== toPlatform(due + RETRY_SECONDS * 1000)) return false;
      await storage.setAlarm(toPlatform(due));
      return (await storage.getAlarm()) === toPlatform(due);
    }
    // Commit the claim before the Queue consumer can export or send, even on duplicate delivery.
    return storage.transaction(async (transaction) => {
      const record = await transaction.get<ProbeRecord>(SERVICE_PROBE);
      if (!record || record.message.traceparent !== message.traceparent) return false;
      if (action.kind === "status")
        return Boolean(record.alarm && record.sent && record.redelivery);
      if (action.kind === "sent" && record.redelivery && !record.sent) record.sent = true;
      else if (action.kind === "delivery" && action.attempt === 1 && !record.first)
        record.first = { id: action.id, at: clockNow() };
      else if (
        action.kind === "delivery" &&
        action.attempt === 2 &&
        !record.redelivery &&
        record.first?.id === action.id &&
        clockNow() - record.first.at >= RETRY_SECONDS * 1000
      )
        record.redelivery = true;
      else return false;
      await transaction.put(SERVICE_PROBE, record);
      return true;
    });
  }

  private async assertPlacementProbe(scope: RuntimeScope, context: TrustedExecutionContext) {
    const local = this.environment.PROVIDER_ENVIRONMENT === "local";
    if (
      !local &&
      (this.environment.PROVIDER_ENVIRONMENT !== "staging" ||
        this.environment.RUNTIME_ORIGIN !== "https://staging.clockgrove.dev")
    )
      throw new Error("Placement qualification unavailable");
    await this.assertCommandRoute("space", scope, context, "runtime:world-operate");
    return local;
  }

  /** Staging's comparison of newly created owners on one warm connection per owner. */
  async qualificationOwnerPlacement(scope: RuntimeScope, context: TrustedExecutionContext) {
    await this.assertPlacementProbe(scope, context);
    const [colo, timings] = await Promise.all([
      this.seat.measureColo(),
      runtimeConnection(this.environment)(compareDatabaseFlights),
    ]);
    return { colo, ...timings };
  }

  /** Staging's busy-place measurement: where this owner runs (`qualifyPlacement`). */
  async qualificationPlacement(scope: RuntimeScope, context: TrustedExecutionContext) {
    const local = await this.assertPlacementProbe(scope, context);
    const { colo, roundTripMs } = await this.seat.measure();
    if (!local && colo === null) throw new Error("Placement observation failed");
    return {
      route: this.seat.route,
      colo: local ? "hosted only" : colo,
      databaseRoundTripMs: roundTripMs,
    };
  }

  async qualificationRoute(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    candidate: string,
    nonce: string | null,
  ) {
    const local = this.environment.PROVIDER_ENVIRONMENT === "local";
    const version = local ? "hosted only" : this.environment.QUALIFICATION_VERSION?.id;
    if (
      !version ||
      (!local &&
        (this.environment.PROVIDER_ENVIRONMENT !== "staging" ||
          this.environment.RUNTIME_ORIGIN !== "https://staging.clockgrove.dev"))
    )
      throw new Error("Route qualification unavailable");
    let guard: "current" | "refused" = "current";
    try {
      await this.assertCommandRoute("space", scope, context, "runtime:world-operate");
    } catch (error) {
      if (!(error instanceof RuntimeRouteKeyMismatchError)) throw error;
      guard = "refused";
    }
    const key = "qualification-wave3-route";
    const instance = this.instanceId;
    let checkpoint: RouteCheckpoint;
    if (nonce !== null) {
      checkpoint = { candidate, nonce, version, instance };
      await this.state.storage.put(key, checkpoint);
    } else {
      const saved = await this.state.storage.get<RouteCheckpoint>(key);
      // The native harness can evict the canonical SpaceDO only.
      if (
        !saved ||
        saved.candidate !== candidate ||
        (!local && saved.version === version) ||
        ((!local || guard === "current") && saved.instance === instance)
      )
        throw new Error("Missing checkpoint or unchanged SpaceDO");
      checkpoint = saved;
    }
    const placement =
      nonce === null && guard === "current"
        ? { colo: local ? "hosted only" : await observePlacement() }
        : {};
    return { route: this.seat.route, guard, checkpoint, instance, version, ...placement };
  }

  protected readonly sceneDelivery = new SceneDelivery<SceneReadAuthority>(
    (attachment) => this.authorizeScene(attachment),
    async (attachment, authority, from) => {
      const result = await this.admit(
        { kind: "inspect", scope: authority.scope },
        authority.scope,
        () => this.readScene(attachment, authority, from),
      );
      // A batch commits beside this read: the feed needs the cues of every event the read saw.
      if (result.stored) await this.place?.journal.notified(result.stored.coveredHeadSequence);
      return result;
    },
    (error) =>
      this.logger.log(
        runtimeLogRecord("error", "world_owner_failed", { failureClass: "internal" }, error),
      ),
    () => this.metrics,
    clockNow,
    (attachment, authority, request) =>
      this.admit({ kind: "inspect", scope: authority.scope }, authority.scope, () =>
        withLifecycleWorkflowClient(this.environment, (client) =>
          readScenePerceptions(
            client,
            composeWorldOwnerReader(this.environment, client),
            authority.context,
            { ...attachment, principalId: authority.context.principalId },
            {
              ...request,
              worldMedia: this.environment.WORLD_MEDIA,
              artifacts: composeArtifactStore(this.environment, client),
            },
          ),
        ),
      ),
    (work) => this.state.waitUntil(work),
    () => this.state.getWebSockets?.() ?? [],
  );
  /** One membership lookup: the current grants and ceiling, never an attachment's stale copy. */
  protected async authorizeScene(
    attachment: SceneConnectionAttachment,
  ): Promise<SceneReadAuthority> {
    const { privacyClass: _privacyClass, interest, ...scope } = attachment.audience;
    // Attachments carry identity and scope, never a surviving authority grant.
    const authentication = composeRuntime(this.environment).authentication;
    const reader =
      scope.timelineId.startsWith("branch:") && attachment.callerKind === "person"
        ? (authentication.physicalReadWorld ?? authentication.world)
        : authentication.world;
    const authority = await reader.resolveWorld(attachment.principalId, scope);
    if (
      authority === undefined ||
      authority.banned === true ||
      authority.guestSignedIn ||
      authority.principalId !== attachment.principalId ||
      authority.tenantId !== scope.tenantId ||
      authority.worldId !== scope.worldId ||
      authority.timelineId !== scope.timelineId ||
      authority.spaceId !== scope.spaceId ||
      !authority.grants.some((grant) => grant === OBSERVE_GRANT) ||
      !authority.privacyCeiling.allowedCategories.includes("public_scene")
    )
      throw new AuthorizationRefusedError("scene audience refused");
    const facts = sceneAuthorityFacts(
      authority.grants,
      authority.privacyCeiling,
      attachment.talkRefused === true,
    );
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      principalId: authority.playerPrincipalId ?? authority.principalId,
      worldMembershipId: authority.membershipId,
      personaId: authority.personaId,
      roles: authority.roles,
      grants: [OBSERVE_GRANT],
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      correlationId: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      callerKind: attachment.callerKind,
      facts: {},
      authentication: attachment.authentication,
      codeVersion: authentication.codeVersion,
      protocolVersion: 1,
    });
    return {
      personaId: authority.personaId,
      key: JSON.stringify([scope, interest, facts]),
      scope,
      context,
      facts,
    };
  }
  protected async readScene(
    attachment: SceneConnectionAttachment,
    authority: SceneReadAuthority,
    from: bigint | null,
  ) {
    return withLifecycleWorkflowClient(this.environment, (client) =>
      new PostgreSqlSceneStreamReader(
        client,
        composeWorldOwnerReader(this.environment, client),
      ).read(
        { ...attachment, principalId: authority.context.principalId },
        from,
        authority.context,
        authority.facts,
      ),
    );
  }
  private sceneFanout: Promise<void> | undefined;
  private nextScene?: ReturnType<typeof queuedPass>;
  private pendingCues: SceneCueHint[] = [];
  private notifyScene(): void {
    for (const wake of this.readers) wake();
    this.readers.clear();
    this.nextScene ??= queuedPass();
    if (this.sceneFanout !== undefined) return;
    const work = (async () => {
      while (this.nextScene) {
        const pass = this.nextScene;
        delete this.nextScene;
        try {
          await pass.run(() => this.fanoutScene());
        } finally {
          pass.finish();
        }
      }
    })();
    this.sceneFanout = work;
    this.state.waitUntil(
      work.finally(() => {
        if (this.sceneFanout === work) {
          this.sceneFanout = undefined;
          if (this.nextScene) this.notifyScene();
        }
      }),
    );
  }
  private async fanoutScene(): Promise<void> {
    // One authority lookup per principal; one PostgreSQL read and encoding per decided audience.
    const reads = sceneReads(this.pendingCues);
    this.pendingCues = [];
    const sockets = this.state.getWebSockets?.() ?? [];
    for (const socket of sockets) {
      try {
        await this.sceneDelivery.publish(socket, reads);
      } catch (error) {
        // Projection delivery cannot undo a committed command. Recovery reads PostgreSQL again.
        this.logger.log(
          runtimeLogRecord("error", "world_owner_failed", { failureClass: "internal" }, error),
        );
      }
    }
    // The operator lane: safe connection metadata, encoded once, sent only to operator audiences.
    const attachments = sockets.map((socket) =>
      decodeSceneConnectionAttachment(socket.deserializeAttachment()),
    );
    const first = attachments[0];
    if (first === undefined) {
      this.sceneDelivery.measure(reads);
      return;
    }
    const { privacyClass: _privacyClass, interest: _interest, ...scope } = first.audience;
    const wire = encodeOperatorSceneMessage({
      protocolVersion: 1,
      messageId: crypto.randomUUID(),
      sentAt: nowDate().toISOString(),
      ...scope,
      lane: "operator",
      type: "connections",
      payload: {
        connections: attachments.map(
          ({ principalId, acknowledgedRevision, connectionVersion }) => ({
            principalId,
            acknowledgedRevision,
            connectionVersion,
          }),
        ),
      },
    });
    let operators = 0;
    for (const socket of sockets)
      if (this.sceneDelivery.operate(socket, wire, reads)) operators += 1;
    this.sceneDelivery.measure(reads, operators);
  }
  private sceneAdmission(
    scope: { tenantId: string; worldId: string } | undefined,
    label: "admitted" | "refused",
  ): void {
    if (scope === undefined) return;
    recordMetric(this.metrics, { name: "scene_admissions", ...scope, label, value: 1 });
  }
  /** Internal-only route: the gateway strips all external authority before forwarding its assertion. */
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/v1/projection" || request.method !== "GET")
      return new Response(null, { status: 404 });
    if (
      request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
      request.headers.get("sec-websocket-protocol") !== SCENE_PROTOCOL
    )
      return Response.json({ error: "incompatible_protocol" }, { status: 426 });
    // Unverified claims have no trustworthy tenant or world, so a refusal there records nothing.
    let known: { tenantId: string; worldId: string } | undefined;
    try {
      const claims = await verifySceneJoin(
        this.environment.RUNTIME_SIGNING_SECRET ?? "",
        request.headers.get(SCENE_JOIN_HEADER) ?? "",
      );
      const { privacyClass: _privacyClass, interest: _interest, ...scope } = claims.audience;
      known = { tenantId: scope.tenantId, worldId: scope.worldId };
      await this.assertOwner("space", scope);
      return await this.admit(
        { kind: "inspect", scope, routeEpoch: claims.authorityEpoch },
        scope,
        async (_activation, entry) => {
          // Reconstruct only the assertion's narrow authority, and never retain this execution context.
          const context = constructTrustedExecutionContext({
            version: 1,
            ...scope,
            principalId: claims.principalId,
            roles: [],
            grants: [OBSERVE_GRANT],
            privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
            correlationId: crypto.randomUUID(),
            requestId: crypto.randomUUID(),
            callerKind: claims.callerKind,
            facts: {},
            authentication: claims.authentication,
            codeVersion: "scene-join",
            protocolVersion: 1,
          });
          const canonical = await composeRuntime(this.environment).canonical.loadReadyRuntimeState(
            context,
            scope,
          );
          if (canonical.authorityEpoch !== claims.authorityEpoch) {
            this.sceneAdmission(known, "refused");
            return Response.json({ error: "stale_authority_epoch" }, { status: 409 });
          }
          if (clockNow() >= claims.expiresAt)
            throw new AuthenticationRefusedError("expired scene join assertion");
          // An active mailbox entry may outlive its caller. Never accept a socket after that deadline.
          if (entry.deadlineAt !== null && clockNow() >= entry.deadlineAt)
            throw new OwnerMailboxError(
              "owner_mailbox_timeout",
              this.mailboxBounds().retryAfterSeconds,
            );
          if (this.state.acceptWebSocket === undefined)
            throw new Error("native hibernation API required");
          const resident = (this.state.getWebSockets?.() ?? []).map(
            (socket) => decodeSceneConnectionAttachment(socket.deserializeAttachment()).principalId,
          );
          if (
            resident.length >= SCENE_SOCKET_BOUNDS.perSpace ||
            resident.filter((principalId) => principalId === claims.principalId).length >=
              SCENE_SOCKET_BOUNDS.perPrincipal
          ) {
            this.sceneAdmission(known, "refused");
            return Response.json(
              { error: "scene_connections_full" },
              {
                status: 503,
                headers: { "retry-after": String(this.mailboxBounds().retryAfterSeconds) },
              },
            );
          }
          const pair = new WebSocketPair();
          pair[1].serializeAttachment({
            principalId: claims.principalId,
            audience: claims.audience,
            acknowledgedRevision: null,
            connectionVersion: 1,
            callerKind: claims.callerKind,
            authentication: claims.authentication,
            ...(claims.talkRefused === undefined ? {} : { talkRefused: true }),
          });
          const probeEnabled =
            this.environment.PROVIDER_ENVIRONMENT === "local" ||
            this.environment.PROVIDER_ENVIRONMENT === "staging";
          this.state.acceptWebSocket(pair[1], probeEnabled ? [crypto.randomUUID()] : []);
          this.sceneDelivery.admitted(pair[1], claims.authorityEpoch);
          this.sceneAdmission(known, "admitted");
          const init = {
            status: 101,
            webSocket: pair[0],
            headers: { "sec-websocket-protocol": SCENE_PROTOCOL },
          };
          return new Response(null, init);
        },
      );
    } catch (error) {
      if (error instanceof OwnerMovedError)
        return new Response(null, { status: 421, headers: { [OWNER_SEAT_HEADER]: error.seat } });
      if (error instanceof AuthenticationRefusedError || error instanceof AuthorizationRefusedError)
        this.sceneAdmission(known, "refused");
      if (error instanceof AuthenticationRefusedError)
        return Response.json({ error: "authentication_refused" }, { status: 401 });
      if (error instanceof OwnerMailboxError)
        return Response.json(
          { error: error.code },
          { status: 503, headers: { "retry-after": String(error.retryAfterSeconds) } },
        );
      throw error;
    }
  }
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (
      (this.environment.PROVIDER_ENVIRONMENT === "local" ||
        this.environment.PROVIDER_ENVIRONMENT === "staging") &&
      (message === "wave5:save" || message === "wave5:open" || message === "wave5:verify")
    ) {
      try {
        const attachment = decodeSceneConnectionAttachment(socket.deserializeAttachment());
        if (
          attachment.authentication.method === "issuer-token" &&
          clockNow() >= attachment.authentication.expiresAt
        )
          return this.sceneDelivery.disconnect(socket, "authentication_expired");
        const { facts } = await this.authorizeScene(attachment);
        if (
          !facts.inspect ||
          !(await qualifyAttachment(
            message,
            socket,
            this.state.getTags?.(socket)[0],
            this.instanceId,
            this.environment.PROVIDER_ENVIRONMENT === "local"
              ? "local"
              : this.environment.QUALIFICATION_VERSION?.id,
            () =>
              this.sceneDelivery.resume(socket, {
                protocolVersion: 1,
                type: "resume",
                lastAppliedRevision: null,
              }),
          ))
        )
          this.sceneDelivery.disconnect(socket, "unauthorized");
      } catch (error) {
        this.sceneDelivery.disconnect(
          socket,
          error instanceof AuthorizationRefusedError ? "unauthorized" : "internal_error",
        );
      }
      return;
    }
    let control;
    try {
      if (typeof message !== "string") throw new ContractDecodeError("control", "text required");
      control = parseSceneClientControl(message);
    } catch (error) {
      const reason: SceneDisconnectReason =
        error instanceof SceneCompatibilityError
          ? "unsupported_protocol"
          : error instanceof ContractDecodeError
            ? "malformed_control"
            : "internal_error";
      this.sceneDelivery.disconnect(socket, reason);
      if (reason === "internal_error") throw error;
      return;
    }
    try {
      if (control.type === "resume") await this.sceneDelivery.resume(socket, control);
      else if (control.type === "ack") await this.sceneDelivery.acknowledge(socket, control);
      else if (control.type === "perception_ack")
        await this.sceneDelivery.acknowledgePerception(socket, control.cursor);
      else if (control.type === "who_is_here")
        await this.sceneDelivery.whoIsHere(socket, this.state.getWebSockets?.() ?? [socket]);
      else if (control.type === "describe_space") await this.sceneDelivery.describeSpace(socket);
      else this.sceneDelivery.disconnect(socket, "malformed_control");
    } catch (error) {
      this.logger.log(
        runtimeLogRecord(
          "error",
          "world_owner_failed",
          { failureClass: runtimeFailureClass(error) ?? "internal" },
          error,
        ),
      );
      throw error;
    }
  }
  webSocketClose(socket: WebSocket, code: number, reason: string): void {
    this.sceneDelivery.forget(socket);
    // RFC 6455 §7.4.1: 1005 reports omitted status and must not be echoed on the wire.
    if (code === 1005) socket.close();
    else socket.close(code, reason);
  }
  webSocketError(socket: WebSocket): void {
    this.sceneDelivery.disconnect(socket, "internal_error");
  }

  protected now(): bigint {
    return BigInt(clockNow());
  }
  /** Named configuration with documented defaults (`OWNER_ACTIVATION_BUDGET`). */
  protected activationBudget(): OwnerActivationBudget {
    return OWNER_ACTIVATION_BUDGET;
  }
  protected catchUpEnabled(): boolean {
    return this.environment.WORLD_CATCH_UP_WORKFLOW !== undefined;
  }

  /**
   * One physical owner activation, shared by alarms and durable catch-up. It answers why it stopped:
   * no admitted due work left (`drained`), a kernel refusal, or its `activationBudget()` with work
   * possibly remaining (`continued`). Its first attempt always starts, however long the database
   * took to answer before it, so every activation moves the place on (issue 1968).
   */
  private async activateClock(
    owner: PostgreSqlCommandOwner,
    scope: RuntimeScope,
    activation: AlarmActivation,
    wallTime: bigint,
    started: number,
    onStep?: (results: readonly WorldCommandResult[]) => void,
    /** The place's memory, which the due work steps on and whose batches it goes into. */
    place?: OwnedPlace,
  ): Promise<"drained" | "refused" | "continued"> {
    const { maxCommands, startWithinMs } = this.activationBudget();
    for (let attempt = 0; attempt < maxCommands; attempt += 1) {
      if (attempt > 0 && performance.now() - started >= startWithinMs) break;
      let result: Awaited<ReturnType<typeof owner.advanceClock>>;
      try {
        result = await owner.advanceClock(
          scope,
          wallTime,
          {
            activationId: activation.id,
            policyVersion: activation.policyVersion,
            admit: attempt === 0,
            ownerGeneration: activation.ownerGeneration,
          },
          place,
        );
      } catch (error) {
        // A client act that stepped while the activation waited for the database changed the clock
        // policy: the activation ends there, and what follows it is decided under the policy the
        // place then has.
        if (
          place !== undefined &&
          error instanceof JournalRevisionConflictError &&
          error.kind === "clock-policy"
        )
          break;
        throw error;
      }
      if (onStep) onStep(result.commands);
      else this.hydrated(result.commands);
      if (result.status === "idle") return "drained";
      if (result.status === "refused") return "refused";
    }
    return "continued";
  }
  private assertAlarmRoute(scope: RuntimeScope): Promise<void> {
    return this.assertOwner("space", scope);
  }
  private ownerClaim: Promise<bigint> | undefined;
  private claimMayHaveLanded = false;
  private claimedAuthority: RuntimeAuthorizationContext | undefined;
  private mayHaveCatchUp = true;
  /**
   * The claim observes and takes the generation together. After a lost reply only recovery of
   * this incarnation's own claim is permitted. A fenced owner never claims again.
   *
   * The local generation tells how the incarnation found its local storage: none or one from a
   * recreated database (`rehydrated`, a new owner or lost storage), an older generation
   * (`reconciled`) or its own (`unchanged`).
   *
   * An object that was replaced is refused by its seat, and then passes on what it still holds.
   */
  private async claimAlarmGeneration(
    scope: RuntimeScope,
    read?: (state: ClockOwnerState) => void,
    first = false,
  ): Promise<bigint> {
    if (this.ownerClaim === undefined) {
      const retry = this.claimMayHaveLanded;
      this.ownerClaim = this.withOwner(async (owner) => {
        const { route, seat } = this.seat;
        this.claimMayHaveLanded = true;
        if (first && !retry) {
          const journal = this.placeJournal(scope, 1n);
          const loaded = await journal.loadFirstPlace(scope, this.instanceId, route, seat);
          if (loaded.observed === undefined) {
            this.looks.delivered(scope, loaded.cut);
            placeRead("claim", true);
            this.playedKnown = true;
            this.movesWithPlay = journal.clockFacts(scope)?.policy.time === "play";
            if (!loaded.waiting) this.waiting.emptyAtClaim();
            return 1n;
          }
          // Keep the generation observed by the first load as the fence for this claim.
          return owner.claimClockOwner(
            scope,
            this.instanceId,
            loaded.observed,
            route === undefined ? undefined : { route, seat },
          );
        }
        return owner.claimClockOwner(
          scope,
          this.instanceId,
          {
            retry,
            load: read !== undefined,
            acquired: (generation, state, town, empty, snapshot) => {
              this.claimedAuthority = state.authorization;
              this.mayHaveCatchUp = state.catchUp === true;
              if (town) this.restCheckAt = Number.POSITIVE_INFINITY;
              if (empty) this.waiting.emptyAtClaim();
              this.placeJournal(scope, generation).remember(
                "clock-authorization",
                async () => state.authorization,
              );
              if (snapshot) {
                const journal = this.placeJournal(scope, generation);
                journal.loadAlarm(
                  { ...scope, partitionId: state.partitionId, streamId: state.streamId },
                  snapshot,
                  state.policy,
                );
                if (snapshot.packContentHash)
                  journal.remember("act-content:" + scope.tenantId + ":" + scope.worldId, () =>
                    owner.reader.actContent(state.authorization, scope, {
                      tenantId: scope.tenantId,
                      worldId: scope.worldId,
                      principalId: state.authorization.principalId,
                      contentHash: String(snapshot.packContentHash),
                      packId: String(snapshot.pack_id),
                      packVersion: String(snapshot.pack_version),
                      ...(typeof snapshot.shop_quote_salt === "string" && {
                        shopQuoteSalt: snapshot.shop_quote_salt,
                      }),
                    }),
                  );
              }
              read?.(state);
            },
          },
          route === undefined ? undefined : { route, seat },
        );
      }).catch((error: unknown) => {
        // A refused retry tells us nothing about the earlier ambiguous attempt.
        if (statementRefused(error) || error instanceof AuthorizationRefusedError)
          this.claimMayHaveLanded = retry;
        this.ownerClaim = undefined;
        throw error;
      });
    }
    const generation = await this.ownerClaim.catch(async (error: unknown) => {
      if (error instanceof OwnerSeatTakenError) await this.seat.lost(scope, error);
      throw error;
    });
    this.seat.watch(scope, scope.spaceId, this.joining.getStore());
    // A local generation above this claim was written by a newer incarnation, which fences this
    // one, unless PostgreSQL still holds this claim: then the local one belongs to a database since
    // recreated (a generation only grows within one), and the canonical claim replaces it.
    const local =
      (await this.state.storage.get<bigint | null>("clock-alarm-generation")) ?? undefined;
    // Every act claims: one that finds its own generation writes nothing.
    if (local === generation) {
      this.initialized(scope, "unchanged");
      return generation;
    }
    const recreated =
      local !== undefined &&
      local > generation &&
      (await this.withOwner((owner) => owner.clockOwnerGeneration(scope))) === generation;
    const disposition = await this.state.storage.transaction(async (transaction) => {
      const current = (await transaction.get<bigint | null>("clock-alarm-generation")) ?? undefined;
      const lost = current === undefined || (recreated && current === local);
      if (!lost && current > generation)
        throw new JournalRevisionConflictError("owner-generation", generation, current);
      if (current !== generation) await transaction.put("clock-alarm-generation", generation);
      return lost ? "rehydrated" : current === generation ? "unchanged" : "reconciled";
    });
    this.initialized(scope, disposition);
    return generation;
  }
  /**
   * When this incarnation's alarm goes off, if it has set one. An owner holds one clock, so an alarm
   * set for one act is every act's.
   */
  private alarmAt: number | undefined;
  /**
   * Whether an alarm already set can stand as a recovery alarm: it goes off no later than a new one
   * would, and not within a quarter of that time, when it would soon have to be set again. Without
   * this each act on a busy place waits for two storage writes before the next can step.
   */
  private recoveryArmed(): boolean {
    const left = (this.alarmAt ?? 0) - clockNow();
    return left > RECOVERY_ALARM_MS / 4 && left <= RECOVERY_ALARM_MS;
  }
  /** Writes the alarm and its marks together; `alarmAt` follows only what was written. */
  private async writeAlarm(
    write: (transaction: ObjectStorageTransaction) => Promise<number | undefined>,
  ): Promise<void> {
    this.alarmAt = undefined;
    const at = await this.state.storage.transaction(write);
    this.alarmAt = at;
  }
  /** Installs the recovery alarm and its mark. */
  private async retainAlarm(scope: RuntimeScope, generation: bigint): Promise<void> {
    if (this.recoveryArmed()) return;
    await this.writeAlarm(async (transaction) => {
      const current = await transaction.get<bigint>("clock-alarm-generation");
      if (current !== generation)
        throw new JournalRevisionConflictError("owner-generation", generation, current ?? 0n);
      await transaction.put("clock-alarm-scope", scope);
      // Install recovery before journal work; a committed response can be lost before reconciliation.
      // Decision (no external source): 1 s outlasts the 250 ms alarm work budget
      // (`OWNER_ACTIVATION_BUDGET.startWithinMs`), so a healthy
      // call reconciles over it first, and bounds a lost reconciliation to about 1 s of stalled
      // clock. Firing early is harmless: alarm() queues behind the call and replans from PostgreSQL.
      const at = clockNow() + RECOVERY_ALARM_MS;
      await transaction.setAlarm(toPlatform(at));
      await transaction.put("clock-alarm-at", { at, label: "recovery" } satisfies AlarmMark);
      return at;
    });
  }
  /** Maps the durable plan to the native alarm; a plan read on the caller's connection is reused. */
  protected async reconcile(
    scope: RuntimeScope,
    capturedGeneration?: bigint,
    planned?: AlarmPlan,
    catchUpActive = false,
    /** Whether another act's recovery alarm may still be needed: the alarm then goes no later than it. */
    othersInFlight: () => boolean = () => false,
  ): Promise<void> {
    const generation = capturedGeneration ?? (await this.claimAlarmGeneration(scope));
    const own =
      planned ??
      (await this.withOwner((owner) => owner.clockAlarmPlan(scope, this.now(), generation)));
    // A visitor's act that waits for its turn needs the alarm even where nothing else is due.
    const turn = catchUpActive ? undefined : await this.waiting.nextAt(scope);
    const plan =
      turn === undefined || (own.nextAlarmAt !== null && own.nextAlarmAt <= turn)
        ? own
        : { ...own, nextAlarmAt: turn };
    // Another act's recovery alarm may still be needed, and the plan's own is no sooner.
    const recovers = (recovery: number) =>
      !catchUpActive &&
      othersInFlight() &&
      (plan.nextAlarmAt === null || plan.nextAlarmAt > recovery);
    // It runs any due work before itself, too, so an alarm already set within that second stands.
    if (!catchUpActive && othersInFlight() && this.recoveryArmed()) return;
    await this.writeAlarm(async (transaction) => {
      const current = await transaction.get<bigint>("clock-alarm-generation");
      if (current !== generation)
        throw new JournalRevisionConflictError("owner-generation", generation, current ?? 0n);
      const recovery = clockNow() + RECOVERY_ALARM_MS;
      if (recovers(recovery)) {
        // As `retainAlarm` sets it: the act still in flight reconciles over it once it has settled.
        await transaction.setAlarm(toPlatform(recovery));
        await transaction.put("clock-alarm-at", {
          at: recovery,
          label: "recovery",
        } satisfies AlarmMark);
        return recovery;
      }
      if (catchUpActive || plan.nextAlarmAt === null) {
        await transaction.deleteAlarm();
        return undefined;
      }
      await transaction.setAlarm(toPlatform(plan.nextAlarmAt));
      const mark = { at: plan.nextAlarmAt, label: "planned" } satisfies AlarmMark;
      await transaction.put("clock-alarm-at", mark);
      return plan.nextAlarmAt;
    });
  }
  async reconcileAlarm(scope: RuntimeScope): Promise<void> {
    const entry = { kind: "reconcile-alarm", clockKey: clockKey(scope) } as const;
    return this.admit(entry, scope, async () => {
      // Explicit reconciliation starts the next activation from the durable clock and admission.
      this.place?.journal.forget();
      await this.assertAlarmRoute(scope);
      const generation = await this.claimAlarmGeneration(scope);
      await this.retainAlarm(scope, generation);
      await this.reconcile(scope, generation);
    });
  }
  /** This place's own speed (issue 1971): each place's owner has its own, and none reads another's. */
  private readonly pacer = new PlacePacer();
  /** The change under way: one at a time, since what settles meanwhile was timed by the old speed. */
  private pacing: Promise<boolean> | undefined;
  /**
   * Slows the place's time, or speeds it up, when how far behind it is calls for that, and tells
   * whether it changed. With `must`, an act met more overdue work than it may run. A place not held
   * in memory is judged on `read`, the clock its caller has from PostgreSQL, or else reads it.
   */
  private async keepPace(
    owner: PostgreSqlCommandOwner,
    scope: RuntimeScope,
    generation: bigint,
    place?: OwnedPlace,
    why: { readonly must?: true; readonly read?: ClockOwnerState | undefined } = {},
  ): Promise<boolean> {
    if (this.pacing !== undefined) return why.must === true && this.pacing;
    this.pacing = this.changePace(owner, scope, generation, place, why).finally(() => {
      this.pacing = undefined;
    });
    return this.pacing;
  }
  private async changePace(
    owner: PostgreSqlCommandOwner,
    scope: RuntimeScope,
    generation: bigint,
    place: OwnedPlace | undefined,
    { must, read }: { readonly must?: true; readonly read?: ClockOwnerState | undefined },
  ): Promise<boolean> {
    try {
      const facts =
        place?.journal.clockFacts(scope) ??
        read ??
        (await owner.reader.clockOwner(scope, generation));
      if (facts === undefined || ("previewStopped" in facts && facts.previewStopped)) return false;
      const change = this.pacer.look(facts, this.mailbox.waitingMs, this.now(), must);
      if (change === undefined) return false;
      this.hydrated([await owner.setPlaceSpeed(scope, facts, change, generation, place)]);
      recordMetric(this.metrics, {
        name: "place_speed",
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        label: change.speedPercent < placeSpeedPercent(facts.policy) ? "slowed" : "raised",
        value: change.speedPercent,
        count: change.behindMs,
      });
      return true;
    } catch (error) {
      // The clock changed since it was read: the next look decides under the policy it has now.
      if (
        error instanceof JournalRevisionConflictError &&
        (error.kind === "clock-policy" || error.kind === "partition")
      )
        return false;
      throw error;
    }
  }
  /**
   * The alarm plan after an act, once the place's pace is looked at. An act that ran alone left no
   * memory of the place, so the pace is then judged on the clock the plan read.
   */
  private async pacedPlan(
    owner: PostgreSqlCommandOwner,
    scope: RuntimeScope,
    generation: bigint,
    place?: OwnedPlace,
  ): Promise<AlarmPlan> {
    let read: ClockOwnerState | undefined;
    const planned = () =>
      owner.clockAlarmPlan(scope, this.now(), generation, place?.journal, (clock) => {
        read = clock;
      });
    const plan = await planned();
    return (await this.keepPace(owner, scope, generation, place, { read })) ? planned() : plan;
  }
  /**
   * Refuses a new act while the place is too far behind at the slowest speed its owner allows. Only a
   * place last seen so, and not held in memory, has its clock read for this.
   */
  private async assertTakesActs(
    { scope, command }: WorldCommandInput,
    owner?: PostgreSqlCommandOwner,
  ): Promise<void> {
    if (!this.pacer.full || isClockCommand(command.type) || isRuleControlCommand(command.type))
      return;
    const read = (from: PostgreSqlCommandOwner) => from.reader.clockOwner(scope);
    const facts =
      this.place?.journal.clockFacts(scope) ?? (await (owner ? read(owner) : this.withOwner(read)));
    const seconds =
      facts && this.pacer.retryAfterSeconds(facts, this.mailbox.waitingMs, this.now());
    if (seconds !== undefined) throw new OwnerMailboxError("place_overloaded", seconds);
  }
  /** Submits an act, slowing the place's time when more is overdue than the act may run. */
  private async submitPaced(
    owner: PostgreSqlCommandOwner,
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    generation: bigint,
    place?: OwnedPlace,
    inLine?: InLine,
  ): Promise<WorldCommandResult> {
    const { scope } = input;
    for (;;)
      try {
        // The space owner runs outside the HTTP request's citation context.
        return await runWithGuestCitations(this.environment, () =>
          owner.submit(input, context, () => this.now(), generation, place, inLine),
        );
      } catch (error) {
        // This attempt will return at its turn. It has no refusal to settle.
        if (error instanceof VisitorBusyError) throw error;
        if (!(error instanceof WorldCatchingUpError)) {
          // Refused acts, too, go before the clock's work, so each of them looks at the pace.
          await this.keepPace(owner, scope, generation, place).catch(() => false);
          throw error;
        }
        // More was overdue than an act may run. The place's time slows to where its
        // work has reached, and the act is done there; only at the slowest speed, or
        // after a gap, is it refused.
        if (await this.keepPace(owner, scope, generation, place, { must: true })) continue;
        await this.assertTakesActs(input, owner);
        throw error;
      }
  }
  private restCheckAt = 0;
  // A returning read can beat the alarm that notices a rest. Only living through the gap
  // renews this deadline. Merely attending can defer the alarm's rest check without catching up.
  private readWithoutCatchUpUntil = 0;

  private get mayHaveRested(): boolean {
    return clockNow() >= this.readWithoutCatchUpUntil;
  }

  /**
   * Whether this alarm may be the last until someone comes: nobody is in this private world. Its
   * time still runs, so whoever comes finds it as if every alarm had fired. A town never rests.
   */
  private async rests(owner: PostgreSqlCommandOwner, scope: RuntimeScope): Promise<boolean> {
    if (clockNow() < this.restCheckAt) return false;
    const unattended = await owner.unattended(scope, this.claimedAuthority);
    if (unattended === true) {
      this.readWithoutCatchUpUntil = 0;
      return true;
    }
    this.restCheckAt = unattended === null ? Number.POSITIVE_INFINITY : clockNow() + REST_CHECK_MS;
    return false;
  }

  /** Someone came to a private world: an alarm in a second starts its clock's work again. */
  async attend(scope: RuntimeScope, recovered = false): Promise<void> {
    // A refused join may have loaded paused genesis before the door started the clock
    // directly in PostgreSQL. Drain that place and plan from the committed policy.
    if (recovered) return this.reconcileAlarm(scope);
    await this.assertAlarmRoute(scope);
    this.restCheckAt = clockNow() + REST_CHECK_MS;
    await this.retainAlarm(scope, await this.claimAlarmGeneration(scope));
  }

  /** One due wake, with the mailbox lane held and earlier place writes drained. */
  private async sealedStep(
    scope: RuntimeScope,
    generation: bigint,
    through: bigint,
    steps: number,
    previous?: bigint,
  ) {
    let settledAt: bigint | undefined;
    const plan = await this.withOwner(async (owner) => {
      let read: ClockOwnerState | undefined;
      const next = await owner.clockAlarmPlan(scope, through, generation, undefined, (clock) => {
        read = clock;
      });
      if (!read || !sealedDue(read, through)) return;
      await this.retainAlarm(scope, generation);
      // As on command catch-up, leave excess work to recovery or the next read.
      if (steps >= OVERDUE_DEADLINE_LIMIT) throw new WorldCatchingUpError();
      const at = next.gameDeadline;
      if (at === undefined || (previous !== undefined && at <= previous))
        throw new WorldCatchingUpError();
      settledAt = at;
      this.hydrated([await owner.expireGames(scope, read, generation)]);
      return owner.clockAlarmPlan(scope, through, generation);
    }, true);
    if (plan?.played) this.livePlayed(scope);
    else if (plan) await this.reconcile(scope, generation, plan);
    return plan && { ...plan, at: settledAt };
  }

  private mayHaveDueGame(scope: RuntimeScope, through: bigint) {
    const facts = this.place?.journal.alarmFacts(scope);
    return facts?.some(
      (f) => f.policy.running && f.gameDeadline != null && f.gameDeadline <= through,
    );
  }

  /** Reads may beat the native alarm, even in a town that never rests. */
  private async settleBeforeRead(scope: RuntimeScope, dueThrough?: bigint): Promise<void> {
    const through = dueThrough ?? this.now();
    const possible = dueThrough !== undefined || this.mayHaveDueGame(scope, through);
    if (possible === false) return;
    if (
      possible === undefined &&
      !sealedDue(
        await this.withOwner((owner) =>
          owner.reader.clockOwner(scope, undefined, undefined, undefined, true),
        ),
        through,
      )
    )
      return;

    // Each wake gets its own turn. A native alarm can arrive between two, so
    // re-read after admission. Never join the alarm's mailbox slot: one alarm
    // might only send a reminder, or might be waiting for played time.
    let previous: bigint | undefined;
    for (let steps = 0; ; steps++) {
      await this.lived();
      const more = await this.admit({ kind: "resume", scope }, scope, async () => {
        const generation = await this.claimAlarmGeneration(scope);
        const plan = await this.sealedStep(scope, generation, through, steps, previous);
        if (!plan) return false;
        previous = plan.at;
        return plan.gameDeadline !== undefined && plan.gameDeadline <= through;
      });
      if (!more) break;
    }
    await this.lived();
    this.waiting.wake(scope);
  }

  /** Whether a visitor's read must first live through the time this world rested (`liveThrough`). */
  private async rested(owner: PostgreSqlCommandOwner, scope: RuntimeScope): Promise<boolean> {
    // A world still living through the time a player's act took is read once it has.
    if (this.played !== undefined) return true;
    if (!this.mayHaveRested) return false;
    if ((await owner.unattended(scope)) === null)
      this.readWithoutCatchUpUntil = Number.POSITIVE_INFINITY;
    return this.mayHaveRested;
  }

  /**
   * Someone came to a private world that may have rested: its due work runs now, as before a client's
   * act, so what they read next is what its time has made of it. With too much due for one call it
   * answers `world_catching_up`, and the alarm and the caller's next try go on from there.
   */
  async liveThrough(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
    measure = false,
  ): Promise<WorldCommandRpcReply<null>> {
    return measuredOwner(measure, () =>
      withTrace({ traceId, spanId }, () =>
        worldCommandRpc(this.logger, ownerLogIds(scope, context), async () => {
          await this.assertAlarmRoute(scope);
          await this.settleBeforeRead(scope);
          if (this.played !== undefined) {
            await this.lived();
            return null;
          }
          await this.admit(requestEntry("resume", scope, context), scope, async () => {
            const generation = await this.claimAlarmGeneration(scope);
            const checkAt = clockNow() + REST_CHECK_MS;
            this.restCheckAt = checkAt;
            await this.retainAlarm(scope, generation);
            const plan = await this.withOwner(async (owner) => {
              const found = await owner.clockAlarmPlan(scope, this.now(), generation);
              if (found.played) return found;
              await owner.catchUpToEarned(scope, this.now(), generation);
              return owner.clockAlarmPlan(scope, this.now(), generation);
            }, true);
            this.readWithoutCatchUpUntil = checkAt;
            // A restart lost what an act left to live through, or only the rules of its last deadline,
            // which no plan shows; the record still says how far both go.
            if (plan.played) return this.livePlayed(scope);
            this.notifyScene();
            await this.reconcile(scope, generation, plan);
          });
          await this.lived();
          return null;
        }),
      ),
    );
  }

  // The list already checked membership and read sealed deadlines in one snapshot.
  // Never enter the command lane while it holds those membership locks.
  async listedReady(scope: RuntimeScope, town: boolean, deadline?: bigint) {
    await this.assertAlarmRoute(scope);
    return (
      !this.played &&
      (town || !this.mayHaveRested) &&
      (deadline === undefined || deadline > this.now())
    );
  }

  /** Whether a visitor's read that PostgreSQL answers waits for `liveThrough` first. */
  async mayRest(scope: RuntimeScope, measure = false) {
    return measuredOwner(measure, async () => {
      const rested = await this.checkRest(scope);
      // Without the place in memory, a caller that read beside this check must read again.
      const revision = this.place?.journal.clockFacts(scope)?.revision;
      return { rested, ...(revision !== undefined && { revision: revision.toString() }) };
    });
  }

  private async checkRest(scope: RuntimeScope): Promise<boolean> {
    await this.assertAlarmRoute(scope);
    await this.settleBeforeRead(scope);
    // An act answers before the rules it set off. Where time moves with play they can move it on again.
    if (this.movesWithPlay) await this.settledRules();
    return (
      this.played !== undefined ||
      (this.mayHaveRested && this.withOwner((owner) => this.rested(owner, scope)))
    );
  }

  async alarm(): Promise<void> {
    if (this.state.id.name === LOAD_PROBE) {
      const wake = this.loadWake;
      if (wake && wake.commands === undefined && clockNow() >= wake.due) {
        // A failed bounded probe must fail its dispatch, never reschedule itself. The waiting RPC
        // can only say the alarm failed, so the alarm logs its own cause.
        wake.commands = await this.runLoad(wake.owner, "catchUpStorm").catch((error) => {
          console.error(qualificationFailure("wave3/load/catchUpStorm/alarm", error));
          return 0;
        });
      }
      return;
    }
    if (this.state.id.name === SERVICE_PROBE) {
      await this.state.storage.transaction(async (transaction) => {
        const record = await transaction.get<ProbeRecord>(SERVICE_PROBE);
        if (
          record &&
          record.message.version === serviceVersion(this.environment) &&
          clockNow() >= record.due
        )
          await transaction.put(SERVICE_PROBE, { ...record, alarm: true });
      });
      return;
    }
    const started = performance.now();
    const delivered = clockNow();
    // The delivered alarm's mark, read now: an entry this delivery queues behind may set the next
    // alarm and its mark first. Local storage operations run in order. A failed read loses only it.
    // A delivery that joins a waiting alarm entry inherits that entry's `started`, `delivered` and
    // mark, so it records no lateness of its own; safe, since the next delivery runs fresh.
    const due = this.state.storage.get<AlarmMark>("clock-alarm-at").catch(() => undefined);
    const lateness = async ({ tenantId, worldId }: RuntimeScope) => {
      const mark = await due;
      if (mark !== undefined)
        recordMetric(this.metrics, {
          tenantId,
          worldId,
          name: "alarm_lateness_ms",
          label: mark.label,
          value: delivered - mark.at,
        });
    };
    // Where time moves with play, the time a player's act takes is lived through right after it, each
    // step's rules settled before the next (`livePlayed`). An alarm that steps meanwhile would not
    // wait for them, so it comes back in a second, and does the rest only if that work was lost.
    const waits = async (journal?: PostgreSqlPlaceJournal) => {
      const scope = await this.state.storage.get<RuntimeScope>("clock-alarm-scope");
      const acting =
        this.placeActsInFlight > 0 &&
        scope !== undefined &&
        journal?.clockFacts(scope)?.policy.time === "play";
      if (this.played === undefined && !acting) return false;
      await this.writeAlarm(async (transaction) => {
        const at = clockNow() + RECOVERY_ALARM_MS;
        await transaction.setAlarm(toPlatform(at));
        await transaction.put("clock-alarm-at", { at, label: "recovery" } satisfies AlarmMark);
        return at;
      });
      return true;
    };
    // An act that outlasts the recovery alarm's second meets that alarm every time. With nothing due
    // by the place's memory, the alarm only plans the next one, and the next act needs no reload.
    // With work due, the alarm steps it on the memory and it goes into the place's batches: the
    // memory stays (issue 1968, decision of 2026-12-23).
    const quiet = async (
      measured: OwnerActivation,
      journal: PostgreSqlPlaceJournal,
      _entry: OwnerMailboxEntry,
      beside: OwnerMailboxLane["beside"],
    ) => {
      const scope = await this.state.storage.get<RuntimeScope>("clock-alarm-scope");
      if (await waits(journal)) return { value: undefined };
      if (scope === undefined) return undefined;
      if (journal.alarmFacts(scope) === undefined) {
        if (!journal.idle || (await journal.ready(scope)) || !this.ownerClaim) return undefined;
        // A lone command or a failed batch discarded the place after this incarnation
        // claimed it. Reload only under that same claim, never superseding a newer one.
        this.ownerClaim = undefined;
        await work(measured);
        return { value: undefined };
      }
      // An alarm that failed part-way left its activation, which only a full one settles.
      if (await this.state.storage.get("clock-alarm-activation")) return undefined;
      measured.scope = scope;
      await this.assertAlarmRoute(scope);
      const generation = await this.claimAlarmGeneration(scope);
      const plan = await this.withOwner(
        async (owner) => {
          await this.keepPace(owner, scope, generation, {
            journal,
            meter: (client) => measured.counted(client),
          });
          const next = await owner.clockAlarmPlan(scope, this.now(), generation, journal);
          const due = next.nextAlarmAt === null || next.nextAlarmAt <= clockNow();
          return due ||
            next.paced ||
            next.gameDeadline !== undefined ||
            !(await this.rests(owner, scope))
            ? next
            : { ...next, nextAlarmAt: null };
        },
        false,
        measured,
      );
      // A deadline runs on the exclusive lane, after pending writes have drained.
      if (plan.gameDeadline !== undefined && plan.gameDeadline <= this.now()) return undefined;
      if (plan.nextAlarmAt !== null && plan.nextAlarmAt <= clockNow())
        await this.inFlight(() =>
          work(measured, { journal, meter: (client) => measured.counted(client), beside }),
        );
      else {
        // An act in flight counts on whatever alarm is set, so this one leaves it a recovery wake.
        await this.reconcile(scope, generation, plan, false, () => this.placeActsInFlight > 0);
        await lateness(scope);
      }
      return { value: undefined };
    };
    const work = async (measured: OwnerActivation, place?: OwnedPlace) => {
      // Client acts step on the memory while this waits for the database.
      const beside = place?.beside ?? (<T>(wait: Promise<T>) => wait);
      const scope = await this.state.storage.get<RuntimeScope>("clock-alarm-scope");
      if (scope === undefined || (await waits())) return;
      measured.scope = scope;
      const point = { tenantId: scope.tenantId, worldId: scope.worldId };
      await this.assertAlarmRoute(scope);
      let claimed: ClockOwnerState | undefined;
      let idle: AlarmPlan | undefined;
      const generation = await this.claimAlarmGeneration(scope, (state) => {
        claimed = state;
      });
      const cold = claimed && this.place?.journal;
      if (cold?.alarmFacts(scope))
        place = { journal: cold, meter: (client) => measured.counted(client) };
      await this.retainAlarm(scope, generation);
      await lateness(scope);
      let resting: AlarmPlan | undefined;
      let lives = false;
      const [catchUp, batch] = await this.withOwner(async (owner): Promise<AlarmOutcome> => {
        const wallTime = this.now();
        let read: ClockOwnerState | undefined = claimed;
        let plan = await owner.clockAlarmPlan(
          scope,
          wallTime,
          generation,
          place?.journal,
          (clock) => {
            read = clock;
          },
          claimed,
        );
        // With the place in memory, the quiet part above has looked at its pace already.
        if (
          (place === undefined || cold) &&
          (await this.keepPace(owner, scope, generation, place, { read: read ?? claimed }))
        )
          plan = await owner.clockAlarmPlan(scope, wallTime, generation, undefined, (clock) => {
            read = clock;
          });
        if (read && plan.gameDeadline !== undefined && plan.gameDeadline <= wallTime) {
          this.hydrated([await owner.expireGames(scope, read, generation)]);
          if (cold) cold.forget();
          lives = plan.played === true;
          return [undefined, undefined];
        }
        if (
          plan.nextAlarmAt === null ||
          plan.previewStopped ||
          (plan.nextAlarmAt > clockNow() && !plan.played)
        ) {
          idle = plan;
          if (
            plan.nextAlarmAt !== null &&
            !plan.previewStopped &&
            !plan.paced &&
            plan.gameDeadline === undefined &&
            (await this.rests(owner, scope))
          )
            idle = { ...plan, nextAlarmAt: null };
          return [undefined, undefined];
        }
        if (plan.played) {
          lives = true;
          return [undefined, undefined];
        }
        if (!plan.paced && (await this.rests(owner, scope))) {
          resting = {
            ...plan,
            nextAlarmAt: plan.gameDeadline === undefined ? null : Number(plan.gameDeadline),
          };
          return [undefined, undefined];
        }
        if (this.catchUpEnabled() && this.mayHaveCatchUp) {
          const current = await beside(owner.currentCatchUp(scope, generation));
          if (current !== undefined) return [current, undefined];
          // Client acts may have stepped meanwhile, a pause among them.
          if (place !== undefined)
            plan = await owner.clockAlarmPlan(scope, wallTime, generation, place.journal);
          if (plan.nextAlarmAt === null || plan.previewStopped) return [undefined, undefined];
        }
        const previous = await this.state.storage.get<AlarmActivation | null>(
          "clock-alarm-activation",
        );
        const activation =
          previous?.policyVersion === plan.policyVersion && previous.ownerGeneration === generation
            ? previous
            : {
                id: crypto.randomUUID(),
                policyVersion: plan.policyVersion,
                ownerGeneration: generation,
              };
        await this.state.storage.transaction(async (transaction) => {
          const current = await transaction.get<bigint>("clock-alarm-generation");
          if (current !== generation)
            throw new JournalRevisionConflictError("owner-generation", generation, current ?? 0n);
          await transaction.put("clock-alarm-activation", activation);
        });
        const batchStarted = clockNow();
        const stopped = await this.activateClock(
          owner,
          scope,
          activation,
          wallTime,
          started,
          undefined,
          place && { ...place, freshAlarm: activation !== previous },
        );
        const ms = clockNow() - batchStarted;
        // Only a place really behind starts a catch-up Workflow; one that has only just fallen due
        // is carried on by the next alarm, planned below, or act, on its memory where it has one
        // (issue 1968, decision of 2026-12-23 21:00).
        if (
          this.catchUpEnabled() &&
          (await owner.catchUpBehind(scope, wallTime, generation, place?.journal))
        ) {
          this.mayHaveCatchUp = true;
          const registered = await beside(
            owner.registerCatchUp(scope, generation, wallTime, plan.policyVersion),
          );
          return [registered, { label: registered === undefined ? stopped : "catch-up", ms }];
        }
        return [undefined, { label: stopped, ms }];
      }, true);
      // A restart lost what an act left to live through. It goes on by itself; this alarm comes back.
      if (lives) return this.livePlayed(scope);
      if (batch !== undefined)
        recordMetric(this.metrics, {
          ...point,
          name: "alarm_batch_ms",
          label: batch.label,
          value: batch.ms,
          count: measured.advances,
        });
      await this.state.storage.transaction(async (transaction) => {
        const current = await transaction.get<bigint>("clock-alarm-generation");
        if (current !== generation)
          throw new JournalRevisionConflictError("owner-generation", generation, current ?? 0n);
        await transaction.put("clock-alarm-activation", null);
      });
      // Launch before deleting the fallback alarm. A failed launch leaves a retriable alarm.
      if (catchUp !== undefined)
        await beside(
          reconcileWorldCatchUp(this.environment, catchUpWorkflowReference(catchUp), generation),
        );
      await this.reconcile(
        scope,
        generation,
        resting ??
          idle ??
          (place &&
            (await this.withOwner((owner) =>
              owner.clockAlarmPlan(scope, this.now(), generation, place.journal),
            ))),
        catchUp !== undefined,
        () => this.placeActsInFlight > 1,
      );
    };
    try {
      await this.admit({ kind: "alarm" }, undefined, (measured) => work(measured), false, quiet);
      const scope = await this.state.storage.get<RuntimeScope>("clock-alarm-scope");
      if (scope !== undefined) this.waiting.wake(scope);
    } catch (error) {
      // The place has a new owner, which has the clock too. Until it has, this alarm is tried again.
      if (!(error instanceof OwnerMovedError) || !this.seat.retired) throw error;
    }
  }
  private async catchUpOwner(envelope: CatchUpWorkflowEnvelope) {
    await this.assertAlarmRoute(envelope);
    const accepted = await this.withOwner((owner) => owner.readCatchUp(envelope));
    if (accepted === undefined) return undefined;
    const generation = await this.claimAlarmGeneration(envelope);
    return { accepted, generation };
  }

  /** Detect interrupted execution after replacement without acknowledging a new native step. */
  async prepareCatchUp(input: CatchUpWorkflowEnvelope) {
    const envelope = decodeCatchUpWorkflowEnvelope(input);
    const prepare = async () => {
      const owner = await this.catchUpOwner(envelope);
      if (owner === undefined) return { disposition: "superseded", replacement: false } as const;
      // Only catchUp() rebinds the operation. A lost restart response therefore remains detectable.
      return {
        disposition: "ready",
        replacement: owner.accepted.ownerGeneration !== owner.generation,
      } as const;
    };
    // It reads only the catch-up's link, which no batch fences, so the place's memory stays.
    return this.admit(
      catchUpEntry(envelope, "prepare"),
      envelope,
      prepare,
      false,
      async (_, journal) =>
        journal.alarmFacts(envelope) === undefined ? undefined : { value: await prepare() },
    );
  }

  /** The envelope selects accepted PostgreSQL work; it carries no authority or continuation. */
  async catchUp(
    input: CatchUpWorkflowEnvelope,
  ): Promise<{ disposition: "continue" | "complete" | "superseded" }> {
    const envelope = decodeCatchUpWorkflowEnvelope(input);
    // A retry that joins a waiting step inherits its older `started`, so the shared run may stop at
    // its start budget and answer `continue`; safe, since the next step runs with a fresh budget.
    const started = performance.now();
    const step = async (
      measured: OwnerActivation,
      entry: OwnerMailboxEntry,
      place?: OwnedPlace,
    ) => {
      // One point per step: its disposition, or `failed` for a step its Workflow retries.
      let label: "continue" | "complete" | "superseded" | "failed" = "failed";
      try {
        label = await this.catchUpStep(envelope, started, place);
        return { disposition: label };
      } finally {
        recordMetric(this.metrics, {
          name: "catch_up_step_ms",
          tenantId: envelope.tenantId,
          worldId: envelope.worldId,
          label,
          value: clockNow() - entry.enqueuedAt,
          count: measured.advances,
        });
      }
    };
    // On a place whose memory is loaded the step's due work steps on that memory and goes into its
    // batches, and the memory stays (issue 1968, decision of 2026-12-23 21:00).
    return this.admit(
      catchUpEntry(envelope, "step"),
      envelope,
      (measured, entry) => step(measured, entry),
      false,
      async (measured, journal, entry, beside) =>
        journal.alarmFacts(envelope) === undefined
          ? undefined
          : {
              value: await this.inFlight(() =>
                step(measured, entry, {
                  journal,
                  meter: (client) => measured.counted(client),
                  beside,
                }),
              ),
            },
    );
  }

  private async catchUpStep(
    envelope: CatchUpWorkflowEnvelope,
    started: number,
    place?: OwnedPlace,
  ) {
    const captured = await this.catchUpOwner(envelope);
    if (captured === undefined) return "superseded" as const;
    const { accepted, generation } = captured;
    // Client acts step on the memory while this waits for the database after its first write; the
    // cursor's own fences (run, step, generation, policy version) decide each advance as before.
    const beside = place?.beside ?? (<T>(wait: Promise<T>) => wait);
    await this.retainAlarm(envelope, generation);
    const disposition = await this.withOwner(async (owner) => {
      this.mayHaveCatchUp = true;
      const operation = await owner.registerCatchUp(
        envelope,
        generation,
        accepted.wallTime,
        accepted.policyVersion,
        accepted.applicationRunId,
      );
      if (operation === undefined || operation.applicationRunId !== envelope.applicationRunId)
        return "superseded" as const;
      await this.activateClock(
        owner,
        envelope,
        {
          id: `${operation.applicationRunId}:${operation.step}`,
          policyVersion: operation.policyVersion,
          ownerGeneration: generation,
        },
        operation.wallTime,
        started,
        undefined,
        place,
      );
      const complete = !(await owner.catchUpPending(
        envelope,
        operation.wallTime,
        generation,
        place?.journal,
      ));
      if (!(await beside(owner.finishCatchUp(operation, false)))) return "superseded" as const;
      if (complete) {
        // Keep the durable link until the next alarm is restored: interruption or local loss
        // before this reconciliation must remain discoverable by scheduled recovery.
        await this.reconcile(
          envelope,
          generation,
          await owner.clockAlarmPlan(envelope, this.now(), generation, place?.journal),
          false,
          () => this.placeActsInFlight > 1,
        );
        const finished = owner.finishCatchUp({ ...operation, step: operation.step + 1n }, true);
        if (!(await beside(finished))) return "superseded" as const;
      }
      return complete ? ("complete" as const) : ("continue" as const);
    }, true);
    // New policy/owner intent is fenced by the same serialized admission and generation checks.
    if (disposition === "continue")
      await this.reconcile(
        envelope,
        generation,
        { policyVersion: accepted.policyVersion, nextAlarmAt: null },
        true,
      );
    return disposition;
  }

  /** The active entry's activation, while its work runs: the mailbox runs one entry at a time. */
  private activation: OwnerActivation | undefined;
  /**
   * Admits `work` as one mailbox entry and records, once it settles, its mailbox wait and
   * service time and its resource counters (`OwnerActivation`) for `scope`, or for the scope the
   * work sets on the activation.
   */
  private admit<T>(
    request: OwnerMailboxRequest,
    scope: RuntimeScope | undefined,
    work: (
      activation: OwnerActivation,
      entry: OwnerMailboxEntry,
      /** Lets the next entry start while this one waits for its batch's commit. */
      release: () => void,
    ) => Promise<T>,
    /** A client act stepped into the place's memory; any other entry waits for its writes. */
    batched = false,
    /**
     * Settles the entry on the place's memory, beside its batches and keeping the memory: its result,
     * or undefined when the memory cannot serve it, and it runs as other work does.
     */
    inPlace?: (
      activation: OwnerActivation,
      journal: PostgreSqlPlaceJournal,
      entry: OwnerMailboxEntry,
      /** Lets client acts step while the entry awaits the database (`OwnerMailboxLane.beside`). */
      beside: OwnerMailboxLane["beside"],
    ) => Promise<{ readonly value: T } | undefined>,
  ): Promise<T> {
    // The mailbox restores this entry’s connection, admission and trace when the lane opens.
    const trace = currentTrace() ?? { traceId: freshTraceId() };
    return this.mailbox.admit(
      request,
      async (entry, lane) => {
        const activation = new OwnerActivation(this.metrics, scope);
        this.activation = activation;
        const release = () => {
          if (this.activation === activation) this.activation = undefined;
          lane.release();
        };
        // The acts that start meanwhile set and clear their own activation.
        const beside = async <R>(wait: Promise<R>): Promise<R> => {
          if (this.activation === activation) this.activation = undefined;
          try {
            return await lane.beside(wait);
          } finally {
            this.activation = activation;
          }
        };
        try {
          // Behind a hand-over nothing is decided here any more.
          await this.seat.held();
          const traced = <R>(operation: () => Promise<R>) =>
            withTrace(
              request.commandId ? { ...trace, commandId: request.commandId } : trace,
              operation,
            );
          const run = () => traced(() => work(activation, entry, release));
          // Work beside the batches (an alarm, catch-up, a preview) runs once every queued act is
          // written. The journal checks the saved place before exposing its memory again.
          const place = this.place;
          const settled =
            place &&
            inPlace &&
            (await traced(() => inPlace(activation, place.journal, entry, beside)));
          if (settled) return settled.value;
          return await (batched || place === undefined ? run() : place.journal.exclusive(run));
        } finally {
          if (this.activation === activation) this.activation = undefined;
          activation.settle(entry);
        }
      },
      batched,
    );
  }
  /** Where time moves with play, what models answered after the step that asked went on. */
  private readonly lateChoices = new LateChoices((work) => keepWork(this.state, work), {
    get: (actorId) => this.state.storage.get<HeldChoice | null>(`${LATE_CHOICE}${actorId}`),
    put: async (actorId, held) => {
      await this.state.storage.put(`${LATE_CHOICE}${actorId}`, held);
      // The mark of the step that took it must be on disk before that step can commit.
      await this.state.storage.sync();
    },
  });
  /** Uses the configured provider in production. Native tests supply a scripted decision adapter. */
  protected utilityAdapter(): DecisionAdapter | undefined {
    return undefined;
  }
  /**
   * The partition owner over one connection, whose statements count toward the active entry. With
   * `journal` its world commands record their points there too and notify world reactions and the
   * actors subscribed to the events they wrote.
   */
  private withOwner<T>(
    operation: (owner: PostgreSqlCommandOwner) => Promise<T>,
    journal: boolean | WorldCommandInput = false,
    // Planning can commit a speed change after the submitting act has released its lane.
    pacing?: OwnerActivation,
  ): Promise<T> {
    return withCommandOwner(
      this.environment,
      operation,
      pacing ?? (journal ? (this.activation ?? this.metrics) : undefined),
      journal ? this.committed(typeof journal === "boolean" ? undefined : journal) : undefined,
      pacing ?? this.activation,
      typeof journal === "object" && journal.command.type === "visitor.referee"
        ? refereeModel(this.environment)
        : undefined,
      utilityDriver(
        this.environment,
        (operation) => runtimeConnection(this.environment)(operation),
        this.utilityAdapter(),
        this.lateChoices,
      ),
      (client) => composeArtifactStore(this.environment, client),
    );
  }
  /**
   * The place this owner keeps in memory (issue 1968): one journal for its partition under this
   * incarnation's owner generation. It holds no connection: each load, batch and lone act opens one.
   */
  private place:
    | {
        readonly key: string;
        readonly generation: bigint;
        readonly journal: PostgreSqlPlaceJournal;
      }
    | undefined;
  /**
   * The place's client and rule acts, and the alarm or catch-up stepping beside them, that have set their
   * recovery alarm and not yet reconciled it: the last to settle maps the plan.
   */
  private placeActsInFlight = 0;
  private async inFlight<T>(work: () => Promise<T>): Promise<T> {
    this.placeActsInFlight += 1;
    try {
      return await work();
    } finally {
      this.placeActsInFlight -= 1;
    }
  }
  private readonly looks = new KeptLooks(() => this.place?.journal);
  private placeJournal(scope: RuntimeScope, generation: bigint): PostgreSqlPlaceJournal {
    const key = JSON.stringify([scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId]);
    const place = this.place;
    if (place?.key === key && place.generation === generation) return place.journal;
    const hooks = this.placeJournalHooks();
    const journal = new PostgreSqlPlaceJournal(
      (work) => runtimeConnection(this.environment)(work),
      {
        ownerGeneration: generation,
        turnScoped: () => !!playChecks(),
        beforeDecision: () =>
          this.perceptionState === "pending"
            ? this.waitForMemory(this.settledPerceptions())
            : undefined,
        writerConnection: runtimeConnection(this.environment, "dedicated"),
        looked: () => this.looks.lookedPlace,
        metrics: this.metrics,
        ...(hooks === undefined ? {} : { testHooks: hooks }),
      },
    );
    this.place = { key, generation, journal };
    return journal;
  }
  /** Production has none; a native test owner injects faults around a batch's write. */
  protected placeJournalHooks(): PostgreSqlPlaceJournalTestHooks | undefined {
    return undefined;
  }
  /** Each hint only schedules its work; one failing never skips the other. */
  private committed(input?: WorldCommandInput): JournalPostCommitNotifier {
    const after = input?.command.type === "visitor.join" ? this.joining.getStore() : undefined;
    const notifier: JournalPostCommitNotifier = {
      notify: async (result, unshown, timelineKind, newlyCommitted, startingThings) => {
        // Only a visitor action ends an idle interval. A clock advance or other command a
        // person's principal submits is not the persona acting in the room.
        if (
          newlyCommitted &&
          result.outcome !== "rejected" &&
          input &&
          isVisitorCommand(input.command.type)
        ) {
          const source = result.events.find((event) => event.commandId === input.command.commandId);
          if (source?.attribution.personaId)
            this.sceneDelivery.presence.acted(
              source.attribution.personaId,
              result.events.find(
                (event) =>
                  event.commandId === input.command.commandId && event.type === VISITOR_TRANSITION,
              )?.partitionSequence,
            );
        }
        const play = input && this.hintsByAct.get(input);
        // The journal exposes this transition only during notification. Capture it before deferring.
        const transition = PostgreSqlPlaceJournal.transition(result);
        const act = input && this.answering.get(input.command.commandId);
        const rules = () =>
          outsidePlaySession(() =>
            this.scheduleRulePass(result, unshown, act?.rules.promise, transition),
          );
        const send = async () => {
          const waitUntil = (work: Promise<unknown>) => keepWork(this.state, work);
          const hint = () =>
            activationHintNotifier(this.environment, (loop) => this.state.waitUntil(loop)).notify(
              result,
            );
          if (timelineKind !== "branch" && (transition?.facts.hints ?? true))
            waitUntil(act ? act.answer.promise.then(hint) : hint());
          await Promise.allSettled([
            worldReactionNotifier(this.environment, waitUntil).notify(result),
            ...(timelineKind === "branch"
              ? [this.schedulePerceptionPass(result, true)]
              : [
                  this.schedulePlacePerceptions(result, transition),
                  this.scheduleConsolidationPass(result),
                ]),
          ]);
        };
        if (play) {
          if (!transition?.facts.skip) play.rules.push(rules);
          play.hints.push(send);
        } else {
          const schedule = () =>
            outsidePlaySession(() =>
              Promise.allSettled([rules(), ...(deferPlayHint(send) ? [] : [send()])]),
            );
          if (after) keepWork(this.state, after.then(schedule));
          else await schedule();
        }
        if (
          newlyCommitted &&
          result.outcome !== "rejected" &&
          this.state.getWebSockets?.().length
        ) {
          const collected = this.pendingCues.length;
          collectSceneCues(
            this.pendingCues,
            SCENE_SOCKET_BOUNDS.perSpace,
            result.events,
            input,
            startingThings,
          );
          this.sceneDelivery.cues.add(this.pendingCues.slice(collected));
        }
      },
    };
    // The journal can answer this act on a writer started by a different call.
    return { notify: bindPlayMetrics(notifier.notify) };
  }

  #consolidating: Promise<void> | undefined;
  #nextConsolidation:
    | {
        readonly pass: ReturnType<typeof queuedPass>;
        readonly commit: ConsolidationCadenceCommit;
        readonly trace: TraceContext;
        readonly perceptions: Promise<void>;
      }
    | undefined;

  /** Coalesces committed hints off the command path and lets perceptions establish their sources. */
  private async scheduleConsolidationPass(result: JournalExecuteResult): Promise<void> {
    const commit = result.consolidationCadence;
    if (commit === undefined || this.environment.CONSOLIDATION_WORKFLOW === undefined) return;
    this.#nextConsolidation?.pass.finish();
    this.#nextConsolidation = {
      pass: queuedPass(),
      commit,
      trace: currentTrace() ?? { traceId: freshTraceId() },
      perceptions: this.#perceptions,
    };
    if (this.#consolidating) return;
    this.#consolidating = this.drainConsolidation();
    this.state.waitUntil(this.#consolidating);
  }

  private async drainConsolidation(): Promise<void> {
    try {
      // Coalesce cadence discovery while a played advance is still publishing steps.
      if (this.played) await this.played.catch(() => undefined);
      for (let hint = this.#nextConsolidation; hint !== undefined; hint = this.#nextConsolidation) {
        this.#nextConsolidation = undefined;
        try {
          await hint.perceptions;
          const controller = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const timeout = Object.assign(new Error("consolidation hint deadline"), {
                code: "ETIMEDOUT",
              });
              controller.abort(timeout);
              reject(timeout);
            }, HINT_PASS_DEADLINE_MS);
          });
          try {
            await hint.pass.run(() =>
              tracedPass("consolidation", hint.trace, hint.commit.scope.worldId, () =>
                Promise.race([
                  retainWork(
                    startDueConsolidation(
                      this.environment,
                      runtimeConnection(this.environment, "dedicated"),
                      hint.commit,
                      controller.signal,
                    ),
                  ),
                  deadline,
                ]),
              ),
            );
          } catch (error) {
            this.logger.log(
              runtimeLogRecord("warn", "consolidation_pass_failed", {
                ...hint.commit.scope,
                failureClass: queueFailureClass(error),
              }),
            );
          } finally {
            clearTimeout(timer);
          }
        } finally {
          hint.pass.finish();
        }
      }
    } finally {
      this.#consolidating = undefined;
    }
  }

  /** Waits for discovery; each admitted workflow has its own durable terminal state. */
  protected async settledConsolidationHints(): Promise<void> {
    while (this.#consolidating) await this.#consolidating;
  }

  private timedPass(
    kind: "perception" | "rule",
    scope: Pick<RuntimeScope, "tenantId" | "worldId" | "timelineId">,
    commandId: string | undefined,
    work: () => Promise<void>,
  ): () => Promise<void> {
    const trace = {
      ...(currentTrace() ?? { traceId: freshTraceId() }),
      ...(commandId === undefined ? {} : { commandId }),
    };
    return async () => {
      const started = clockNow();
      let failureClass: ReturnType<typeof queueFailureClass> | undefined;
      try {
        await tracedPass(kind, trace, scope.worldId, work);
      } catch (error) {
        failureClass = queueFailureClass(error);
      }
      const outcome = failureClass === undefined ? "succeeded" : "failed";
      this.logger.log(
        runtimeLogRecord(failureClass === undefined ? "info" : "warn", `${kind}_pass_${outcome}`, {
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          traceId: trace.traceId,
          commandId,
          outcome,
          durationMs: Math.max(0, clockNow() - started),
          failureClass,
        }),
      );
    };
  }

  private async schedulePlacePerceptions(
    result: JournalExecuteResult,
    transition: ReturnType<typeof PostgreSqlPlaceJournal.transition>,
  ) {
    if (!transition) return this.schedulePerceptionPass(result);
    const steps = transition.perceptionSteps ?? (transition.perceptionsCovered ? [] : [result]);
    for (let i = 0; i < steps.length; ) {
      const first = steps[i++]!;
      const declared = first.perceptions;
      if (
        !transition.played ||
        !declared?.end ||
        !declared.perceptions ||
        declared.hearingRange ||
        !first.events.length ||
        first.outcome === "rejected"
      ) {
        void this.schedulePerceptionPass(first);
        continue;
      }
      // A witnessed command can share its transaction with a silent tail.
      // Death still needs its own complete history read.
      const start = i - 1;
      while (i < steps.length) {
        const next = steps[i]!;
        const p = next.perceptions;
        if (
          next.outcome === "rejected" ||
          !p?.end ||
          p.hearingRange ||
          p.perceptions?.length !== 0 ||
          p.end.ownerDeaths?.size ||
          declared.end.ownerDeaths?.size ||
          next.events[0]?.partitionSequence !== steps[i - 1]!.events.at(-1)!.partitionSequence + 1n
        )
          break;
        i++;
      }
      void this.schedulePerceptionPass(first, false, steps.slice(start, i));
    }
  }

  #perceptions: Promise<void> = Promise.resolve();
  private perceptionState: "idle" | "pending" | "slow" = "idle";
  /**
   * Passes run one after another per owner, scheduled with `waitUntil` and never awaited by the
   * command. A failed or timed-out pass is logged by class and the chain goes on; the cursor stays
   * where it was and the next pass records the gap. A pass that moved the cursor but left it short of
   * the command's events runs again at once, one page each, so a long gap is caught up without
   * waiting for another command.
   */
  private async schedulePerceptionPass(
    result: JournalExecuteResult,
    branch = false,
    live?: readonly JournalExecuteResult[],
  ): Promise<void> {
    if (result.perceptions === undefined || result.outcome === "rejected") return;
    const first = result.perceptions.hearingRange ?? result.events[0];
    if (first === undefined) return;
    const pass = this.timedPass("perception", first, first.commandId, async () => {
      let recorded = false;
      try {
        let index = 0;
        const tail = live?.at(-1);
        const through = tail?.events.at(-1)?.partitionSequence;
        for (;;) {
          await this.perceptionPass();
          const done = await recordPerceptionPass(
            this.environment,
            live?.[index] ?? result,
            through,
            live?.slice(index),
          );
          recorded ||= done.recorded && done.subscribers !== false;
          if (!branch && done.learned) this.place?.journal.learnedChanged(done.learned);
          const checks = done.beliefChecks;
          if (!branch && checks?.length) {
            keepWork(
              this.state,
              tracedPass("belief_check", currentTrace()!, first.worldId, () =>
                recordBeliefCheckPass(this.environment, first, checks, this.beliefCheckAdapter()),
              ).catch((error: unknown) =>
                this.logger.log(
                  runtimeLogRecord("warn", "belief_check_shadow_failed", {
                    tenantId: first.tenantId,
                    worldId: first.worldId,
                    timelineId: first.timelineId,
                    failureClass: queueFailureClass(error),
                  }),
                ),
              ),
            );
          }
          const candidates = done.salienceCandidates;
          if (!branch && candidates?.length) {
            keepWork(
              this.state,
              tracedPass("salience_scoring", currentTrace()!, first.worldId, () =>
                recordSalienceScoringPass(
                  this.environment,
                  first,
                  candidates,
                  this.salienceScoringAdapter(),
                ),
              ).catch((error: unknown) =>
                this.logger.log(
                  runtimeLogRecord("warn", "salience_scoring_failed", {
                    tenantId: first.tenantId,
                    worldId: first.worldId,
                    timelineId: first.timelineId,
                    failureClass: queueFailureClass(error),
                  }),
                ),
              ),
            );
          }
          // A guide reading can force a single-command pass. Resume at the
          // first uncovered command, including after recovery read past it.
          if (live && done.covered !== undefined) {
            const previous = index;
            while (
              index < live.length &&
              live[index]!.events.at(-1)!.partitionSequence <= done.covered
            )
              index++;
            if (index === live.length) break;
            if (index > previous) continue;
          }
          if (!done.continue) break;
        }
      } finally {
        // Perceptions recorded, even by a pass that later failed, may wake their actors (issue 484);
        // the hint is not chained, so it never holds back the owner's next pass.
        if (recorded && !branch)
          keepWork(
            this.state,
            hintPerceivers(this.environment, first).catch((error: unknown) =>
              logActivationHintFailure(
                this.logger,
                { tenantId: first.tenantId, worldId: first.worldId, timelineId: first.timelineId },
                queueFailureClass(error),
              ),
            ),
          );
      }
    });
    if (this.perceptionState === "idle") this.perceptionState = "pending";
    const tail = this.#perceptions.then(pass);
    this.#perceptions = tail;
    void tail.then(() => {
      if (this.#perceptions === tail) this.perceptionState = "idle";
    });
    keepWork(this.state, this.#perceptions);
  }
  #rules: Promise<void> = Promise.resolve();
  /**
   * The post-commit rule pass (issue 526), chained per owner like the perception pass and never
   * awaited by the command. Each pass resumes pending firings and evaluates one committed command; a
   * pass that moved the cursor short of the delivered command's events runs again at once. A failed or
   * timed-out pass is logged by class; its gap and pending firings are left for the next pass. Each
   * rule command is an owner entry of its own, so its commit schedules the pass its events need. The
   * pass goes to where the command's events end, though its answer may withhold them (`unshown`).
   */
  protected async scheduleRulePass(
    result: JournalExecuteResult,
    unshown?: UnshownCommit,
    rulesReady?: Promise<void>,
    transition: RulePassTarget["transition"] = PostgreSqlPlaceJournal.transition(result),
  ): Promise<void> {
    if (result.outcome === "rejected") return;
    const last = result.events.at(-1);
    const target = unshown ?? (last && { scope: last, partitionSequence: last.partitionSequence });
    if (transition?.facts.skip) return;
    if (target !== undefined)
      this.queueRulePass(
        { ...target, transition, result: result.value },
        undefined,
        last?.commandId ?? unshown?.commandId,
        rulesReady,
      );
  }
  // An already queued transition may predate the failure of its predecessor.
  // Recover from durable pending firings before trusting another delivered cut.
  #recoverRules = false;
  /** The state this owner's last rule pass reached, so its next pass need not replay to it. */
  readonly #ruleReached: { state?: RulePassState } = {};
  private queueRulePass(
    target: RulePassTarget,
    beforeRecoveryWork?: () => void,
    commandId?: string,
    rulesReady?: Promise<void>,
  ): void {
    const owner = {
      submit: (scope: RuntimeScope, firing: RuleFiringCommand) =>
        this.submitRuleCommand(scope, firing, beforeRecoveryWork),
      beforeSettle: async () => {
        await this.ruleSettle();
        beforeRecoveryWork?.();
      },
      reached: this.#ruleReached,
    };
    const pass = this.timedPass("rule", target.scope, commandId, async () => {
      await rulesReady;
      let next: RulePassTarget = this.#recoverRules
        ? { scope: target.scope, partitionSequence: target.partitionSequence }
        : target;
      this.#recoverRules = true;
      for (;;) {
        beforeRecoveryWork?.();
        await this.rulePass();
        beforeRecoveryWork?.();
        if (!(await recordRulePass(this.environment, next, owner)).continue) break;
        next = { scope: target.scope, partitionSequence: target.partitionSequence };
      }
      this.#recoverRules = false;
    });
    this.#rules = this.#rules.then(pass);
    keepWork(this.state, this.#rules);
  }
  /** A rule firing's command, admitted to the owner's lane as any command is. */
  private submitRuleCommand(
    scope: RuntimeScope,
    firing: RuleFiringCommand,
    beforeRecoveryWork?: () => void,
  ) {
    beforeRecoveryWork?.();
    const live = !scope.timelineId.startsWith("branch:");
    return this.admit(
      { kind: "command", scope, commandId: ruleCommandId(firing.firingId) },
      scope,
      (activation, _entry, release) =>
        this.inFlight(async () => {
          beforeRecoveryWork?.();
          const generation = await this.claimAlarmGeneration(scope);
          await this.retainAlarm(scope, generation);
          const journal = live ? this.placeJournal(scope, generation) : undefined;
          // Yield only after the firing has stepped. The pass still awaits its
          // receipt and settlement before it admits another firing.
          const [result, plan] = await this.withOwner(async (owner) => {
            const result = await owner.submitRule(
              scope,
              firing,
              generation,
              journal && {
                journal,
                stepped: release,
                meter: (client) => activation.counted(client),
              },
            );
            return [
              result,
              await owner.clockAlarmPlan(scope, this.now(), generation, journal),
            ] as const;
          }, true);
          this.hydrated([result]);
          await this.reconcile(scope, generation, plan, false, () => this.placeActsInFlight > 1);
          return result;
        }),
      live,
    );
  }
  /**
   * The lines a character answers with by its stances, admitted to the owner's lane as any command is;
   * undefined when the world refused the act.
   */
  async answerByStance(scope: RuntimeScope, asked: StanceAsked): Promise<string | undefined> {
    return this.admit(
      { kind: "command", scope, commandId: `answer:${asked.messageId}` },
      scope,
      async () => {
        const generation = await this.claimAlarmGeneration(scope);
        await this.retainAlarm(scope, generation);
        const [result, plan] = await this.withOwner(async (owner) => {
          const result = await owner.submitStanceAnswer(scope, asked, generation);
          return [result, await owner.clockAlarmPlan(scope, this.now(), generation)] as const;
        }, true);
        this.hydrated([result]);
        await this.reconcile(scope, generation, plan);
        return stanceLines(result);
      },
    );
  }
  /**
   * Takes a brought thing the world no longer keeps out of this place, admitted to the owner's
   * lane as any command is; true once it is out.
   */
  async withdrawGoneMedia(scope: RuntimeScope, thing: string): Promise<boolean> {
    const attempt = crypto.randomUUID();
    return this.admit(
      { kind: "command", scope, commandId: `media-gone:${attempt}` },
      scope,
      async () => {
        const generation = await this.claimAlarmGeneration(scope);
        await this.retainAlarm(scope, generation);
        const [result, plan] = await this.withOwner(async (owner) => {
          const result = await owner.withdrawGoneMedia(scope, thing, attempt, generation);
          return [result, await owner.clockAlarmPlan(scope, this.now(), generation)] as const;
        }, true);
        this.hydrated([result]);
        await this.reconcile(scope, generation, plan);
        return result.outcome !== "rejected";
      },
    );
  }
  /** Records what another place's event means for this one, admitted to the lane as a command is. */
  async answerPlace(scope: RuntimeScope, message: PlaceMessage) {
    await this.assertAlarmRoute(scope);
    const commandId = placeMessageCommandId(message);
    return this.admit({ kind: "command", scope, commandId }, scope, async () => {
      const generation = await this.claimAlarmGeneration(scope);
      await this.retainAlarm(scope, generation);
      const [result, plan] = await this.withOwner(async (owner) => {
        const result = await owner.answerPlace(scope, message, () => this.now(), generation);
        return [result, await owner.clockAlarmPlan(scope, this.now(), generation)] as const;
      }, true);
      this.hydrated([result]);
      await this.reconcile(scope, generation, plan);
      return { outcome: result.outcome };
    }).catch(placeAnswerFailure);
  }
  /** Runs before each rule pass; production has nothing to do, a test owner injects faults. */
  protected async rulePass(): Promise<void> {}
  /** Runs after a firing's command is decided, before the firing is settled; a test owner crashes here. */
  protected async ruleSettle(): Promise<void> {}
  /** Resolves once every rule pass has settled, including those its rule commands scheduled. */
  protected async settledRules(): Promise<void> {
    for (let chain = this.#rules; ; chain = this.#rules) {
      await chain;
      if (chain === this.#rules) return;
    }
  }
  /** Runs before each perception pass; production has nothing to do, a test owner injects faults. */
  protected async perceptionPass(): Promise<void> {}
  /** Uses the configured provider in production. Native tests supply a scripted decision adapter. */
  protected beliefCheckAdapter(): DecisionAdapter | undefined {
    return undefined;
  }
  /** Uses the configured provider in production. Native tests supply a scripted decision adapter. */
  protected salienceScoringAdapter(): DecisionAdapter | undefined {
    return undefined;
  }
  /** Resolves once every pass scheduled so far has settled. */
  protected settledPerceptions(): Promise<void> {
    return this.#perceptions;
  }

  /** The physical lane: every SpaceDO operation that touches the partition is admitted here. */
  private readonly mailbox = new OwnerMailbox({
    bounds: () => this.mailboxBounds(),
    failed: (error, entry, abandoned) => {
      // A timed-out entry's caller was already answered, so its later failure is logged here.
      if (
        abandoned &&
        !(error instanceof WorldOwnerFailedError) &&
        !(error instanceof OwnerMovedError)
      )
        this.logger.log(
          runtimeLogRecord(
            "error",
            "world_owner_failed",
            { ...mailboxLogIds(entry), failureClass: runtimeFailureClass(error) ?? "internal" },
            error,
          ),
        );
      this.resetIfSuperseded(error);
    },
    retain: (work) => keepWork(this.state, work),
  });
  /** Named configuration with documented defaults (`SPACE_MAILBOX_BOUNDS`). */
  protected mailboxBounds(): OwnerMailboxBounds {
    return SPACE_MAILBOX_BOUNDS;
  }
  /** Runtime state for tests and the runtime inspector: in memory only, never canonical. */
  protected mailboxState(): OwnerMailboxState {
    return this.mailbox.state();
  }
  /** Whether this object has given the place away. */
  private async handedOn(): Promise<boolean> {
    try {
      await this.seat.held();
      return false;
    } catch (error) {
      return error instanceof OwnerMovedError;
    }
  }
  /**
   * A newer generation fenced this incarnation: a zombie or racing instance claimed after it. It
   * must not claim again in place (issue 699: runtime replacement supersedes ownership), yet resident
   * traffic and alarm retries would keep it alive and refused forever. So it resets: Cloudflare
   * builds a fresh incarnation that observes and claims legitimately. The reset waits for the next
   * macrotask, after this call's refusal has settled and reached its caller.
   */
  private resetIfSuperseded(error: unknown): void {
    if (
      error instanceof JournalRevisionConflictError &&
      error.kind === "owner-generation" &&
      BigInt(error.actual) > BigInt(error.expected)
    )
      setTimeout(() => this.state.abort("clock owner superseded by a newer generation"), 0);
  }
  /** A first act needs the owner's fence and waiting line before it can step.
   * Share the claim with concurrent entrants. After an ambiguous attempt only recover our own claim. */
  private async loadPlayPlace(scope: RuntimeScope, context: TrustedExecutionContext) {
    const door = playDestination(scope, context.principalId);
    const route = door?.preparation?.tenantMember && door.preparation.place;
    const clock = door?.clock;
    if (!clock || !route || route.spaceId !== scope.spaceId) return;
    if (!this.ownerClaim && !this.claimMayHaveLanded) {
      const observed = clock.generation;
      const { route: name, seat } = this.seat;
      const generation = observed + 1n;
      const journal = this.placeJournal(scope, generation);
      const authorization = {
        tenantId: scope.tenantId,
        principalId: clock.principalId,
        privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
      };
      this.claimMayHaveLanded = true;
      this.ownerClaim = journal
        .warm(authorization, scope, route, {
          observed,
          ownerId: this.instanceId,
          seat,
          ...(name !== undefined && { route: name }),
        })
        .then(({ empty, cut, settled }) => {
          placeRead("claim", true);
          clock.generation = generation;
          if (journal.clockFacts(scope)?.policy.time === "play") {
            // A lost background pass can still have a firing at the old time even
            // when the previous act committed its entire clock advance.
            if (!settled) this.livePlayed(scope);
            else if (!this.owesPlayTime(journal, scope)) {
              this.readWithoutCatchUpUntil = clockNow() + REST_CHECK_MS;
              this.movesWithPlay = true;
              this.playedKnown = true;
            }
          }
          this.claimedAuthority = authorization;
          if (empty) this.waiting.emptyAtClaim();
          this.looks.delivered(scope, cut);
          return generation;
        })
        .catch((error: unknown) => {
          if (statementRefused(error) || error instanceof AuthorizationRefusedError)
            this.claimMayHaveLanded = false;
          this.ownerClaim = undefined;
          throw error;
        });
    }
    await this.ownerClaim;
  }

  /** The world living through the time a player's act took, until it has. */
  private played: Promise<void> | undefined;
  /** Whether this owner knows of all the time still to live through: a new one, or one that failed, asks the record. */
  private playedKnown = false;
  /** Whether this world's time moves with play, which its birth settled; known once `playedKnown` is. */
  private movesWithPlay = false;
  /** The visitors' acts here that wait for an earlier one of theirs. */
  private readonly waiting = new WaitingActs({
    now: () => this.now(),
    store: (scope, work) =>
      this.withOwner(async (owner) => work(await owner.waitingActs(scope, this.place?.journal))),
    clock: async (scope) =>
      this.place?.journal.clockFacts(scope) ??
      (await this.withOwner((owner) => owner.reader.clockOwner(scope))),
    submit: (input, context, inLine) => this.submitAct(input, context, inLine),
    remember: async ({ scope, command }, context, kind, result) => {
      const id = result.commandId;
      const settled = waitedResult(result.outcome, result);
      const performed =
        settled.status === "committed"
          ? performedFromReceipt(
              guestCommands.get(command.type),
              { payload: message(command.payload), listener: undefined },
              settled.value,
            )
          : undefined;
      const outcome = historyOutcome(id, lookedAct({ commandId: id, ...settled, performed }, true));
      const payload = message(command.payload);
      const operands = actOperands(message(payload?.action) ?? payload);
      try {
        await this.withOwner((owner) =>
          owner.visitorContext(scope, context, false, { save: { id, kind, operands, outcome } }),
        );
      } catch (error) {
        // Revoked players can no longer write history. Their line must still drain.
        if (
          !(error instanceof AuthorizationRefusedError) &&
          (error as { code?: string }).code !== "42501"
        )
          throw error;
      }
    },
    stored: (input, context) =>
      this.withOwner(async (owner) => (await owner.prepareWaiting(input, context)).stored),
    takesActs: async (input, context) => {
      const { mode } = await this.withOwner((owner) => owner.prepareWaiting(input, context));
      return mode?.mode !== "read_only" && mode?.mode !== "paused";
    },
    arm: async (scope) => this.retainAlarm(scope, await this.claimAlarmGeneration(scope)),
    retain: (work) => keepWork(this.state, work),
  });

  /**
   * Lives through the time a player's act took, after whatever an earlier act left. It runs on by
   * itself: a caller who stops waiting for it, or never does, changes nothing. What a failure or a
   * restart leaves is work the alarm finds due.
   */
  private livePlayed(scope: RuntimeScope): void {
    this.movesWithPlay = true;
    const earlier = this.played ?? Promise.resolve();
    // The caller can stop waiting between any two steps, even during a transaction.
    const advance = () => outsidePlaySession(() => this.playedThrough(scope));
    const living = earlier.then(advance, advance);
    this.played = living;
    keepWork(
      this.state,
      living
        .catch((error: unknown) => {
          // The next read lives through what is left (`liveThrough`), if no alarm has by then.
          this.readWithoutCatchUpUntil = 0;
          this.playedKnown = false;
          // The place has a new owner, whose alarm lives through the rest.
          if (error instanceof OwnerMovedError) return;
          console.error("played time not lived through", error instanceof Error ? error.name : "");
        })
        .finally(() => {
          if (this.played === living) this.played = undefined;
        }),
    );
  }

  private async playedThrough(scope: RuntimeScope): Promise<void> {
    let recovered: bigint | undefined;
    for (;;) {
      await this.settledRules();
      const run = async (place?: OwnedPlace) => {
        const generation = await this.claimAlarmGeneration(scope);
        await this.retainAlarm(scope, generation);
        const [step, plan] = await this.withOwner(async (owner) => {
          const step = await owner.livePlayed(
            scope,
            generation,
            { executionEnabled: ruleExecutionEnabled(this.environment), given: recovered },
            (commands) => this.hydrated(commands),
            () => this.mailbox.waitingClient,
            place,
          );
          return [
            step,
            step.lived
              ? await owner.clockAlarmPlan(
                  scope,
                  this.now(),
                  generation,
                  place?.journal,
                  undefined,
                  step.owner,
                )
              : undefined,
          ] as const;
        }, true);
        if (plan) await this.reconcile(scope, generation, plan);
        return step;
      };
      const { owner, lived } = await this.admit(
        { kind: "command", scope, commandId: `played:${crypto.randomUUID()}` },
        scope,
        () => run(),
        false,
        async (activation, journal) =>
          journal.idle && journal.clockFacts(scope)
            ? { value: await run({ journal, meter: (client) => activation.counted(client) }) }
            : undefined,
      );
      if (lived) {
        this.playedKnown = true;
        return;
      }
      const head = owner.unsettledRuleHead;
      // A lost notification or a failed pass gets one more pass; then time goes on, as a town's does.
      if (head !== undefined && head !== recovered) {
        await this.settledRules();
        recovered = head;
        this.queueRulePass({
          scope: { ...scope, partitionId: owner.partitionId },
          partitionSequence: head,
        });
      }
    }
  }

  /**
   * Waits until the world has lived through the time earlier acts took. A long night may outlast one
   * request: `WorldCatchingUpError` then asks the caller to come back, and the same command again
   * finds its receipt.
   */
  private async lived(): Promise<void> {
    const { played } = this;
    if (played === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        played,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new WorldCatchingUpError()), PLAYED_TIME_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private owesPlayTime(journal: PostgreSqlPlaceJournal, scope: RuntimeScope) {
    const facts = journal.alarmFacts(scope);
    return (
      !facts ||
      facts.some(
        (clock) =>
          clock.policy.time === "play" &&
          clock.policy.running &&
          !clockAdvanceComplete(clock, clock.policy.simulationAnchor),
      )
    );
  }

  /** Submits a command to this place as one entry of its mailbox, and answers what became of it. */
  private async submitAct(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    inLine?: InLine,
  ): Promise<WorldCommandResult> {
    const entry = requestEntry("command", input.scope, context, input);
    // A live place's client act goes into a batch: once the act is stepped into the place's
    // memory its entry lets the next start, so the next act steps while the write is in flight.
    // It keeps its client slot and deadline, and its answer, and everything that shows it,
    // waits for the commit.
    if (!input.previewStep && !input.scope.timelineId.startsWith("branch:")) {
      const visiting = isVisitorCommand(input.command.type);
      const joining =
        input.command.type === "visitor.join" && this.joining.getStore() !== undefined;
      const sealed = sealedAct(input.command);
      let wakes = 0;
      let played = false;
      /** The act's answer; `undefined` when time an earlier one took is still to be lived through. */
      const act = () =>
        this.admit(
          entry,
          input.scope,
          async (activation, _entry, release) => {
            // An act ahead of this one in the lane has left its time since this one was admitted.
            if (visiting && this.played !== undefined) return undefined;
            this.placeActsInFlight += 1;
            try {
              const generation = await this.claimAlarmGeneration(input.scope);
              await this.retainAlarm(input.scope, generation);
              const journal = this.placeJournal(input.scope, generation);
              // A rule's lone command may have changed the place since its first entry.
              if (
                joining &&
                generation === 1n &&
                journal.idle &&
                !(await journal.ready(input.scope))
              ) {
                const { route, seat } = this.seat;
                const loaded = await journal.loadFirstPlace(
                  input.scope,
                  this.instanceId,
                  route,
                  seat,
                );
                if (loaded.observed !== undefined)
                  throw new JournalRevisionConflictError(
                    "owner-generation",
                    generation,
                    loaded.observed,
                  );
                this.looks.delivered(input.scope, loaded.cut);
                placeRead("act", true);
              }
              // An earlier act in this batch may have just closed the round. Check here,
              // before stepping this act, and give each due wake its own admission.
              if (sealed) {
                const through = this.now();
                if (
                  this.mayHaveDueGame(input.scope, through) !== false &&
                  (await journal.exclusive(() =>
                    this.sealedStep(input.scope, generation, through, wakes),
                  ))
                ) {
                  wakes++;
                  return undefined;
                }
              }
              if (visiting && !this.playedKnown) {
                const before = await this.withOwner((owner) =>
                  owner.clockAlarmPlan(input.scope, this.now(), generation, journal),
                );
                // The cold claim already checked for lost rule passes.
                if (before.played) this.movesWithPlay = true;
                if (
                  before.played &&
                  (!this.hintsByAct.has(input) || this.owesPlayTime(journal, input.scope))
                ) {
                  this.livePlayed(input.scope);
                  return undefined;
                }
                this.playedKnown = true;
              }
              // Where time moves with play, the next act waits until this one's time is known.
              const stepped =
                visiting && this.movesWithPlay && !input.freshWords ? () => undefined : release;
              const place: OwnedPlace = {
                journal,
                looks: this.looks,
                joining,
                stepped,
                meter: (client) => activation.counted(client),
              };
              const result = await this.withOwner(
                (owner) => this.submitPaced(owner, input, context, generation, place, inLine),
                input,
              );
              if (input.freshWords && ("ask" in result || result.outcome === "rejected"))
                return result;
              try {
                const plan = await this.withOwner(
                  (owner) => this.pacedPlan(owner, input.scope, generation, place),
                  false,
                  activation,
                );
                this.hydrated([result]);
                if (joining) {
                  this.readWithoutCatchUpUntil = clockNow() + REST_CHECK_MS;
                }
                const rules = this.hintsByAct.get(input)?.rules;
                if (
                  visiting &&
                  plan.played &&
                  (!joining || plan.nextAlarmAt !== null) &&
                  this.owesPlayTime(journal, input.scope)
                ) {
                  // A due step before the act can also move the revision. Settle both passes
                  // before the next clock step, keeping independent hints behind the answer.
                  if (rules) await Promise.allSettled(rules.splice(0).map((send) => send()));
                  played = true;
                  this.answering.get(input.command.commandId)?.rules.resolve();
                  this.livePlayed(input.scope);
                  return result;
                }
                // A later act (a ResumeWorld, say) may have set its recovery alarm and not yet be in
                // the memory this plan read: while one is in flight, this act keeps a recovery wake.
                await this.reconcile(
                  input.scope,
                  generation,
                  plan,
                  false,
                  () => this.placeActsInFlight > 1,
                );
              } catch (error) {
                // The act is committed, and the place handed over since: the clock is the new
                // owner's, and the answer still this one's.
                if (!(await this.handedOn())) throw error;
              }
              return result;
            } finally {
              this.placeActsInFlight -= 1;
            }
          },
          true,
        );
      let answered: Awaited<ReturnType<typeof act>>;
      do {
        // What an earlier act of theirs left to live through comes before the next.
        if (visiting) await this.lived();
        answered = await act();
      } while (answered === undefined);
      if (played) await this.lived();
      const { value } = answered;
      if (input.command.type !== VISITOR_WAIT || value.status !== "committed") return answered;
      // Read from the record, so the same wait asked again answers the same after any later act.
      const waited = await this.withOwner((owner) => owner.waited(input.scope, answered.commandId));
      if (!waited) return answered;
      const ended = "endings" in value && Array.isArray(value.endings) ? value.endings : [];
      const prior =
        "scoreChanges" in value && Array.isArray(value.scoreChanges) ? value.scoreChanges : [];
      return {
        ...answered,
        value: {
          ...value,
          waited: waited.waited,
          ...(waited.endings.length && { endings: [...ended, ...waited.endings] }),
          ...(waited.scoreChanges.length && { scoreChanges: [...prior, ...waited.scoreChanges] }),
        },
      };
    }
    // A preview or a branch's act: neither lives in the place's memory.
    const result = await this.admit(entry, input.scope, async () => {
      const generation = await this.claimAlarmGeneration(input.scope);
      await this.retainAlarm(input.scope, generation);
      const [result, plan] = await this.withOwner(async (owner) => {
        const result = input.previewStep
          ? await owner.submitPreview(
              input,
              context,
              previewArtifactStores(this.environment),
              ruleExecutionEnabled(this.environment),
              () => this.now(),
              generation,
            )
          : await this.submitPaced(owner, input, context, generation, undefined, inLine);
        const plan = input.previewStep
          ? await owner.clockAlarmPlan(input.scope, this.now(), generation)
          : await this.pacedPlan(owner, input.scope, generation);
        return [result, plan] as const;
      }, input);
      this.hydrated([result]);
      await this.reconcile(input.scope, generation, plan);
      return result;
    });
    if (input.previewStep) {
      this.answering.get(input.command.commandId)?.rules.resolve();
      await this.settledRules();
    }
    return result;
  }

  // Due steps share the originating act's gate. Preview and played time need rules
  // to settle before the answer, while hints always wait for the answer.
  private readonly answering = new Map<
    string,
    { answer: PromiseWithResolvers<void>; rules: PromiseWithResolvers<void> }
  >();
  async submitWorldCommand(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
    measure = false,
  ) {
    const { worldId } = input.scope;
    const key = input.command.commandId;
    const gate = this.answering.has(key)
      ? undefined
      : { answer: Promise.withResolvers<void>(), rules: Promise.withResolvers<void>() };
    if (gate) this.answering.set(key, gate);
    try {
      return await measuredOwner(measure, () =>
        tracedCommand(traceId, spanId, worldId, input.command.commandId, async () => {
          const ids = {
            ...ownerLogIds(
              input.scope,
              context,
              input.command.commandId,
              isVisitorCommand(input.command.type),
            ),
            traceId,
          };
          return worldCommandRpc(this.logger, ids, async () => {
            // Authorization precedes enqueue: a refused request never occupies the lane.
            await this.assertCommandRoute("space", input.scope, context, worldCommandGrant(input));
            if (!input.previewStep) await this.assertTakesActs(input);
            if (
              input.command.type === "visitor.join" &&
              this.joining.getStore() &&
              !input.scope.timelineId.startsWith("branch:")
            ) {
              await this.claimAlarmGeneration(input.scope, undefined, true);
            }
            const remembered = this.rememberedBefore(input);
            const hints = turnHints.getStore()?.pending;
            if (!hints || input.previewStep || !isVisitorCommand(input.command.type)) {
              const result = await playStep("place queue", () => this.waiting.take(input, context));
              await remembered;
              return result;
            }
            await this.loadPlayPlace(input.scope, context);
            const rules: PlayHints = [];
            this.hintsByAct.set(input, { hints, rules });
            try {
              const result = await playStep("place queue", () => this.waiting.take(input, context));
              await remembered;
              return result;
            } finally {
              hints.push(...rules);
              this.hintsByAct.delete(input);
            }
          });
        }),
      );
    } finally {
      if (gate) {
        this.answering.delete(key);
        gate.answer.resolve();
        gate.rules.resolve();
      }
    }
  }
  /**
   * A resident asked about what just happened must already remember it. While the question is saved,
   * the passes scheduled before it finish. Its own pass and all later ones are not waited for.
   */
  private async rememberedBefore({ command }: WorldCommandInput): Promise<void> {
    if (command.type !== "visitor.say" || message(command.payload)?.actorId === undefined) return;
    await this.waitForMemory(this.#perceptions);
  }

  /** Played decisions share one grace period while a stalled chain drains. */
  private async waitForMemory(passes: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.perceptionState = "slow";
        resolve();
      }, REMEMBERED_BY_MS);
    });
    await Promise.race([passes, late]);
    clearTimeout(timer);
  }
  /**
   * Local clock advance (issue 679): the alarm's due work to the target as one command entry. Each
   * committed step reaches the scene fanout as it commits, as in the alarm's activation.
   */
  async advanceLocalClock(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    target: ClockAdvanceTarget,
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
  ) {
    return tracedCommand(traceId, spanId, scope.worldId, undefined, () =>
      this.advanceClock(scope, context, target).finally(() => this.waiting.wake(scope)),
    );
  }

  private async advanceClock(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    target: ClockAdvanceTarget,
  ) {
    const ids = { ...ownerLogIds(scope, context), traceId: currentTrace()?.traceId };
    return worldCommandRpc(this.logger, ids, async () => {
      if (this.environment.PROVIDER_ENVIRONMENT !== "local")
        throw new AuthorizationRefusedError("local clock advance is local only");
      await this.assertCommandRoute("space", scope, context, LOCAL_CLOCK_GRANT);
      const { response, through, paused, generation, deadlineAt } = await this.admit(
        requestEntry("command", scope, context),
        scope,
        async (_activation, entry) => {
          const generation = await this.claimAlarmGeneration(scope);
          await this.retainAlarm(scope, generation);
          const [advanced, plan] = await this.withOwner(async (owner) => {
            const advanced = await owner.advanceBy(scope, target, generation, (commands) =>
              this.hydrated(commands),
            );
            return [advanced, await owner.clockAlarmPlan(scope, this.now(), generation)] as const;
          }, true);
          await this.reconcile(scope, generation, plan);
          const response = {
            simulationTime: advanced.simulationTime,
            revision: advanced.revision,
            commands: advanced.commands.length,
            complete: advanced.complete,
          };
          return {
            response,
            through: advanced.through,
            paused: advanced.paused,
            generation,
            deadlineAt: entry.deadlineAt,
          };
        },
      );
      if (!paused || deadlineAt === null) return response;
      // Rule commands re-enter this owner's mailbox. Release the advance entry before awaiting
      // its post-commit reactions, then read the durable head with the same generation fence.
      const timeout = new OwnerMailboxError(
        "owner_mailbox_timeout",
        this.mailboxBounds().retryAfterSeconds,
      );
      const withinDeadline = () => {
        if (clockNow() >= deadlineAt) throw timeout;
      };
      const settled = async () => {
        let recovered: bigint | undefined;
        for (;;) {
          await this.settledRules();
          withinDeadline();
          const head = await this.admit(requestEntry("inspect", scope, context), scope, () => {
            withinDeadline();
            return this.withOwner((owner) =>
              owner.reader.clockOwner(scope, generation, {
                executionEnabled: ruleExecutionEnabled(this.environment),
              }),
            );
          });
          if (head === undefined) throw new AuthorizationRefusedError("ready clock scope required");
          withinDeadline();
          if (head.unsettledRuleHead === undefined)
            return {
              simulationTime: head.simulationTime,
              revision: head.revision,
              commands: response.commands,
              complete: clockAdvanceComplete(head, through),
            };
          // A lost notification or a failed pass also needs recovery on a zero-command retry.
          // Give each uncovered cut one pass through the ordinary idempotent firing pipeline.
          if (recovered === head.unsettledRuleHead) throw new WorldCatchingUpError();
          recovered = head.unsettledRuleHead;
          this.queueRulePass(
            { scope: { ...scope, partitionId: head.partitionId }, partitionSequence: recovered },
            withinDeadline,
          );
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          retainWork(settled()),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(timeout), Math.max(0, deadlineAt - clockNow()));
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });
  }
  async resumeWorldCommand(scope: RuntimeScope, context: TrustedExecutionContext) {
    const ids = ownerLogIds(scope, context);
    return worldCommandRpc(this.logger, ids, async () => {
      await this.assertCommandRoute("space", scope, context);
      return this.admit(requestEntry("resume", scope, context), scope, async () => {
        const generation = await this.claimAlarmGeneration(scope);
        await this.retainAlarm(scope, generation);
        const [result, plan] = await this.withOwner(async (owner) => {
          const result = await owner.resume(scope, context, generation);
          return [result, await owner.clockAlarmPlan(scope, this.now(), generation)] as const;
        }, true);
        this.hydrated([result]);
        await this.reconcile(scope, generation, plan);
        return result;
      });
    });
  }
  /**
   * After any due sealed rounds, the look itself reads the place without taking a mailbox turn.
   * It can record read progress when requested. `rested`: a private world must live through its due time
   * before a look is built. A town never rests.
   */
  async lookAround(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
    remember = false,
    measure = false,
    includeWorld = false,
    request?: import("./guest-citations.js").NewsRequest,
    targets?: true,
  ): Promise<
    WorldCommandRpcReply<
      | { rested: true }
      | {
          look: VisitorLook;
          news?: LookNews;
          rested: false;
          world?: Awaited<ReturnType<PostgreSqlCommandOwner["visitorWorld"]>>;
          leader?: Leader | null;
        }
    >
  > {
    return measuredOwner(measure, () =>
      withTrace({ traceId, spanId }, () =>
        worldCommandRpc(this.logger, ownerLogIds(scope, context), async () => {
          const grant = isWorldWatcher(context) ? "runtime:world-observe" : undefined;
          await this.assertCommandRoute("space", scope, context, grant);
          const through = this.now();
          if (
            targets &&
            !remember &&
            !includeWorld &&
            !request &&
            !this.played &&
            !this.mayHaveRested
          ) {
            const deadline = this.place?.journal.clockFacts(scope)?.gameDeadline;
            if (deadline == null || deadline > through) {
              const look = await this.withOwner((owner) =>
                owner.targetLook(scope, context, this.looks),
              );
              if (look) return { look, rested: false as const, leader: null };
            }
          }
          let world: Awaited<ReturnType<PostgreSqlCommandOwner["visitorWorld"]>> | undefined;
          let leader: Leader | null | undefined;
          let news: LookNews | undefined;
          let turn: import("./visitor-turn.js").JoinedTurn | undefined;
          const read = (checkDeadline: boolean) =>
            this.withOwner(async (source) => {
              let receipt: (() => void) | undefined;
              const look = (owner: PostgreSqlCommandOwner) => {
                receipt = undefined;
                world = leader = news = turn = undefined;
                // A claim and the decision to deliver it must use the same readiness.
                const ready =
                  this.played !== undefined ? "none" : this.mayHaveRested ? "town" : "all";
                const checks = playChecks();
                const history =
                  checks && playDestination(scope, context.principalId) && checks.history;
                const checkpoint = remember ? owner.lookCheckpoint(scope, context) : undefined;
                const canObserve =
                  context.callerKind === "person" &&
                  context.grants.some((grant) => grant === "runtime:world-observe") &&
                  context.privacyCeiling.allowedCategories.includes("public_scene");
                const collect = request !== undefined && canObserve;
                return owner.look<"due" | "rested">(
                  scope,
                  context,
                  this.looks,
                  hasMemberPlay(this.environment),
                  checkpoint,
                  ({ unattended, sealedDeadline, inTransit }) => {
                    // Let the bounded play read wait for arrival outside the owner's lane.
                    if (canObserve && inTransit) throw new WorldCatchingUpError();
                    if (checkDeadline && sealedDeadline !== undefined && sealedDeadline <= through)
                      return "due";
                    if (ready === "none") return "rested";
                    // Even a recently attended private world may have missed a wake on restart.
                    if (unattended === null)
                      this.readWithoutCatchUpUntil = Number.POSITIVE_INFINITY;
                    if (ready === "town" && unattended !== null) return "rested";
                    return undefined;
                  },
                  undefined,
                  includeWorld
                    ? (value, turnChoices) => {
                        world = {
                          ...value,
                          ...(turnChoices && { turnChoices }),
                          ...(turn && { turn }),
                        };
                      }
                    : undefined,
                  (value) => {
                    leader = value;
                  },
                  checkpoint || collect
                    ? {
                        ...(history &&
                          checks && {
                            history: {
                              ...history,
                              recorded() {
                                const recorded = () => {
                                  checks.recorded = history.id;
                                  delete checks.history;
                                };
                                if (checks.returning) receipt = recorded;
                                else recorded();
                              },
                            },
                          }),
                        ready,
                        through: checkDeadline ? through : -1n,
                        ...(collect && {
                          news: {
                            ...request,
                            ...(this.environment.WORLD_MEDIA !== undefined && {
                              worldMedia: this.environment.WORLD_MEDIA,
                              present(value) {
                                turn = value;
                              },
                            }),
                            receive(value: LookNews) {
                              news = value;
                            },
                          },
                        }),
                      }
                    : undefined,
                );
              };
              if (!playChecks()?.returning) return look(source);
              const result = await source.returningLook(scope, context, look);
              receipt?.();
              return result;
            });
          let look = await read(true);
          if (look === "due") {
            await this.settleBeforeRead(scope, through);
            look = await read(false);
          }
          if (look === "due" || look === "rested") return { rested: true as const };
          countPlay("looks");
          return {
            look,
            rested: false as const,
            ...(world && { world }),
            ...(news && { news }),
            ...(leader !== undefined && { leader }),
          };
        }),
      ),
    );
  }
  async inspectWorld(scope: RuntimeScope, context: TrustedExecutionContext) {
    await this.assertCommandRoute("space", scope, context);
    return this.admit(requestEntry("inspect", scope, context), scope, () =>
      this.withOwner((owner) => owner.inspect(worldAuthorization(context), scope, this.now())),
    );
  }
  /** The inspector's hydration revision (`OwnerRuntimeState.hydration`): memory only, never canonical. */
  private hydration: { readonly revision: bigint; readonly at: number } | undefined;
  private hydrated(results: readonly (WorldCommandResult | undefined)[]): void {
    if (this.pendingCues.length || results.some((result) => result?.value.status === "committed"))
      this.notifyScene();
    for (const result of results) {
      if (result?.value.status !== "committed") continue;
      const revision = BigInt(result.value.revision);
      // A retry's stored outcome answers an older revision; the latest one stays.
      if (this.hydration === undefined || revision >= this.hydration.revision)
        this.hydration = { revision, at: clockNow() };
    }
  }
  /**
   * This incarnation's own state for the runtime-state inspector, under its grant and
   * `operator_evidence` ceiling: memory and local storage reads only, no PostgreSQL and no claim.
   * It touches no partition, so it is not a mailbox entry: a full or stuck mailbox stays
   * inspectable, and the reading does not count itself.
   */
  async runtimeState(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<OwnerRuntimeState> {
    await this.assertCommandRoute("space", scope, context, INSPECT_GRANT);
    if (!context.privacyCeiling.allowedCategories.includes("operator_evidence"))
      throw new AuthorizationRefusedError("runtime state refused");
    const generation = await this.state.storage.get<bigint | null>("clock-alarm-generation");
    const mapped = await this.state.storage.get<AlarmMark>("clock-alarm-at");
    const platformAlarm = await this.state.storage.getAlarm();
    const scheduledAt = platformAlarm === null ? null : fromPlatform(platformAlarm);
    const mailbox = this.mailboxState();
    const active = mailbox.active;
    return {
      observedAt: clockNow(),
      connections: (this.state.getWebSockets?.() ?? []).map((socket) => {
        const { principalId, acknowledgedRevision, connectionVersion } =
          decodeSceneConnectionAttachment(socket.deserializeAttachment());
        return { principalId, acknowledgedRevision, connectionVersion };
      }),
      incarnation: {
        runtimeInstanceId: this.instanceId,
        startedAt: this.startedAt,
        initialization: this.initialization ?? null,
      },
      hydration: this.hydration ?? null,
      // The mark is written with each alarm it describes; with no alarm set it describes none.
      alarm: {
        generation: generation ?? null,
        scheduledAt,
        mapped: scheduledAt === null ? null : (mapped ?? null),
      },
      mailbox: {
        depth: mailbox.depth,
        oldestEntryAgeMs: mailbox.oldestEntryAgeMs,
        admission: mailbox.admission,
        active:
          active === null
            ? null
            : {
                kind: active.kind,
                commandId: active.commandId ?? null,
                enqueuedAt: active.enqueuedAt,
                startedAt: active.startedAt,
                deadlineAt: active.deadlineAt,
              },
      },
    };
  }

  async initialize(scope: RuntimeScope, context: TrustedExecutionContext) {
    // Before the block: an error thrown out of it resets the object.
    await this.seat.held();
    return this.state.blockConcurrencyWhile(() =>
      worldCommandRpc(this.logger, ownerLogIds(scope, context), () =>
        this.initializeShell(this.shell(scope), scope, context),
      ),
    );
  }
  async submitNoOp(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    input: Parameters<owners.SpaceDO["submitNoOp"]>[1],
    disposition: Parameters<owners.SpaceDO["submitNoOp"]>[2],
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
  ) {
    return tracedCommand(traceId, spanId, scope.worldId, input.commandId, async () => {
      await this.seat.held();
      // A refusal is a reply, not a throw: a throw out of blockConcurrencyWhile resets the object.
      return this.state.blockConcurrencyWhile(() =>
        worldCommandRpc(this.logger, ownerLogIds(scope, context, input.commandId), async () => {
          const shell = this.shell(scope);
          await this.initializeShell(shell, scope, context);
          return shell.submitNoOp(context, input, disposition);
        }),
      );
    });
  }
  private shell(scope: RuntimeScope) {
    return new owners.SpaceDO(this.options(scope));
  }
}
/** Where one actor's turn fiber is, for the Agents SDK's interrupted-work recovery. */
interface TurnFiberSnapshot {
  readonly pairedFixture?: true;
  readonly participant: ConversationParticipant;
  readonly scope: RuntimeScope;
  readonly actorId: string;
  readonly sessionId: string;
  readonly messageId: string;
}

const RECOVERY_KEY = "actor-agent-recovery";
const INBOX_KEY = "actor-agent-inbox";
const ACTIVATION_ADDRESS_KEY = "activation-address";
/** Prefix of the activation alarm keys, one per principal that armed this actor. */
const ACTIVATION_ALARM_KEY = "activation-alarm";
const DELIVERY_CURSOR_KEY = "delivery-cursor";
/** Decision: two seconds outlast a healthy hand-over, and bound a broken one's delay to about that. */
const HAND_OVER_RETRY_SECONDS = 2;

/** Why an activation arming runs, which decides how soon it plans the next check. */
export interface ActivationArming {
  /** A configuration changed: check within one second. */
  readonly initial?: boolean;
  /** The SDK callback consuming the current alarm: always replace it. */
  readonly fromCallback?: boolean;
  /** Admitted work may be interrupted: keep a recovery check one second out. */
  readonly forceRecovery?: boolean;
  /** Unread journal events may match a subscription: check within one second. */
  readonly prompt?: boolean;
}

/** Where one arming is: requested, inside the serialized arming section, or out of it again. */
export type ActivationArmingStep = "requested" | "started" | "settled";

function guestQuestions(input: string, eligible: boolean) {
  const question = eligible ? planQuestion(input) : undefined;
  const asksVote =
    eligible &&
    /\b(?:vote[ds]?|voting|ballot)\b/iu.test(input) &&
    /\b(?:how|why|what|which|will you|did you|are you|do you)\b/iu.test(input);
  const asksPrice = eligible && /\bwhy\b.*\b(?:price|prices|expensive|dear|cost)\b/iu.test(input);
  return { question, asksVote, asksPrice };
}

/**
 * The per-actor cognitive owner, on the pinned Agents SDK. It runs
 * each Caretaker message as a turn fiber checkpointed in PostgreSQL, streams its reply, and resumes
 * open turns after eviction: through the SDK's fiber recovery when its local storage survives, and
 * from PostgreSQL at the participant's next call when it does not. Local storage holds only the
 * runtime state, the inbox, recovery metadata and the SDK's fiber rows, all rebuildable.
 */
export class ActorAgentDO extends Agent<RuntimeEnvironment> implements ReplaceableOwner {
  protected readonly instanceId = `cloudflare:${crypto.randomUUID()}` as RuntimeInstanceId;
  async retireExpiredWorld() {
    await this.destroy();
  }
  private recovery: ActorAgentRecovery | undefined;
  private capabilityReconciliation: Promise<unknown> = Promise.resolve();
  private inbox: PerceptionInbox | undefined;
  private readonly recoveredFor = new Set<string>();
  #fibers: TurnFibers | undefined;
  #fixtureFibers: TurnFibers | undefined;
  #activationFibers: TurnFibers | undefined;
  #pilotActorId: string | undefined;

  private pilotKey(): string | undefined {
    // The pilot's key is a Vercel AI Gateway key: a world naming another gateway never uses it.
    const chosen = worldModelGateway(this.environment);
    return this.environment.PROVIDER_ENVIRONMENT === "staging" &&
      chosen.known &&
      chosen.name === "vercel"
      ? this.environment.RUBRIC_PILOT_GATEWAY_KEY?.trim() || undefined
      : undefined;
  }
  // A named actor owner serves one immutable timeline. Recovery also establishes its kind
  // from PostgreSQL before composing any model-backed responder.
  #providerTimeline: (Omit<RuntimeScope, "spaceId"> & { kind: "branch" | "live" }) | undefined;

  private modelBindings(): ActorModelKeys {
    return this.#providerTimeline?.kind === "live" ? this.environment : {};
  }

  private async selectModelBindings(
    scope: RuntimeScope,
    authorization: RuntimeAuthorizationContext,
    loadedKind?: unknown,
  ) {
    if (
      !this.pilotKey() &&
      !(
        "VERCEL_AI_GATEWAY_API_KEY" in this.environment ||
        "OPENROUTER_API_KEY" in this.environment ||
        "ANTHROPIC_API_KEY" in this.environment
      )
    )
      return;
    const known = this.#providerTimeline;
    if (known !== undefined) {
      if (
        known.tenantId !== scope.tenantId ||
        known.worldId !== scope.worldId ||
        known.timelineId !== scope.timelineId
      )
        throw new AuthorizationRefusedError("actor model scope mismatch");
      return;
    }
    const kind =
      loadedKind ??
      (await withActorCapabilityClient(this.environment, (client) =>
        withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
          const result = await client.query(
            "SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
            [scope.tenantId, scope.worldId, scope.timelineId],
          );
          return (result.rows[0] as { kind: string } | undefined)?.kind;
        }),
      ));
    if (kind !== "live" && kind !== "branch")
      throw new AuthorizationRefusedError("actor model timeline unavailable");
    if (kind === "live" && this.pilotKey()) {
      const policy = await withActorCapabilityClient(this.environment, (client) =>
        readActorCommandPolicy(client, authorization, scope),
      );
      this.#pilotActorId = policy?.actorId;
    }
    this.#providerTimeline = {
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
      kind,
    };
  }
  /** Trusted contexts by principal and persona: each member's grants bound only their own turns. */
  readonly #talkContexts = new TalkContexts();
  /** Per session, the turn whose model steps share one `scene.reference` decision (issue 1754). */
  readonly #sceneReferences = new SceneReferenceTurns(async (operation) =>
    this.stores()(operation),
  );
  /** Each member's read of the world's actor-command declaration (issue 359), by world and principal. */
  readonly #actorCommands = new Map<string, Promise<ActorCommandPolicy | undefined>>();
  /** Each member's read of the world's crisis-referral policy (issue 268), by world and principal. */
  readonly #crisisReferralWorlds = new Map<
    string,
    Promise<CrisisReferralWorldPolicy | undefined>
  >();
  /** Set once a bound but invalid `CRISIS_REFERRAL_CONFIG` has been logged. */
  #crisisReferralConfigWarned = false;

  #seat: OwnerSeat | undefined;
  /** Whether this object still is its actor's owner, and how far it is from the database. */
  protected get seat(): OwnerSeat {
    this.#seat ??= new OwnerSeat({
      kind: "actor-agent",
      name: this.objectState.id.name,
      storage: this.objectState.storage,
      connect: (work) => runtimeConnection(this.environment)(work),
      metrics: () => analyticsEngineMetrics(this.environment.METRICS),
      logger: () => runtimeLogger(this.environment),
      beside: (work) => keepWork(this.objectState, outsidePlaySession(work)),
      measures: () => this.measuresItself(),
      colo: () => this.dataCenter(),
      roundTrip: (client) => this.roundTrip(client),
      passOn: (_scope, seat) => this.passOn(seat),
    });
    return this.#seat;
  }
  protected measuresItself(): boolean {
    return measuresOwners(this.environment);
  }
  protected dataCenter(): Promise<string> {
    return observePlacement();
  }
  protected roundTrip(client?: PostgreSqlClient): Promise<number> {
    if (client) return databaseRoundTrip(client);
    return runtimeConnection(this.environment)((client) => databaseRoundTrip(client));
  }
  async measureOwner(scope: RuntimeScope, context: TrustedExecutionContext) {
    assertWorldCommandContext(context, scope, OPERATE_GRANT);
    await this.seat.held();
    return this.seat.measure();
  }

  /**
   * Gives this actor to the new owner in `next` (issue 2072). An owner with a turn under way stays,
   * one still being accepted included (`enter`): its new owner would start the turn's model call over,
   * and the person it talks with would lose their stream. The schedule set first finishes the
   * hand-over should this object die in the middle of it.
   */
  async handOver(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    from: string | null,
    next: string,
    measurement: OwnerMeasurement,
  ): Promise<"replaced" | "busy"> {
    assertWorldCommandContext(context, scope, OPERATE_GRANT);
    await this.seat.held();
    if (this.seat.seat !== from || this.runningTurns() > 0) return "busy";
    const to = moveTo(scope, context, next, measurement);
    await this.schedule(HAND_OVER_RETRY_SECONDS, "finishHandOver", {}, { idempotent: true });
    return this.seat.give(
      scope,
      to,
      async (placements, authorization) => {
        const placed = await placements.find(authorization, scope, this.seat.route ?? "");
        if (placed?.subjectId == null) throw new Error("actor owner placement unavailable");
        await placements.replace(authorization, this.seat.owner(scope, placed.subjectId), to);
      },
      { ready: () => this.runningTurns() === 0 },
    );
  }
  private runningTurns(): number {
    return (this.#fibers?.active ?? 0) + (this.#activationFibers?.active ?? 0);
  }

  /** SDK scheduler callback: asks whether the seat was given, and passes on what is still here. */
  async finishHandOver(): Promise<void> {
    if (!(await this.handedOn()) || this.seat.retired) return;
    await this.schedule(HAND_OVER_RETRY_SECONDS, "finishHandOver", {}, { idempotent: true });
  }
  private async handedOn(): Promise<boolean> {
    const leave = await this.entered();
    leave?.();
    return leave === undefined;
  }
  /** `enter`, or undefined once this object has given its actor away. */
  private async entered(): Promise<(() => void) | undefined> {
    try {
      return await this.seat.enter();
    } catch (error) {
      if (error instanceof OwnerMovedError) return undefined;
      throw error;
    }
  }
  /** `work` that may start a turn, or runs one: this actor isn't given away before it ends. */
  private async acting<T>(work: () => Promise<T>): Promise<T> {
    const leave = await this.seat.enter();
    try {
      return await work();
    } finally {
      leave();
    }
  }

  /** What only this object holds: each member's wakes with their place in the journal, and the inbox. */
  private async passOn(seat: string): Promise<void> {
    const { storage } = this.objectState;
    const armed = (await this.listSchedules()).filter(
      ({ callback }) => callback === "runScheduledActivations",
    );
    const wakes = await Promise.all(
      armed.map(async ({ payload }) => {
        const { wakeAt: _wakeAt, ...address } = payload as ActivationAddress & { wakeAt?: number };
        const key = `${DELIVERY_CURSOR_KEY}:${address.participant.principalId}`;
        return { address, cursor: (await storage.get<string | null>(key)) ?? null };
      }),
    );
    const next = durableObject(
      this.environment,
      this.environment.ACTOR_AGENT_DO,
      ownerObjectName(this.seat.route ?? "", seat),
    );
    if (next.takeOver === undefined) throw new Error("actor owner hand-over unavailable");
    await next.takeOver({
      hinted: await storage.get<ActivationAddress>(ACTIVATION_ADDRESS_KEY),
      wakes,
      inbox: (await storage.get<string[]>(INBOX_KEY)) ?? [],
      capabilityRevision: (await this.loadRecovery()).capabilityRevision,
    });
    for (const { id } of armed) await this.cancelSchedule(id);
  }

  /** The new owner's first work: what `passOn` sends, armed here as each member's own arming would. */
  async takeOver(held: {
    readonly hinted: ActivationAddress | undefined;
    readonly wakes: readonly {
      readonly address: ActivationAddress;
      readonly cursor: string | null;
    }[];
    readonly inbox: readonly string[];
    readonly capabilityRevision: number;
  }): Promise<void> {
    await this.seat.held();
    const { storage } = this.objectState;
    if (held.inbox.length > 0 && this.inbox === undefined && !(await storage.get(INBOX_KEY)))
      await storage.put(INBOX_KEY, held.inbox);
    if (held.hinted !== undefined && (await storage.get(ACTIVATION_ADDRESS_KEY)) === undefined)
      await storage.put(ACTIVATION_ADDRESS_KEY, held.hinted);
    await this.reconcileCapabilities(held.capabilityRevision);
    for (const { address, cursor } of held.wakes) {
      const key = `${DELIVERY_CURSOR_KEY}:${address.participant.principalId}`;
      if (cursor !== null && (await storage.get(key)) === undefined) await storage.put(key, cursor);
      await this.armActivations(address, { initial: true, prompt: true });
    }
  }

  #arming: Promise<unknown> = Promise.resolve();
  /** Journal hints this incarnation received; a callback compares it across its scan. */
  #journalHints = 0;

  /** The SDK's `ctx` and `env`, typed by this module's portable declarations. */
  protected get objectState(): DurableObjectState {
    return (this as unknown as { readonly ctx: DurableObjectState }).ctx;
  }
  private get environment(): RuntimeEnvironment {
    return (this as unknown as { readonly env: RuntimeEnvironment }).env;
  }

  private get local(): RuntimeLocalStorage {
    return {
      read: () => this.objectState.storage.get<RuntimeLocalState>("runtime-local-state"),
      replace: (value) => this.objectState.storage.put("runtime-local-state", value),
    };
  }

  private shell(scope: RuntimeScope, subjectId: SubjectId, loaded?: CanonicalRuntimeStateSource) {
    const { route } = this.seat;
    if (route === undefined) throw new Error("named runtime route required");
    const dependencies = composeRuntime(this.environment);
    return new owners.ActorAgentDO({
      scope,
      routeName: route,
      runtimeInstanceId: this.instanceId,
      storage: this.local,
      canonical: loaded ?? dependencies.canonical,
      subjectId,
    });
  }

  async initialize(scope: RuntimeScope, context: TrustedExecutionContext, subjectId: SubjectId) {
    return this.initializeActor(scope, context, subjectId);
  }

  private async initializeActor(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    subjectId: SubjectId,
    loaded?: CanonicalRuntimeStateSource,
  ) {
    // Before the block: an error thrown out of it resets the object.
    await this.seat.held();
    return this.objectState.blockConcurrencyWhile(async () => {
      const result = await this.shell(scope, subjectId, loaded).initialize(context);
      await this.loadRecovery();
      return result;
    });
  }

  async validateRequestEpochs(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    subjectId: SubjectId,
    epochs: RuntimeEpochs,
  ) {
    await this.seat.held();
    return this.objectState.blockConcurrencyWhile(async () => {
      const shell = this.shell(scope, subjectId);
      await shell.initialize(context);
      shell.validateRequestEpochs(epochs);
    });
  }

  async moderationShadowReport(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
  ) {
    assertWorldCommandContext(context, scope);
    if (!context.privacyCeiling.allowedCategories.includes("conversation"))
      throw new AuthorizationRefusedError("moderation report refused");
    await this.ready(scope, context, actorId);
    return withWakeTriageClient(this.environment, (client) =>
      new PostgreSqlModerationShadow(client).report(participant, scope as BrowserScope, actorId),
    );
  }
  private decisionRecorder(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    privacyClass: "conversation" | "prompt" | "private_cognition",
    client?: PostgreSqlClient,
  ): DecisionRecorder {
    return async (request, outcome, artifactId) => {
      const write = async (connection: PostgreSqlClient) => {
        // As for Talk prompt writes, cognition authority is local to the actor's artifact.
        const authorization =
          privacyClass === "conversation"
            ? participant
            : {
                ...participant,
                privacyCeiling: {
                  ...participant.privacyCeiling,
                  allowedCategories: [
                    ...new Set([
                      ...participant.privacyCeiling.allowedCategories,
                      "private_cognition" as const,
                    ]),
                  ],
                },
              };
        await storeDecisionEvidence(
          connection,
          await composePrivateArtifactStore(this.environment, connection),
          authorization,
          fiber.scope,
          fiber.sessionId,
          privacyClass,
          request,
          outcome,
          artifactId,
          undefined,
          fiber.runId ?? undefined,
        );
      };
      if (client) await write(client);
      else await withWakeTriageClient(this.environment, write);
    };
  }

  private shadowAccounting() {
    return shadowAccountingConnection(runtimeConnection(this.environment), (work) =>
      keepWork(this.objectState, work),
    );
  }

  protected moderationDecider(
    policy: ModerationShadowPolicy,
    fiber: TurnFiber,
    recordDecision: DecisionRecorder,
  ): ShadowDecider | undefined {
    return privateDecision(
      moderationShadowDecider(
        this.modelBindings(),
        policy,
        fiber,
        this.shadowAccounting(),
        undefined,
        recordDecision,
      ),
      runtimeConnection(this.environment),
      fiber.scope,
      fiber,
    );
  }
  /**
   * The `scene.reference` decider for a talk turn's `message` (issue 1754), asking `admit` before
   * its call; none without the world gateway's key.
   */
  protected sceneReferenceDecider(
    scope: BrowserScope,
    participant: ConversationSessionParticipant,
    actorId: string,
    admit: () => Promise<AdmissionAnswer>,
    _message: string,
  ): ShadowDecider | undefined {
    return sceneReferenceDecider(
      this.modelBindings(),
      scope,
      { actorId, principalId: participant.principalId, personaId: participant.personaId },
      this.shadowAccounting(),
      admit,
    );
  }

  /**
   * The `scene.reference` decision for a talk turn's digest. A provider refusal of its
   * principal-attributed call opens the owning turn's `provider_block` case, as every shadow's does.
   */
  private sceneReferrer(
    scope: BrowserScope,
    participant: ConversationSessionParticipant,
    actorId: string,
    message: string,
    admit: () => Promise<AdmissionAnswer>,
    turn: { readonly participant: ConversationParticipant; readonly fiber: TurnFiber },
  ): SceneReferrer | undefined {
    const decider = this.refusalCases(
      this.sceneReferenceDecider(scope, participant, actorId, admit, message),
      turn.participant,
      turn.fiber,
      null,
    );
    return decider === undefined ? undefined : sceneReferrer(decider);
  }

  /** Before a model step: the turn its `scene.reference` decision belongs to (issue 1754). */
  private rememberSceneReference(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    input: string,
  ): void {
    // Its own `scene_reference` usage admission and reservation (`docs/protocols/usage.md`), so
    // the reply step's admission sees it: a refusal makes no call. A preview's allowance is for the
    // actor's own route, so the decision never draws on it. A research turn's cost cap bounds it.
    this.#sceneReferences.remember(
      participant,
      fiber,
      input,
      async () => {
        const answer = await this.admit(
          participant,
          fiber,
          "model_call",
          SCENE_REFERENCE_MODEL,
          "scene_reference",
        );
        return answer.admitted && answer.reservePreviewRoute !== undefined
          ? { admitted: false, cause: "preview_model_budget_exhausted" }
          : answer;
      },
      this.research()?.policy.maxCostMicrousd,
    );
  }

  /** Judges what a model phrased for a turn's reply (issue 1987), on the turn's own gateway key. */
  protected replyJudgeDecider(
    fiber: TurnFiber,
    bindings: ModelGatewayEnvironment = this.modelBindings(),
  ): ShadowDecider | undefined {
    return turnDecider(bindings, "reply-judge", REPLY_JUDGE, fiber, this.shadowAccounting());
  }

  /**
   * The live crisis-referral judge's decider (issue 268). Not usage-admitted: a spent budget, a
   * restricted world or a refusing hook must never suppress a referral. Each call is counted as
   * `crisis-referral`, and the policy's per-call ceiling bounds its cost.
   */
  protected crisisReferralDecider(
    policy: CrisisReferralPolicy,
    fiber: TurnFiber,
    recordDecision: DecisionRecorder,
  ): ShadowDecider | undefined {
    return privateDecision(
      moderationShadowDecider(
        this.modelBindings(),
        policy,
        fiber,
        this.shadowAccounting(),
        undefined,
        recordDecision,
        "crisis-referral",
      ),
      runtimeConnection(this.environment),
      fiber.scope,
      fiber,
    );
  }
  protected actorReplyDecider(
    policy: ModerationShadowPolicy,
    fiber: TurnFiber,
    recordDecision: DecisionRecorder,
  ): ShadowDecider | undefined {
    return privateDecision(
      moderationShadowDecider(
        this.modelBindings(),
        policy,
        fiber,
        this.shadowAccounting(),
        undefined,
        recordDecision,
      ),
      runtimeConnection(this.environment),
      fiber.scope,
      fiber,
    );
  }
  /**
   * Contentless telemetry: one structured log line per judged reply, never its text, and its
   * durable record (0087), whose commit is the judging model call's usage event (issue 329).
   */
  protected async recordActorReply(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    record: ActorReplyShadowRecord,
  ): Promise<void> {
    console.log(JSON.stringify({ event: "actor-reply-shadow", ...record }));
    // Observed before the store, so a failed write never loses the judgement's telemetry; a reply
    // is judged once, never retried.
    this.observeModeration(fiber.principalId, { source: "reply", record });
    await withWakeTriageClient(this.environment, (client) =>
      new PostgreSqlActorReplyShadow(client).record(participant, fiber, record),
    );
  }
  /** Telemetry for a recorded judgement (issue 270), behind `waitUntil`: the turn never awaits it. */
  private observeModeration(principalId: string, judgement: ModerationJudgement): void {
    const waitUntil = (work: Promise<unknown>) => keepWork(this.objectState, work);
    waitUntil(
      emitModerationJudgement({
        judgement,
        principalId,
        pseudonymKey: this.environment.TELEMETRY_PSEUDONYM_KEY,
        sink: otlpTelemetrySink(this.environment, waitUntil),
        metrics: analyticsEngineMetrics(this.environment.METRICS),
      }),
    );
  }
  private scriptedAnswer(prompt: string): string | undefined {
    try {
      const header = JSON.parse(prompt.split("\n", 1)[0]!) as { authoredAnswer?: unknown };
      return typeof header.authoredAnswer === "string" ? header.authoredAnswer : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The author's lines a character's stances have it say: its own act in the world, which records what
   * it said beside what it believes. No model is asked. The plain line stands in where the act is refused.
   * In a referral turn the referral is the reply, so the character hears the message and says nothing:
   * the journal never holds a line the player did not get.
   */
  private async stanceResponse(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    heard: NonNullable<ReturnType<typeof stancesInPrompt>>,
    referral: string | undefined,
  ): Promise<NonNullable<Awaited<ReturnType<NonNullable<TurnFiberHost["authoredResponse"]>>>>> {
    const { scope, actorId, principalId, personaId, sessionId, messageId } = fiber;
    const name = await runtimeRouteName("space", scope);
    const speaker = { principalId, personaId };
    const lines = await callWorldOwner(async () => {
      const owner = ownerObject(this.environment, this.environment.SPACE_DO, name);
      if (owner.answerByStance === undefined) throw new Error("stance owner required");
      const silent = referral !== undefined;
      return owner.answerByStance(scope, { actorId, speaker, heard, sessionId, messageId, silent });
    });
    const usage = { inputTokens: 0, outputTokens: 0, costMicrousd: 0, calls: 0 };
    if (referral !== undefined) return { text: referral, usage };
    const text = lines ?? (await this.unansweredLine(participant, fiber));
    return {
      text,
      sources: authoredSources(text, actorId),
      usage,
    };
  }

  /** What a resident holds against the visitor speaking aloud to it; nothing in any other turn. */
  private async talkRegard(
    participant: ConversationSessionParticipant,
    aloud: boolean,
    scope: BrowserScope,
    actorId: string,
  ) {
    const context = this.#talkContexts.get(participant);
    if (!aloud || context === undefined || this.#talkPolicies.get(context)?.deeds === false)
      return undefined;
    return withActorCapabilityClient(this.environment, (client) =>
      readTalkRegard(client, context, scope as RuntimeScope, actorId),
    );
  }

  /** What a resident says with no other answer: what it holds against them, else the plain line. */
  private async unansweredLine(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    referred = false,
  ): Promise<string> {
    const { scope, actorId } = fiber;
    const regard = referred
      ? undefined
      : await this.talkRegard(participant, spokenTurn(fiber), scope, actorId);
    if (regard !== undefined && regard.kind !== "clear") return regard.line;
    const context = this.#talkContexts.get(participant);
    const policies = context && this.#talkPolicies.get(context);
    if (policies) return policies.plainLine;
    return withActorCapabilityClient(this.environment, (client) =>
      readPlainLine(client, participant, scope, actorId),
    );
  }

  /** Whether a turn's answer is its author's own, which no model wrote and none need judge. */
  private isAuthored(prompt: string): boolean {
    return this.scriptedAnswer(prompt) !== undefined || stancesInPrompt(prompt) !== undefined;
  }

  /** Judges a committed reply beside the turn; the platform keeps the object alive for it. */
  private judgeActorReply(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    reply: string,
    prompt?: string,
  ): void {
    if (prompt !== undefined && this.isAuthored(prompt)) return;
    let policy: ModerationShadowPolicy | undefined;
    try {
      policy = actorReplyShadowPolicy(this.environment.ACTOR_REPLY_SHADOW_CONFIG);
    } catch {
      console.warn(JSON.stringify({ event: "actor-reply-shadow-config-invalid" }));
      return;
    }
    if (policy === undefined) return;
    const judgingPolicy = policy;
    keepWork(
      this.objectState,
      (prompt === undefined
        ? this.stores()((store) => store.turnInput(participant, fiber)).then(
            (input) => input.prompt,
          )
        : Promise.resolve(prompt)
      )
        .then(async (capturedPrompt) => {
          if (this.isAuthored(capturedPrompt)) return;
          await shadowActorReply(
            fiber,
            reply,
            judgingPolicy,
            this.admittedShadow(
              participant,
              fiber,
              "actor_reply_shadow",
              this.actorReplyDecider(
                judgingPolicy,
                fiber,
                this.decisionRecorder(participant, fiber, "conversation"),
              ),
              judgingPolicy.policyVersion,
            ),
            (record) => this.recordActorReply(participant, fiber, record),
          );
        })
        .catch(() => {
          console.warn(
            JSON.stringify({
              event: "actor-reply-shadow-failed",
              actorId: fiber.actorId,
              sessionId: fiber.sessionId,
              messageId: fiber.messageId,
            }),
          );
        }),
    );
  }

  async wakeTriageReport(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
  ) {
    assertWorldCommandContext(context, scope);
    if (!context.privacyCeiling.allowedCategories.includes("operator_evidence"))
      throw new AuthorizationRefusedError("triage report refused");
    await this.ready(scope, context, actorId);
    return withWakeTriageClient(this.environment, (client) =>
      new PostgreSqlWakeTriage(client).report(participant, scope as BrowserScope),
    );
  }
  protected triageAdapter(): DecisionAdapter | undefined {
    return undefined;
  }
  private triageDecider(
    policy: WakeTriagePolicy,
    fiber: TurnFiber,
    recordDecision: DecisionRecorder,
  ): ShadowDecider | undefined {
    return privateDecision(
      this.createTriageDecider(policy, fiber, recordDecision),
      runtimeConnection(this.environment),
      fiber.scope,
      fiber,
    );
  }

  protected createTriageDecider(
    policy: WakeTriagePolicy,
    fiber: TurnFiber,
    recordDecision: DecisionRecorder,
  ): ShadowDecider | undefined {
    return wakeTriageDecider(
      this.modelBindings(),
      policy,
      fiber,
      this.shadowAccounting(),
      this.triageAdapter(),
      recordDecision,
    );
  }

  async configureActivation(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
    configuration: ActivationConfiguration | undefined,
    policy: ActivationPolicy,
  ): Promise<ActivationInspection> {
    assertWorldCommandContext(context, scope);
    // A policy-only request (issue 323) skips the conversation check a configuration carries, and
    // its revocations apply to every member: only an operator may make one.
    // The refusal is an activation message: RPC keeps messages, not error prototypes.
    if (configuration === undefined && !context.grants.map(String).includes(OPERATE_GRANT))
      throw new Error("activation operator required");
    await this.ready(scope, context, actorId);
    const address = { scope: scope as ActivationAddress["scope"], participant, actorId };
    const result = await withActivations(this.environment, (store) =>
      store.configure(address, configuration, policy),
    );
    await this.armActivations(address, { initial: true });
    return result;
  }

  async inspectActivations(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
  ): Promise<ActivationInspection> {
    await this.ready(scope, context, actorId);
    const address = { scope: scope as ActivationAddress["scope"], participant, actorId };
    // Only an operator sees the actor's internal grants (issue 323), with its canonical revocations.
    const memberGrants = context.grants.map(String);
    if (!memberGrants.includes(OPERATE_GRANT))
      return withActivations(this.environment, (store) => store.inspect(address));
    const [inspection, canonical] = await withActivations(this.environment, async (store) => [
      await store.inspect(address),
      await store.capabilityPolicyOf({
        ...address,
        participant: { ...worldAuthorization(context), personaId: participant.personaId },
      }),
    ]);
    const revoked = new Set(canonical?.revoked ?? []);
    const actorCommands = await this.actorCommands(context, scope);
    const grants: InternalGrantView[] = CAPABILITY_REGISTRY.grantsFor(
      memberGrants,
      actorCommands,
      actorId,
    ).grants.map((grant) => ({
      capability: grant.capability,
      effect: CAPABILITY_REGISTRY.get(grant.capability)?.effect ?? "read",
      callsPerTurn: grant.callsPerTurn,
      ...(grant.commandTypes === undefined ? {} : { commandTypes: grant.commandTypes }),
      revoked: revoked.has(grant.capability),
    }));
    // The policy and its budget read under the caller's row security: when another member owns
    // the actor's policy, they are this caller's defaults, not the actor's, and its configure would
    // be refused. Without a policy, this caller's configure creates one it owns.
    return { ...inspection, grants, policyOwned: canonical?.owned ?? true };
  }

  async wakeActivation(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
    wake: ActivationWake,
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
  ): Promise<ActorActivation> {
    return withTrace({ traceId, spanId }, () =>
      this.acting(async () => {
        assertWorldCommandContext(context, scope);
        await this.ready(scope, context, actorId);
        this.#talkContexts.set(participant, context);
        const address = { scope: scope as ActivationAddress["scope"], participant, actorId };
        // Persist a fallback before admitting canonical work, including unscheduled operator wakes. It
        // is this principal's own alarm, so a wake refused for a policy it cannot see changes no other.
        await this.armActivations(address, { forceRecovery: true });
        return this.admitActivation(address, wake);
      }),
    );
  }

  private async admitActivation(
    address: ActivationAddress,
    wake: ActivationWake,
  ): Promise<ActorActivation> {
    const admitted = await withActivations(this.environment, (store) => store.admit(address, wake));
    if (admitted.status !== "pending") return admitted;
    return this.runActivation(address, admitted);
  }

  private async runActivation(
    address: ActivationAddress,
    admitted: ActorActivation,
  ): Promise<ActorActivation> {
    try {
      await this.selectModelBindings(address.scope, address.participant);
      const result = await this.fibers(address.scope, address.actorId, false, true)
        .talk(
          address.participant,
          {
            scope: address.scope,
            sessionId: admitted.sessionId,
            messageId: admitted.messageId,
            text: admitted.input,
          },
          () => undefined,
          false,
        )
        .catch((error: unknown) => {
          // A muted actor or conversation starts no turn: the wake settles with that refusal. A
          // read-only or paused world (0085) starts none either, but the wake is held, not lost.
          // A sanctioned principal's wake (issue 270) settles when suspended and is held while
          // rate limited; a wake never delivers a warning, so it is never refused as warned.
          if (
            error instanceof ConversationRefusedError &&
            (error.code === "conversation_muted" ||
              error.code === "world_mode_refused" ||
              error.code === "principal_suspended" ||
              error.code === "principal_rate_limited")
          )
            return { refused: error.code, receipt: undefined };
          throw error;
        });
      // A durable approval/tool wait is unfinished work; its alarm must retain admission. So is a
      // wake a world mode holds: it stays pending and runs at the first alarm once the mode allows.
      if (
        result.receipt === undefined &&
        (result.refused === "conversation_busy" ||
          result.refused === "world_mode_refused" ||
          result.refused === "principal_rate_limited")
      )
        return admitted;
      if (result.receipt !== undefined && admitted.delivery !== undefined)
        await withActivations(this.environment, (store) =>
          store.deliver(address, admitted.activationId),
        );
      await withActivations(this.environment, (store) =>
        store.settle(
          address,
          admitted.activationId,
          result.receipt === undefined ? result.refused : "completed",
        ),
      );
      return {
        ...admitted,
        status: "completed",
        outcome: result.receipt === undefined ? result.refused : "completed",
      };
    } catch (error) {
      if (!(error instanceof ActivationGateBlockedError)) throw error;
      const state = await withActivations(this.environment, (store) => store.inspect(address));
      return (
        state.activations.find((a) => a.causalRoot === admitted.causalRoot) ?? {
          ...admitted,
          status: error.status,
          outcome: "policy_denied",
        }
      );
    }
  }

  /**
   * A world commit wrote an event that one of this actor's enabled subscriptions or thresholds
   * names (`activationHintNotifier`). Plans a prompt check of the journal instead of the quiet
   * poll, for the address its last arming stored. Hints coalesce into that principal's alarm.
   */
  async hintActivations(): Promise<void> {
    await this.seat.held();
    const address = await this.objectState.storage.get<ActivationAddress>(ACTIVATION_ADDRESS_KEY);
    if (address === undefined) return;
    this.#journalHints += 1;
    await this.armActivations(address, { prompt: true });
  }

  /** SDK scheduler callback: bounded journal scan and due configurations, ordered by priority. */
  runScheduledActivations(address: ActivationAddress): Promise<void> {
    return withTrace({ traceId: freshTraceId() }, async () => {
      const leave = await this.entered();
      if (leave !== undefined) {
        // This may be all that ever reaches an actor configured before it measured itself.
        this.seat.watch(address.scope, address.actorId);
        return this.scheduledActivations(address).finally(leave);
      }
      // An arming that was under way during the hand-over: the wake is the new owner's.
      const next = ownerObject(
        this.environment,
        this.environment.ACTOR_AGENT_DO,
        this.seat.route ?? "",
      );
      await next.takeOver?.({
        hinted: undefined,
        wakes: [{ address, cursor: null }],
        inbox: [],
        capabilityRevision: 0,
      });
    });
  }

  private async scheduledActivations(address: ActivationAddress): Promise<void> {
    // A hint from here on may name an event the scan below has already passed, or not yet reached.
    const hints = this.#journalHints;
    let more = false;
    let limited = 0;
    // The current one-shot is being consumed. Persist its successor before any turn can abort
    // this incarnation; a finally block cannot create the only recovery alarm after owner loss.
    const inspection = await this.armActivations(address, {
      fromCallback: true,
      forceRecovery: true,
    });
    try {
      const cursorKey = `${DELIVERY_CURSOR_KEY}:${address.participant.principalId}`;
      const cursor = await this.objectState.storage.get<string | null>(cursorKey);
      const nextCursor = await withGovernedDelivery(this.environment, (store) =>
        store.resumePending(address, cursor ?? null),
      );
      await this.objectState.storage.put(cursorKey, nextCursor);
      for (const deferred of inspection.activations.filter((a) => a.status === "deferred")) {
        try {
          await this.admitActivation(address, {
            configurationId: deferred.configurationId,
            causalRoot: deferred.causalRoot,
            reason: deferred.reason,
            evidence: deferred.evidence,
          });
        } catch {
          /* Other due configurations still get their opportunity. */
        }
      }
      for (const pending of inspection.activations.filter((a) => a.status === "pending")) {
        try {
          await this.runActivation(address, pending);
        } catch {
          /* PostgreSQL checkpoints retain interrupted work. */
        }
      }
      // No configuration means no policy this principal can see, and so no journal cursor.
      const page =
        inspection.configurations.length === 0
          ? { events: [], more: false }
          : await withActivations(this.environment, (store) => store.events(address));
      if (inspection.configurations.length > 0) this.activationEventsRead(page);
      more = page.more;
      events: for (const event of page.events) {
        for (const configuration of inspection.configurations
          .filter((c) => c.enabled && c.eventType === event.eventType)
          .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))) {
          if (configuration.kind !== "subscription" && configuration.kind !== "threshold") continue;
          // A threshold is the actor's own: another actor's crossing, or one in another space, is not.
          // One that names a need matches only a crossing of that need.
          if (
            configuration.kind === "threshold" &&
            (!event.own || (configuration.need !== undefined && configuration.need !== event.need))
          )
            continue;
          try {
            await this.admitActivation(address, {
              configurationId: configuration.id,
              causalRoot: event.causalRoot,
              evidence: `journal:${event.eventId}`,
              reason:
                configuration.kind === "subscription"
                  ? {
                      kind: "subscription",
                      subscriptionId: configuration.id,
                      eventId: event.eventId,
                    }
                  : { kind: "threshold", conditionId: configuration.id },
            });
          } catch (error) {
            if (!isWakeLimit(error)) throw error;
            // Unacknowledged, the event is read again once the period renews.
            limited += 1;
            break events;
          }
        }
        await withActivations(this.environment, (store) =>
          store.acknowledgeEvent(address, event.eventId),
        );
      }
      // Issue 484: the actor's own perceptions after its perception cursor. One the actor missed
      // (detail `none`) wakes nothing; the causal root is the perception, so a perception read
      // again, or matched by a second configuration, is the one activation.
      const perceived =
        inspection.configurations.length === 0 || limited > 0
          ? { perceptions: [], more: false }
          : await withActivations(this.environment, (store) => store.perceptions(address));
      more ||= perceived.more;
      perceptions: for (const perception of perceived.perceptions) {
        if (perception.detailLevel !== "none")
          for (const configuration of inspection.configurations
            .filter(
              (c) =>
                c.enabled &&
                c.kind === "perception" &&
                (c.eventType === undefined || c.eventType === perception.eventType),
            )
            .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))) {
            try {
              await this.admitActivation(address, {
                configurationId: configuration.id,
                causalRoot: perception.perceptionId,
                evidence: `perception:${perception.perceptionId}`,
                reason: { kind: "perception", perceptionId: perception.perceptionId },
              });
            } catch (error) {
              if (!isWakeLimit(error)) throw error;
              limited += 1;
              break perceptions;
            }
          }
        await withActivations(this.environment, (store) =>
          store.acknowledgePerception(address, perception.sequence),
        );
      }
      for (const configuration of inspection.configurations
        .filter((c) => c.enabled && c.nextWakeAt !== null && c.nextWakeAt <= clockNow())
        .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))) {
        if (configuration.kind !== "heartbeat" && configuration.kind !== "scheduled_intention")
          continue;
        try {
          await this.admitActivation(address, {
            configurationId: configuration.id,
            causalRoot: `schedule:${configuration.id}:${configuration.nextWakeAt}`,
            evidence: `due:${configuration.nextWakeAt}`,
            reason:
              configuration.kind === "heartbeat"
                ? { kind: "heartbeat", heartbeatId: configuration.id }
                : { kind: "scheduled_intention", scheduleId: configuration.id },
          });
        } catch (error) {
          if (!isWakeLimit(error)) throw error;
          limited += 1;
        }
      }
    } finally {
      if (limited > 0)
        console.warn(
          JSON.stringify({
            event: "activation_limit_reached",
            actorId: address.actorId,
            principalId: address.participant.principalId,
            refused: limited,
          }),
        );
      await this.armActivations(address, {
        fromCallback: true,
        prompt: more || this.#journalHints !== hints,
      });
    }
  }

  /**
   * Plans the principal's activation alarm from an inspection read inside this incarnation's
   * single arming section, and answers that inspection. Configure, wake and the callback run
   * concurrently between PostgreSQL round trips: a callback planning from an inspection taken
   * before a configuration committed would cancel the alarm that configuration relied on, and its
   * wake would wait for the next quiet poll, or forever with none. Every change commits before its
   * own arming, so the last arming always reads it. An arming that shows the actor's
   * configurations stores its address for journal hints.
   */
  private armActivations(
    address: ActivationAddress,
    arming: ActivationArming,
  ): Promise<ActivationInspection> {
    this.activationArmingStep(arming, "requested");
    const armed = this.#arming.then(async () => {
      this.activationArmingStep(arming, "started");
      try {
        const inspection = await withActivations(this.environment, (store) =>
          store.inspect(address),
        );
        if (inspection.configurations.length > 0)
          await this.objectState.storage.put(ACTIVATION_ADDRESS_KEY, address);
        await this.activationPlanning(arming);
        const delayed = await withGovernedDelivery(this.environment, (store) =>
          store.pending(address),
        );
        await this.planActivationAlarm(address, inspection, arming, delayed);
        return inspection;
      } finally {
        this.activationArmingStep(arming, "settled");
      }
    });
    this.#arming = armed.catch(() => undefined);
    return armed;
  }

  /**
   * Called as an arming is requested, as it enters the arming section and as it leaves it.
   * Production does nothing. The native test owner counts the steps: an arming requested but not
   * started waits for the section, and one started but not settled is inside it.
   */
  protected activationArmingStep(_arming: ActivationArming, _step: ActivationArmingStep): void {}

  /**
   * Called with each journal page a check reads. Production does nothing. The native test owner
   * records each page's size, so a test sees the page the runtime read, not the one it asked for.
   */
  protected activationEventsRead(_page: {
    readonly events: readonly unknown[];
    readonly more: boolean;
  }): void {}

  /**
   * Called inside the arming section, after its inspection is read and before it plans. Production
   * does nothing more. The native test owner holds a callback's arming here to order a
   * configuration's commit between the two.
   */
  protected async activationPlanning(_arming: ActivationArming): Promise<void> {}

  private async planActivationAlarm(
    address: ActivationAddress,
    inspection: ActivationInspection,
    {
      initial = false,
      fromCallback = false,
      forceRecovery = false,
      prompt = false,
    }: ActivationArming,
    delayed: boolean,
  ): Promise<void> {
    // Each principal's arming plans only that principal's alarm: activation policies are private
    // to their principal, so another principal's arming reads none of them and must not cancel or
    // replace the wakes they need.
    const key = `${ACTIVATION_ALARM_KEY}:${address.participant.principalId}`;
    const stored = await this.objectState.storage.get<{ id: string; at: number }>(key);
    // Decision: unfinished turns retry after one second so an owner loss does not strand their
    // receipts behind quiet polling. A journal hint, a full page of unread events or an event
    // whose transaction had not settled checks again after one second too. Quiet subscription
    // checks remain one minute apart; model retries still require a budget reservation at the
    // model boundary.
    // A perception configuration polls with or without an event type: unscoped, it matches every
    // perception, and its wake has no other alarm.
    const poll = inspection.configurations.some(
      (c) => c.enabled && (c.eventType !== undefined || c.kind === "perception"),
    );
    const pending = forceRecovery || inspection.activations.some((a) => a.status === "pending");
    const blocked = new Set(
      inspection.activations.filter((a) => a.status === "deferred").map((a) => a.causalRoot),
    );
    const renews = inspection.activations.some(
      (a) => a.status === "deferred" && a.outcome === "budget_exhausted",
    );
    const full = inspection.period.wakes >= inspection.period.wakeLimit;
    const times = inspection.configurations
      .filter(
        (c) =>
          c.enabled && c.nextWakeAt !== null && !blocked.has(`schedule:${c.id}:${c.nextWakeAt}`),
      )
      .map((c) => c.nextWakeAt as number);
    const next = times.length ? Math.min(...times) : null;
    // With the period's wakes spent and nothing pending, no wake is admitted before it renews.
    const spent = full && !pending;
    const floor = spent ? inspection.period.endsAt : 0;
    const candidates = [
      // A budget renews with its period: wait for it instead of retrying a refused wake.
      renews ? inspection.period.endsAt : null,
      next === null ? null : Math.max(next, floor),
      // Decision: delayed recipient contacts reuse the one-minute quiet subscription cadence.
      delayed ? clockNow() + 60000 : null,
      poll || pending || (initial && inspection.activations.some((a) => a.status === "deferred"))
        ? Math.max(floor, clockNow() + (initial || pending || (poll && prompt) ? 1000 : 60000))
        : null,
    ].filter((value): value is number => value !== null);
    if (candidates.length === 0) {
      await this.objectState.storage.put(key, null);
      if (stored) await this.cancelSchedule(stored.id);
      return;
    }
    const plannedAt = Math.max(clockNow() + 1000, Math.min(...candidates));
    if (!fromCallback && stored && stored.at > clockNow() && stored.at <= plannedAt) return;
    const scheduled = await this.schedule(
      new Date(toPlatform(plannedAt)),
      "runScheduledActivations",
      { ...address, wakeAt: plannedAt },
      { idempotent: true },
    );
    await this.objectState.storage.put(key, { id: scheduled.id, at: plannedAt });
    if (stored && stored.id !== scheduled.id) await this.cancelSchedule(stored.id);
  }

  readonly #guestPolicies = new WeakMap<
    LoadedTalk,
    { plainLine: string; deeds: boolean; dayLengthMs: bigint }
  >();
  readonly #talkPolicies = new WeakMap<
    TrustedExecutionContext,
    { plainLine: string; deeds: boolean; dayLengthMs: bigint }
  >();

  private prepareGuest(
    loaded: LoadedTalk,
    context: TrustedExecutionContext,
    scope: RuntimeScope,
    actorId: string,
  ) {
    const load = takeGuestLoad(loaded);
    if (load) {
      const resources = load.policies.map(({ id, version, path, content }) => ({
        id,
        version,
        value: decodeResource(new TextEncoder().encode(content), path),
      }));
      const policies = resources.map(({ value }) => value);
      const key = `${scope.tenantId}:${scope.worldId}:${context.principalId}`;
      this.#actorCommands.set(key, Promise.resolve(actorCommandPolicyOf(policies)));
      this.#crisisReferralWorlds.set(key, Promise.resolve(crisisReferralWorldPolicyOf(policies)));
      this.#guestPolicies.set(loaded, {
        plainLine: plainLineOf(actorId, policies),
        dayLengthMs: wakeDayLength(policies),
        deeds: Boolean(perceptionPolicyOf(resources)?.deeds),
      });
    }
    const policies = this.#guestPolicies.get(loaded);
    if (policies) this.#talkPolicies.set(context, policies);
    return load;
  }

  // One hot thread per actor. Interleaving guests and eviction simply miss.
  #thread: { key: string; loading: Promise<LoadedTalk> } | undefined;
  private async loadThread(
    participant: ConversationParticipant,
    input: OpenConversation,
    candidate?: string,
  ) {
    const key = JSON.stringify([
      participant.tenantId,
      participant.principalId,
      participant.personaId,
      input.scope.worldId,
      input.scope.timelineId,
      input.scope.spaceId,
      input.actorId,
      input.threadId,
      input.voiceMode,
      participant.privacyCeiling,
    ]);
    if (this.#thread?.key === key) {
      const loaded = await this.#thread.loading;
      if (!candidate || loaded.sessionId === candidate) return loaded;
    }
    const loading = this.stores()((store) => store.loadTalk(participant, input, candidate));
    this.#thread = { key, loading };
    try {
      return await loading;
    } catch (error) {
      if (this.#thread?.loading === loading) this.#thread = undefined;
      throw error;
    }
  }

  async loadTalk(participant: ConversationParticipant, input: OpenConversation) {
    return measuredOwner(true, async () => {
      try {
        return { loaded: await this.loadThread(participant, input) };
      } catch (error) {
        if (error instanceof ConversationRefusedError) return { error: error.code };
        throw error;
      }
    });
  }

  /** Guest play already waits for the terminal frame. Snapshot counters only after that work. */
  async playTalk(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
    request: OwnerTalkRequest,
    traceId?: string,
    spanId?: string,
    notify?: ModelProgress,
  ) {
    return measuredOwner(
      true,
      async () => {
        const last = await lastTalkFrame(
          await this.talk(scope, context, participant, actorId, request, traceId, spanId),
        );
        return { frame: last && encodeTalkFrame(last) };
      },
      notify,
    );
  }

  /** Talk: accepts the message as a turn and answers its NDJSON stream of `TalkStreamFrame`s. */
  async talk(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
    request: OwnerTalkRequest,
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
  ): Promise<ReadableStream<Uint8Array>> {
    return withTrace({ traceId, spanId }, async () => {
      // Until the turn ends, not only until its stream is returned.
      const leave = await this.seat.enter();
      const begin = async () => {
        let guest: ReturnType<typeof takeGuestLoad>;
        if (request.guestThread) {
          const thread = request.guestThread;
          if (
            thread.actorId !== actorId ||
            participant.principalId !== context.principalId ||
            thread.scope.tenantId !== scope.tenantId ||
            thread.scope.worldId !== scope.worldId ||
            thread.scope.timelineId !== scope.timelineId ||
            thread.scope.spaceId !== scope.spaceId
          )
            throw new AuthorizationRefusedError("guest thread scope mismatch");
          const loadedTalk = await this.loadThread(
            participant,
            request.guestThread,
            request.sessionId,
          );
          guest = this.prepareGuest(loadedTalk, context, scope, actorId);
          request = { ...request, sessionId: loadedTalk.sessionId, loadedTalk };
        }
        await this.ready(scope, context, actorId, guest?.route);
        this.#talkContexts.set(participant, context);
        if (!request.previewFixtureRunKey)
          await this.recoverOnce(scope, participant, actorId, guest?.open);
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
        const writer = writable.getWriter();
        const write = (frame: TalkStreamFrame) =>
          void writer.write(encodeTalkFrame(frame)).catch(() => undefined);
        const dispatch = async () => {
          const { admitted } = await this.receivePerception({ kind: "direct_message", ...request });
          return this.fibers(scope, actorId, request.previewFixtureRunKey !== undefined).talk(
            participant,
            request,
            write,
            admitted,
          );
        };
        const initialThread = this.#thread;
        const done = dispatch()
          .catch(async (error: unknown) => {
            if (!(error instanceof StaleTalkThreadError) || !request.guestThread) throw error;
            // Session identity scopes both the activation lane and the sealed inputs.
            if (this.#thread === initialThread) this.#thread = undefined;
            const loadedTalk = await this.loadThread(participant, request.guestThread);
            this.prepareGuest(loadedTalk, context, scope, actorId);
            request = { ...request, sessionId: loadedTalk.sessionId, loadedTalk };
            return dispatch();
          })
          .then(async (outcome) => {
            if (outcome.refused && request.guestThread) this.#thread = undefined;
            if (outcome.refused === "conversation_busy") {
              const status = await this.stores(request.previewFixtureRunKey !== undefined)(
                (store) => store.turnStatus(participant, request),
              );
              if (status.phase === "tool_waiting" || status.phase === "approval_waiting") {
                // No terminal frame: callers retain the message ID and resume its durable wait.
                await writer.close();
                return;
              }
            }
            write(
              outcome.receipt !== undefined
                ? { type: "receipt", receipt: outcome.receipt }
                : {
                    type: "refused",
                    status: CONVERSATION_REFUSAL_STATUS[outcome.refused],
                    error: outcome.refused,
                  },
            );
            await writer.close();
          })
          .catch(async (error: unknown) => {
            if (request.guestThread) this.#thread = undefined;
            if (error instanceof ConversationRefusedError) {
              write({
                type: "refused",
                status: CONVERSATION_REFUSAL_STATUS[error.code],
                error: error.code,
              });
              await writer.close();
            } else await writer.abort(error);
          });
        keepWork(this.objectState, done.finally(leave));
        return readable;
      };
      return begin().catch((error: unknown) => {
        leave();
        throw error;
      });
    });
  }

  /** Queue completion carries identity only; every resumption reloads canonical membership. */
  async toolCompleted(
    target: {
      readonly scope: BrowserScope;
      readonly actorId: string;
      readonly sessionId: string;
      readonly messageId: string;
      readonly principalId: string;
      readonly personaId: string;
    },
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
  ): Promise<void> {
    return withTrace({ traceId, spanId }, () => this.acting(() => this.resumeToolTurn(target)));
  }

  private async resumeToolTurn(
    target: Parameters<ActorAgentDO["toolCompleted"]>[0],
  ): Promise<void> {
    const { scope } = target;
    const authentication = composeRuntime(this.environment).authentication;
    const authority = await authentication.world.resolveWorld(
      decodeOpaqueId(target.principalId, "PrincipalId"),
      scope,
    );
    if (
      authority === undefined ||
      authority.banned === true ||
      authority.tenantId !== scope.tenantId ||
      authority.worldId !== scope.worldId ||
      authority.timelineId !== scope.timelineId ||
      authority.spaceId !== scope.spaceId ||
      authority.principalId !== target.principalId ||
      authority.personaId !== target.personaId ||
      !authority.privacyCeiling.allowedCategories.includes("conversation")
    )
      return;
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      principalId: authority.principalId,
      worldMembershipId: authority.membershipId,
      personaId: authority.personaId,
      roles: authority.roles,
      grants: authority.grants,
      privacyCeiling: authority.privacyCeiling,
      correlationId: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      callerKind: "system",
      facts: {},
      authentication: { method: "system" },
      codeVersion: authentication.codeVersion,
      protocolVersion: 1,
    });
    const participant: ConversationParticipant = {
      tenantId: authority.tenantId,
      principalId: authority.principalId,
      personaId: authority.personaId,
      privacyCeiling: authority.privacyCeiling,
    };
    await this.ready(scope, context, target.actorId);
    this.#talkContexts.set(participant, context);
    // Queue acknowledgement cannot wait for cognition that may queue another call on that same
    // serial consumer. The effect is already durable; SDK recovery and the sweep retain the wake.
    const resume = async () => {
      // Completion can arrive before the publishing turn has returned its pending state. An
      // activation can join that turn; after it settles, re-read its wait and activate once more.
      for (let round = 0; round < 2; round++) {
        const open = await this.stores()((store) =>
          store.openTurns(participant, scope, target.actorId),
        );
        const fiber = open.find(
          (candidate) =>
            candidate.sessionId === target.sessionId &&
            candidate.messageId === target.messageId &&
            (candidate.phase === "tool_waiting" || candidate.phase === "approval_waiting"),
        );
        if (fiber === undefined) return;
        const owner = await this.resumeOwner(scope, participant, fiber);
        await owner.activate(participant, fiber);
      }
    };
    // TurnFibers records failed attempts; background failure remains resumable from canonical state.
    keepWork(
      this.objectState,
      this.acting(resume).catch(() => undefined),
    );
  }

  /** A turn's durable status; reading it also resumes the turn if this owner is not running it. */
  async turnStatus(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
    request: TurnRequest,
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
  ): Promise<TurnOwnerAnswer<TurnStatus>> {
    return withTrace({ traceId, spanId }, () =>
      this.answer(scope, context, participant, actorId, (store) =>
        store.turnStatus(participant, request),
      ),
    );
  }

  async cancelTurn(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
    request: TurnRequest,
    traceId = currentTrace()?.traceId ?? freshTraceId(),
    spanId = currentTrace()?.spanId,
  ): Promise<TurnOwnerAnswer<TurnStatus>> {
    return withTrace({ traceId, spanId }, () =>
      this.answer(scope, context, participant, actorId, (store) =>
        store.cancelTurn(participant, request),
      ),
    );
  }

  /**
   * The perception inbox: whether the activation is new to this owner. A duplicate is not admitted
   * again; the turn's key in PostgreSQL still decides, so a forgotten key is harmless.
   */
  async receivePerception(
    activation: DirectMessageActivation,
  ): Promise<{ readonly admitted: boolean }> {
    this.inbox ??= new PerceptionInbox(
      (await this.objectState.storage.get<string[]>(INBOX_KEY)) ?? [],
    );
    const admitted = this.inbox.admit(activation);
    if (admitted) await this.objectState.storage.put(INBOX_KEY, this.inbox.snapshot());
    return { admitted };
  }

  /**
   * The capability revision hook for canonical installation and binding changes. The revision only
   * moves forward; each later claim of a turn records the revision it ran under.
   */
  reconcileCapabilities(revision: number): Promise<ActorAgentRecovery> {
    if (!Number.isSafeInteger(revision) || revision < 0)
      return Promise.reject(new Error("capability revision unavailable"));
    const reconciled = this.capabilityReconciliation
      .catch(() => undefined)
      .then(async () => {
        await this.seat.held();
        const recovery = await this.loadRecovery();
        if (revision > recovery.capabilityRevision)
          await this.saveRecovery({ ...recovery, capabilityRevision: revision });
        return this.loadRecovery();
      });
    this.capabilityReconciliation = reconciled;
    return reconciled;
  }

  /** The owner's rebuildable state, for inspection. */
  async inspectAgent(): Promise<{
    readonly recovery: ActorAgentRecovery;
    readonly inbox: readonly string[];
    readonly running: number;
  }> {
    this.inbox ??= new PerceptionInbox(
      (await this.objectState.storage.get<string[]>(INBOX_KEY)) ?? [],
    );
    return {
      recovery: await this.loadRecovery(),
      inbox: this.inbox.snapshot(),
      running: this.#fibers?.active ?? 0,
    };
  }

  /**
   * One bounded segment of an `ActorProcess`: a new lease epoch, then one checkpoint at most `steps`
   * further, and never past the process's step budget. The process ID is stable across segments,
   * incarnations and deployments: everything the next segment needs is in PostgreSQL, so nothing
   * stays resident between segments. A process whose segment budget is spent runs no segment and is
   * answered with `process_budget_exhausted`.
   */
  async advanceProcess(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    input: {
      readonly processId: string;
      readonly actorId: string;
      readonly target: number;
      readonly steps: number;
      readonly mode: ActorProcessMode;
      readonly budget?: ActorProcessBudget;
    },
  ): Promise<ActorProcess> {
    assertWorldCommandContext(context, scope);
    const authorization = worldAuthorization(context);
    return this.acting(() =>
      withActorProcesses(this.environment, async (processes) => {
        await processes.start(authorization, scope, input);
        const lease = await processes.claim(authorization, input.processId, this.instanceId);
        if (lease !== undefined) {
          const steps = Math.min(input.steps, lease.stepLimit);
          await processes.segment(
            authorization,
            input.processId,
            { leaseEpoch: lease.leaseEpoch, holder: this.instanceId },
            lease.checkpoint,
            Math.min(lease.target, lease.checkpoint + steps),
          );
        }
        const process = await processes.read(authorization, input.processId);
        return lease === undefined &&
          process.state === "active" &&
          process.segments.length >= process.budget.segments
          ? Object.freeze({ ...process, refusal: "process_budget_exhausted" as const })
          : process;
      }),
    );
  }

  /** The SDK found a turn fiber this owner's last incarnation did not finish: resume its turns. */
  override async onFiberRecovered(context: FiberRecoveryContext): Promise<void> {
    const snapshot = context.snapshot as TurnFiberSnapshot | null;
    if (!context.name.startsWith("turn:") || snapshot === null || snapshot.pairedFixture) return;
    // PostgreSQL holds the turn: the actor's new owner resumes it.
    const leave = await this.entered();
    if (leave === undefined) return;
    try {
      await this.selectModelBindings(snapshot.scope, snapshot.participant);
      await this.fibers(snapshot.scope, snapshot.actorId).recover(
        snapshot.participant,
        snapshot.scope,
        snapshot.actorId,
        (fiber) => this.resumeOwner(snapshot.scope, snapshot.participant, fiber),
        (work) => keepWork(this.objectState, work),
      );
    } finally {
      leave();
    }
  }

  /**
   * Called after each durable checkpoint of a turn. Production records nothing more: the checkpoint
   * is already in PostgreSQL. The native test owner ends its incarnation here to inject a crash.
   */
  protected async turnCheckpointed(_fiber: TurnFiber, _phase: string): Promise<void> {}

  private async answer(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    participant: ConversationParticipant,
    actorId: string,
    operation: (store: ConversationStore) => Promise<TurnStatus>,
  ): Promise<TurnOwnerAnswer<TurnStatus>> {
    const leave = await this.seat.enter();
    try {
      await this.ready(scope, context, actorId);
      this.#talkContexts.set(participant, context);
      try {
        return { value: await this.stores()(operation) };
      } catch (error) {
        if (error instanceof ConversationRefusedError) return { refused: error.code };
        throw error;
      } finally {
        // After the answer, so a cancel stops the turn before this owner would resume it.
        await this.recoverOnce(scope, participant, actorId);
      }
    } finally {
      leave();
    }
  }

  /** Initializes this incarnation once: its route, canonical readiness and recovery metadata. */
  private async ready(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    actorId: string,
    route?: Record<string, unknown>,
  ): Promise<void> {
    await this.seat.held();
    this.seat.watch(scope, actorId);
    if (this.recovery?.incarnation !== this.instanceId)
      await this.initializeActor(
        scope,
        context,
        decodeOpaqueId(actorId, "SubjectId"),
        route
          ? {
              loadReadyRuntimeState: async (trusted, target) =>
                canonicalStateFromRow(trusted, target, route),
            }
          : undefined,
      );
    await this.selectModelBindings(scope, worldAuthorization(context), route?.kind);
  }

  /**
   * Resumes the participant's open turns with this actor, once an incarnation: what an owner that
   * lost its local storage, and so the SDK's fiber rows, still owes.
   */
  private async recoverOnce(
    scope: RuntimeScope,
    participant: ConversationParticipant,
    actorId: string,
    open?: readonly TurnFiber[],
  ): Promise<void> {
    const key = `${participant.tenantId}:${participant.principalId}`;
    if (this.recoveredFor.has(key)) return;
    this.recoveredFor.add(key);
    const recovered = await this.fibers(scope, actorId).recover(
      participant,
      scope,
      actorId,
      (fiber) => this.resumeOwner(scope, participant, fiber),
      (work) => keepWork(this.objectState, work),
      open,
    );
    if (recovered > 0) {
      const recovery = await this.loadRecovery();
      await this.saveRecovery({ ...recovery, recoveredTurns: recovery.recoveredTurns + recovered });
    }
  }

  private async loadRecovery(): Promise<ActorAgentRecovery> {
    if (this.recovery?.incarnation === this.instanceId) return this.recovery;
    const stored = await this.objectState.storage.get<ActorAgentRecovery>(RECOVERY_KEY);
    await this.saveRecovery({
      schemaVersion: 1,
      incarnation: this.instanceId,
      incarnations: (stored?.incarnations ?? 0) + 1,
      capabilityRevision: stored?.capabilityRevision ?? 0,
      recoveredTurns: 0,
    });
    return this.recovery as unknown as ActorAgentRecovery;
  }

  private async saveRecovery(recovery: ActorAgentRecovery): Promise<void> {
    this.recovery = recovery;
    await this.objectState.storage.put(RECOVERY_KEY, recovery);
  }

  private stores(fixtureOnly = false, pilot = false): ConversationStores {
    // The world's context settings apply on the scripted path too; only a route lowers the budget.
    const routed = pilot || (!fixtureOnly && actorGateway(this.modelBindings()) !== undefined);
    const configuration = pilot
      ? RUBRIC_PILOT_MODEL
      : actorModelConfiguration(this.environment.WORLD_MODEL_CONFIG);
    const context = actorContextSettings(configuration, routed);
    const stores = composeConversations(
      this.environment,
      fixtureOnly ? PAIRED_FIXTURE_MODEL : routed ? configuration.modelName : undefined,
      context.tokenBudget,
      context.historyWindow,
      this.modelBindings(),
      fixtureOnly
        ? { providerBindingPresent: this.#providerTimeline?.kind === "branch" }
        : undefined,
      fixtureOnly || pilot
        ? undefined
        : {
            policy: () => this.research()?.policy,
            providerBlocked: (participant, fiber, policyVersion) =>
              this.openProviderBlock(participant, fiber, policyVersion),
            admit: (participant, fiber, resource) =>
              this.admit(participant, fiber, "model_call", resource),
          },
    );
    if (stores === undefined) throw new Error("conversation keyring required");
    return stores;
  }

  /**
   * The installed pack's actor-command declaration, read under the member's row security once per
   * member and world in this incarnation. A world's installation and its artifact's resources are
   * immutable rows (`clockgrove_birth.reject_mutation`), so a later read could not differ; a failed
   * read is not kept, and the member's own context is still checked on every resolution.
   */
  private actorCommands(
    context: TrustedExecutionContext,
    scope: { readonly tenantId: string; readonly worldId: string },
  ): Promise<ActorCommandPolicy | undefined> {
    const key = `${scope.tenantId}:${scope.worldId}:${context.principalId}`;
    const known = this.#actorCommands.get(key);
    if (known !== undefined) return known;
    const read = withActorCapabilityClient(this.environment, (client) =>
      readActorCommandPolicy(client, worldAuthorization(context), scope),
    );
    this.#actorCommands.set(key, read);
    read.catch(() => this.#actorCommands.delete(key));
    return read;
  }

  /** The installed pack's crisis-referral policy, cached exactly as `actorCommands` is. */
  private crisisReferralWorld(
    context: TrustedExecutionContext,
    scope: { readonly tenantId: string; readonly worldId: string },
  ): Promise<CrisisReferralWorldPolicy | undefined> {
    const key = `${scope.tenantId}:${scope.worldId}:${context.principalId}`;
    const known = this.#crisisReferralWorlds.get(key);
    if (known !== undefined) return known;
    const read = withActorCapabilityClient(this.environment, (client) =>
      readCrisisReferralWorldPolicy(client, worldAuthorization(context), scope),
    );
    this.#crisisReferralWorlds.set(key, read);
    read.catch(() => this.#crisisReferralWorlds.delete(key));
    return read;
  }

  /**
   * A human turn's live crisis referral (issue 268): undefined without a valid operator
   * configuration or the world's policy, or for an autonomous wake; throws without the member's
   * context. Its telemetry is content-free.
   */
  private async crisisReferral(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    message: string,
  ): Promise<TurnCrisisReferral | undefined> {
    const source = this.environment.CRISIS_REFERRAL_CONFIG;
    const policy = crisisReferralPolicy(source);
    if (policy === undefined) {
      if (source && !this.#crisisReferralConfigWarned) {
        this.#crisisReferralConfigWarned = true;
        console.warn(JSON.stringify({ event: "crisis-referral-config-invalid" }));
      }
      return undefined;
    }
    // Only a durable activation makes a turn an autonomous wake: a person may name a message so.
    if (await this.activationWake(participant, fiber)) return undefined;
    // A recovered turn without the member's context is left open for an attempt that has it.
    const context = this.#talkContexts.get(participant);
    if (context === undefined) throw new Error("crisis referral context unavailable");
    const { tenantId, worldId } = fiber.scope;
    const world = await this.crisisReferralWorld(context, { tenantId, worldId });
    if (world === undefined) return undefined;
    const { sessionId, messageId } = fiber;
    // A receipt write must never consume the live referral judge's response deadline.
    const write = this.decisionRecorder(participant, fiber, "conversation");
    const recordDecision: DecisionRecorder = async (request, outcome, artifactId) => {
      keepWork(this.objectState, recordDecisionEvidence(write, request, outcome, artifactId));
    };
    return {
      referral: {
        type: "crisis_referral",
        protocol: world.version,
        text: world.text,
        resource: world.resource,
      },
      steering: world.steering,
      judge: () =>
        judgeCrisisReferral({
          sessionId,
          messageId,
          message,
          policy,
          decider: this.crisisReferralDecider(policy, fiber, recordDecision),
        }).then((result) => result.outcome),
      replySafe: (reply) =>
        judgeCrisisReply({
          sessionId,
          messageId,
          reply,
          policy,
          decider: this.crisisReferralDecider(policy, fiber, recordDecision),
        }),
      count: (label) => {
        keepWork(
          this.objectState,
          Promise.resolve().then(() =>
            analyticsEngineMetrics(this.environment.METRICS).record({
              name: "crisis_referrals",
              tenantId,
              worldId,
              label,
              value: 1,
            }),
          ),
        );
      },
    };
  }

  /** The actor's grants: the registry's, bounded by the grants of the participating member. */
  private async grants(
    participant: ConversationSessionParticipant,
    scope: BrowserScope,
    actorId: string,
    sessionId: string,
    aloud: boolean,
    revoked?: readonly string[],
  ): Promise<CapabilityGrants | undefined> {
    const context = this.#talkContexts.get(participant);
    if (context === undefined) return undefined;
    // The world's own declaration of what its actors may propose (issue 359).
    const actorCommands = await this.actorCommands(context, scope);
    if (aloud || context.roles.some((role) => role === "world-guest"))
      return guestActorCapabilities(
        revoked ??
          (await withActorCapabilityClient(this.environment, (client) =>
            new PostgreSqlActivations(client).revokedCapabilities({
              scope: scope as ActivationAddress["scope"],
              participant: { ...worldAuthorization(context), personaId: participant.personaId },
              actorId,
            }),
          )),
        actorId,
        context.grants.map(String),
        actorCommands,
      );
    return withActorCapabilityClient(this.environment, (client) =>
      scopedActorCapabilities(
        client,
        this.environment.PROVIDER_ENVIRONMENT,
        {
          scope: scope as ActivationAddress["scope"],
          participant: { ...worldAuthorization(context), personaId: participant.personaId },
          actorId,
        },
        sessionId,
        context.grants.map(String),
        actorCommands,
        (revision) => this.reconcileCapabilities(revision),
      ),
    );
  }

  /**
   * Executes one of the actor's accepted self capabilities (issue 322) under the turn's
   * participant: its own activation configurations (re-arming this owner's alarm), its perception
   * listing, its self-inspection, or the check of a document write that commits with the turn.
   */
  private async executeSelf(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    definition: CapabilityDefinition,
    input: unknown,
  ): Promise<SelfOutcome> {
    const context = this.#talkContexts.get(participant);
    if (context === undefined) throw new Error("capability context unavailable");
    const address: ActivationAddress = {
      scope: fiber.scope as ActivationAddress["scope"],
      participant,
      actorId: fiber.actorId,
    };
    const refused = (code: string, result: unknown = { refused: code }): SelfOutcome => ({
      status: "refused",
      code,
      summary: `Refused: ${code}`,
      result,
    });
    const digest = [
      ...new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(`${fiber.sessionId}\n${fiber.messageId}`),
        ),
      ),
    ]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 24);
    const value = input as Record<string, unknown>;
    // Hosted execution of the actor's reads stays guarded until issue 3: outside local composition
    // they are refused and recorded, as `inspect` and `why` are without research composition.
    const hostedReadsAllowed = this.environment.PROVIDER_ENVIRONMENT === "local";
    switch (definition.name) {
      case "subscription.create":
      case "intention.schedule": {
        const subscription = definition.name === "subscription.create";
        // Issue 354: an actor follows only an event type the journal can hold, and is shown them.
        if (subscription && !JOURNAL_EVENT_TYPES.includes(String(value.eventType)))
          return refused("unknown_event_type", {
            refused: "unknown_event_type",
            eventType: value.eventType,
            validEventTypes: JOURNAL_EVENT_TYPES,
          });
        const id = `${subscription ? "self-subscription" : "self-intention"}-${digest}`;
        // The proposal's checkpointed issue time fixes the due time, so a retry rewrites the same.
        const dueAt = subscription
          ? null
          : Date.parse(proposal.issuedAt) + Number(value.delaySeconds) * 1000;
        const configured = await withActivations(this.environment, (store) =>
          store.actorConfigure(address, {
            id,
            sessionId: fiber.sessionId,
            kind: subscription ? "subscription" : "scheduled_intention",
            nextWakeAt: dueAt,
            intervalMs: null,
            ...(subscription ? { eventType: String(value.eventType) } : {}),
            input: String(value.input),
            priority: 1,
            enabled: true,
            compiledRoutine: "escalate",
            origin: "actor",
          }),
        );
        if (configured === "not_owned") return refused("policy_not_owned");
        if (configured === "limit")
          return refused("budget_exhausted", {
            refused: "budget_exhausted",
            standingLimit: MAX_ACTOR_ACTIVATIONS,
          });
        await this.armActivations(address, { initial: true });
        return subscription
          ? {
              status: "committed",
              code: null,
              summary: `Subscribed ${id} to ${String(value.eventType)}`,
              result: { subscriptionId: id, eventType: value.eventType },
            }
          : {
              status: "committed",
              code: null,
              summary: `Scheduled ${id} for ${new Date(dueAt as number).toISOString()}`,
              result: { intentionId: id, dueAt },
            };
      }
      case "subscription.revoke":
      case "intention.cancel": {
        const subscription = definition.name === "subscription.revoke";
        const id = String(subscription ? value.subscriptionId : value.intentionId);
        const removed = await withActivations(this.environment, (store) =>
          store.actorRemove(
            address,
            id,
            subscription ? "subscription" : "scheduled_intention",
            fiber.sessionId,
          ),
        );
        if (removed === "not_owned") return refused("policy_not_owned");
        // Removal is idempotent for the actor's own IDs: a retried turn whose first attempt
        // removed it before its step was recorded finds it gone, and that is the committed outcome.
        const own = id.startsWith(subscription ? "self-subscription-" : "self-intention-");
        if (removed === "not_found" || (removed === "absent" && !own))
          return refused("activation_not_found");
        if (removed === "removed") await this.armActivations(address, { initial: true });
        return {
          status: "committed",
          code: null,
          summary: `${subscription ? "Revoked" : "Cancelled"} ${id}`,
          result: subscription ? { subscriptionId: id } : { intentionId: id },
        };
      }
      case "perception.list": {
        if (!hostedReadsAllowed) return refused("not_executable");
        const listing = await perceiveListing(
          this.environment,
          fiber.scope,
          context,
          fiber.actorId,
        );
        // Decision: 64 entities and 128 routes keep the result inside the evidence bound.
        return {
          status: "committed",
          code: null,
          summary: `Perceived ${listing.entities.length} entities and ${listing.routes.length} routes at revision ${listing.revision}`,
          result: {
            revision: listing.revision,
            entityCount: listing.entities.length,
            routeCount: listing.routes.length,
            entities: listing.entities.slice(0, 64),
            routes: listing.routes.slice(0, 128),
          },
        };
      }
      case "self.inspect": {
        if (!hostedReadsAllowed) return refused("not_executable");
        const authorization = { ...worldAuthorization(context), personaId: participant.personaId };
        const goals = await withActorCapabilityClient(this.environment, (client) =>
          withClientTransaction(client, { authorization }, async () =>
            (
              await new PostgreSqlActorDocuments(client).candidates(
                fiber.scope.tenantId,
                fiber.sessionId,
              )
            )
              .filter((document) => document.kind === "goals" && document.state === "active")
              .map((document) => ({
                path: document.path,
                version: document.version,
                sourceHash: document.sourceHash,
              })),
          ),
        );
        const activation = await withActivations(this.environment, (store) =>
          store.inspect(address),
        );
        const grants = await this.grants(
          participant,
          fiber.scope,
          fiber.actorId,
          fiber.sessionId,
          spokenTurn(fiber),
        );
        const available = new Set(grants?.available() ?? []);
        return {
          status: "committed",
          code: null,
          summary: `Inspected ${goals.length} goals documents, budgets and run ${fiber.runId ?? "none"}`,
          result: {
            actorId: fiber.actorId,
            sessionId: fiber.sessionId,
            goals,
            budgets: {
              activation: {
                allowModel: activation.policy.allowModel,
                modelBudget: activation.policy.modelBudget,
                modelCallsReserved: activation.modelCallsReserved,
                remaining: Math.max(
                  0,
                  activation.policy.modelBudget - activation.modelCallsReserved,
                ),
                standingActorActivations: activation.configurations.filter(
                  (c) => c.origin === "actor",
                ).length,
                standingActorActivationLimit: MAX_ACTOR_ACTIVATIONS,
              },
              turn: (grants?.grants ?? [])
                .filter((grant) => available.has(grant.capability))
                .map((grant) => ({
                  capability: grant.capability,
                  callsPerTurn: grant.callsPerTurn,
                  remaining: grant.callsPerTurn - (grant.capability === "self.inspect" ? 1 : 0),
                })),
            },
            run: {
              runId: fiber.runId,
              messageId: fiber.messageId,
              phase: fiber.phase,
              attempt: fiber.attempt,
            },
          },
        };
      }
      case "guide.share":
      case "guide.revoke":
      case "guide.read":
        return withActorCapabilityClient(this.environment, (client) =>
          new PostgreSqlGuideSharing(client).execute(worldAuthorization(context), {
            tenantId: fiber.scope.tenantId,
            worldId: fiber.scope.worldId,
            timelineId: fiber.scope.timelineId,
            spaceId: fiber.scope.spaceId,
            actorId: fiber.actorId,
            sessionId: fiber.sessionId,
            messageId: fiber.messageId,
            proposal,
          }),
        );
      case "document.write": {
        const code = operationRefusal(
          { op: "create", path: String(value.path), content: String(value.content) },
          { kind: "model", sessionId: fiber.sessionId },
        );
        if (code !== undefined) return refused(code);
        return {
          status: "committed",
          code: null,
          summary: `Document write of ${String(value.path)} accepted; it commits with the turn`,
          result: { path: value.path, commitsWithTurn: true },
        };
      }
      default:
        return refused("not_executable");
    }
  }

  private perceive = async (
    scope: BrowserScope,
    participant: ConversationSessionParticipant,
    focus?: PerceptionFocus,
  ) => {
    const context = this.#talkContexts.get(participant);
    return context === undefined
      ? undefined
      : perceiveScene(
          this.environment,
          scope,
          context,
          focus,
          focus?.actorId === undefined
            ? undefined
            : this.#sceneReferences.referrer(focus.sessionId, focus.message, (admit, turn) =>
                this.sceneReferrer(
                  scope,
                  participant,
                  focus.actorId!,
                  focus.message ?? "",
                  admit,
                  turn,
                ),
              ),
        );
  };

  /** The production route when a key is bound, else the scripted fixture; both perceive the scene. */
  protected actorModelDeps(
    gateway: ModelGateway | undefined = actorGateway(this.modelBindings()),
  ): ActorModelDeps | undefined {
    if (gateway === undefined) return undefined;
    return {
      researchEnabled: this.research() !== undefined,
      configuration: actorModelConfiguration(this.environment.WORLD_MODEL_CONFIG),
      modelGateway: worldModelGateway(this.environment).name,
      gateway,
      grants: (participant, session) =>
        this.grants(
          participant,
          session.scope,
          session.actorId,
          session.sessionId,
          spokenSession(session),
        ),
      previewCapturedReads: async (participant, session) => {
        const context = this.#talkContexts.get(participant);
        if (context === undefined) throw new Error("capability context unavailable");
        const authorization = { ...worldAuthorization(context), personaId: participant.personaId };
        return withActorCapabilityClient(this.environment, (client) =>
          withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
            const result = await client.query(
              "SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
              [session.scope.tenantId, session.scope.worldId, session.scope.timelineId],
            );
            return (result.rows[0] as { kind: string } | undefined)?.kind !== "live";
          }),
        );
      },
      perceive: this.perceive,
      regard: (participant, session) =>
        this.talkRegard(participant, spokenSession(session), session.scope, session.actorId),
      bindCall: async (participant, session, runId, callId, trace, bound) => {
        const context = this.#talkContexts.get(participant);
        if (context === undefined) return;
        const authorization = { ...worldAuthorization(context), personaId: participant.personaId };
        if (bound) {
          await withActorCapabilityClient(this.environment, (client) =>
            new PostgreSqlRunRecorder(client).checkTalkDispatch(
              authorization,
              session.scope,
              session.sessionId,
              session.actorId,
              runId,
              bound.leaseEpoch,
              bound.step,
            ),
          );
          return bound;
        }
        return withActorCapabilityClient(this.environment, (client) =>
          withClientTransaction(client, { authorization }, async () => {
            const recorder = new PostgreSqlRunRecorder(client);
            await recorder.bindModelCall(
              session.scope.tenantId,
              session.scope.worldId,
              session.sessionId,
              runId,
              session.actorId,
              callId,
              trace,
            );
            return runningTalkStep(client, session.scope, runId);
          }),
        );
      },
      recordCall: async (
        participant,
        session,
        runId,
        record,
        _trace,
        request,
        answer,
        step,
        owner,
      ) => {
        const context = this.#talkContexts.get(participant);
        if (context === undefined) return;
        const authorization = { ...worldAuthorization(context), personaId: participant.personaId };
        const evidence = {
          feature: "talk",
          modelStep: step?.step,
          alias: record.alias,
          decision: record.decision,
          attempts: record.attempts.map((a) => ({
            routeId: a.routeId,
            provider: a.provider,
            model: a.model,
            responseModel: a.responseModel,
            outcome: a.outcome,
            httpStatus: a.httpStatus,
            latencyMs: a.latencyMs,
            firstByteMs: a.firstByteMs,
            inputTokens: a.inputTokens,
            outputTokens: a.outputTokens,
            cachedInputTokens: a.cachedInputTokens ?? null,
            cacheWriteInputTokens: a.cacheWriteInputTokens ?? null,
            reasoningTokens: a.reasoningTokens ?? null,
            costMicrousd: a.costMicrousd,
          })),
          reservedMicrousd: record.reservedMicrousd,
          costMicrousd: record.costMicrousd,
          requestSha256: record.requestSha256,
          outputSha256: record.outputSha256,
        };
        const source = step && talkSource(session.scope, step, record, request, answer);
        const saveSource = async (client: PostgreSqlClient) => {
          if (source)
            await storeTalkSource(
              await composePrivateArtifactStore(this.environment, client),
              authorization,
              source,
            );
        };
        if (owner) {
          deferTalkCall(owner, runId, {
            sessionId: session.sessionId,
            callId: record.callId,
            record: evidence,
            usage: callUsage(record),
            ...(source && { source }),
            saveSource,
          });
          return;
        }
        await withActorCapabilityClient(this.environment, async (client) => {
          await withClientTransaction(client, { authorization }, () =>
            new PostgreSqlRunRecorder(client).settleModelCall(
              session.scope.tenantId,
              session.sessionId,
              runId,
              record.callId,
              evidence,
            ),
          );
          await saveSource(client);
        });
      },
      breakerTransitions: async (participant, session, runId, record) => {
        const context = this.#talkContexts.get(participant);
        if (context === undefined) return;
        const authorization = { ...worldAuthorization(context), personaId: participant.personaId };
        await withActorCapabilityClient(this.environment, (client) =>
          withClientTransaction(client, { authorization }, async () => {
            const recorder = new PostgreSqlRunRecorder(client);
            await recorder.breakerTransitions(
              session.scope.tenantId,
              session.scope.worldId,
              session.sessionId,
              runId,
              record,
              record.attempts.flatMap((a) => a.breakerTransitions ?? []),
            );
          }),
        );
      },
      // Issue 354: the actor's own standing subscriptions and intentions, read from its activation
      // policy's configurations under the member's authorization, whichever turn or session made
      // them. One read of the policy row's configurations column per model step.
      standing: async (participant, session) => {
        const context = this.#talkContexts.get(participant);
        if (context === undefined) return [];
        const address: ActivationAddress = {
          scope: session.scope as ActivationAddress["scope"],
          participant: { ...worldAuthorization(context), personaId: participant.personaId },
          actorId: session.actorId,
        };
        // A failed read fails the step, as selfResults does: the prompt never omits the section
        // for an actor whose configurations could not be read.
        return standingOf(
          await withActivations(this.environment, (store) => store.configurations(address)),
        );
      },
      selfResults: async (participant, session, recent) => {
        const context = this.#talkContexts.get(participant);
        if (context === undefined) return [];
        const authorization = { ...worldAuthorization(context), personaId: participant.personaId };
        const results =
          recent ?? (await readSelfResults(this.environment, authorization, session.sessionId));
        if (
          !results.some(
            (entry) => entry.capability === "guide.read" && entry.status === "succeeded",
          )
        )
          return results;
        return withActorCapabilityClient(this.environment, async (client) => {
          const guides = new PostgreSqlGuideSharing(client);
          const admitted = [];
          for (const entry of results) {
            if (entry.capability !== "guide.read" || entry.status !== "succeeded") {
              admitted.push(entry);
              continue;
            }
            const prior = entry.result as Record<string, unknown> | null;
            if (
              prior === null ||
              typeof prior.documentId !== "string" ||
              !Number.isInteger(prior.version)
            )
              continue;
            // A saved tool result is evidence of an earlier read, never a continuing read grant.
            const current = await guides.read(authorization, {
              scope: session.scope,
              actorId: session.actorId,
              sessionId: session.sessionId,
              documentId: prior.documentId,
              version: prior.version as number,
              ...(typeof prior.ordinal === "number" ? { citationOrdinal: prior.ordinal } : {}),
            });
            if (current.status === "committed") admitted.push({ ...entry, result: current.result });
          }
          return admitted;
        });
      },
    };
  }

  /** The production actor's step, measured before it is sent; undefined on the scripted fixture. */
  protected preparer(): PreparedResponder | undefined {
    const deps = this.actorModelDeps();
    return deps === undefined ? undefined : actorPreparedResponder(deps);
  }

  protected responder(): ConversationResponder {
    const deps = this.actorModelDeps();
    if (deps !== undefined) return actorResponder(deps);
    return async (session, caretakerMessages, input, prompt, _turn, steering) => {
      // A guest hears personal memories or the resident’s plain line.
      if (spokenSession(session)) {
        const { participants, scope, actorId } = session;
        const speaker = participants[0];
        const regard =
          speaker && steering === undefined
            ? await this.talkRegard(speaker, spokenSession(session), scope, actorId)
            : undefined;
        const remembered =
          regard?.kind === "refuse"
            ? undefined
            : transferAnswer(prompt, input, String(speaker?.personaId ?? ""));
        return (
          remembered ?? {
            text: "Model unavailable. I could not finish this turn.",
            outcomeCode: "model_unavailable",
            plainReason: "models off",
          }
        );
      }
      const { stale, ...reply } = scriptedConversationReply(
        session,
        caretakerMessages,
        input,
        prompt.includes(TOOL_EVIDENCE_HEADING),
        promptDisclosure(prompt),
        promptCommunicationStyle(prompt),
      );
      if (reply.command === undefined) return reply;
      const scene = await this.perceive(
        session.scope,
        session.participants[0] as ConversationSessionParticipant,
      );
      // A stale proposal expects the world as it was before its last change, so the world owner
      // refuses it; at revision 0 there is no earlier world and it expects the perceived one.
      const revision =
        scene === undefined
          ? undefined
          : stale && /^[1-9]\d*$/u.test(scene.revision)
            ? (BigInt(scene.revision) - 1n).toString()
            : scene.revision;
      return {
        ...reply,
        command: {
          ...reply.command,
          ...(revision === undefined ? {} : { expectedRevision: revision }),
        },
      };
    };
  }

  /**
   * Submits the actor's authorized proposal as the ordinary command it declares, sealed with the member's
   * principal, membership and persona like the member's own Influence. The world decides it; the
   * outcome is returned as the turn's recorded command step.
   */
  private async submitCommand(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    proposal: StoredCommandProposal,
    call: ActorWorldCommand,
  ): Promise<TurnCommandRecord> {
    const context = this.#talkContexts.get(participant);
    if (context === undefined || proposal.expectedRevision === undefined)
      throw new Error("command context unavailable");
    // Initiation is the conversation's participant; a context for anyone else never submits.
    if (
      context.principalId !== participant.principalId ||
      context.personaId !== participant.personaId
    )
      throw new Error("command context unavailable");
    const scope = {
      tenantId: fiber.scope.tenantId,
      worldId: fiber.scope.worldId,
      timelineId: fiber.scope.timelineId,
      spaceId: fiber.scope.spaceId,
    } as RuntimeScope;
    const commandId = decodeOpaqueId(
      actorCommandId(
        participant.principalId,
        fiber.sessionId,
        fiber.messageId,
        actorModelConfiguration(this.environment.WORLD_MODEL_CONFIG).commandPrefix,
      ),
      "CommandId",
    );
    const expectedRevision = proposal.expectedRevision;
    const metadata = {
      correlationId: `${fiber.sessionId}:${fiber.messageId}`,
      requestId: commandId,
    };
    const prepared = await withCommandOwner(
      this.environment.HYPERDRIVE?.connectionString ?? "",
      (owner) =>
        owner.prepareBuilt(
          scope,
          participant.principalId,
          commandId,
          (fields) =>
            actorWorldCommand(scope, fiber.actorId, commandId, call, expectedRevision, {
              epochs: fields.epochs,
              context: fields.context ?? metadata,
              issuedAt: fields.issuedAt ?? proposal.issuedAt,
            }),
          { correlationId: context.correlationId },
        ),
    );
    if (!prepared.tenantMember) throw new Error("command context unavailable");
    let result = prepared.stored;
    if (result === undefined) {
      if (!prepared.ready || prepared.input === undefined) throw new Error("world not ready");
      const input = prepared.input;
      try {
        result = await submitOwnedWorldCommand(this.environment, input, context, {
          proposingActorId: fiber.actorId,
        });
      } catch (error) {
        // The world moved past the revision the turn perceived: nothing was recorded, so the turn
        // ends with a stale-world refusal the person can retry, instead of abandoning the turn.
        if (!(error instanceof JournalRevisionConflictError) || error.kind !== "partition")
          throw error;
        return {
          capability: proposal.capability,
          commandId: null,
          status: "refused",
          code: "revision_conflict",
          summary: "World command refused: revision_conflict",
        };
      }
    }
    const value = result.value;
    const committed = value.status === "committed";
    const code = committed
      ? null
      : (value.status === "refused" ? value.refusal.code : uncommittedReason(value))
          .toLowerCase()
          .replace(/[^a-z]+/gu, "_")
          .slice(0, 64);
    return {
      capability: proposal.capability,
      commandId: result.commandId,
      status: committed ? "committed" : "refused",
      code,
      summary: committed
        ? "World command committed"
        : stepSummary(
            `World command refused: ${(value.status === "refused" && value.refusal.reason) || code}`,
          ),
    };
  }

  protected policyShadowModel(): string {
    return POLICY_SHADOW_MODEL;
  }

  protected policyShadowDecider(
    fiber: TurnFiber,
    recordDecision: DecisionRecorder,
  ): ShadowDecider | undefined {
    return privateDecision(
      policyShadowDecider(
        this.modelBindings(),
        fiber,
        this.shadowAccounting(),
        undefined,
        recordDecision,
      ),
      runtimeConnection(this.environment),
      fiber.scope,
      fiber,
    );
  }

  private async resumeOwner(
    scope: RuntimeScope,
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<TurnFibers> {
    const talk = this.fibers(scope, fiber.actorId);
    if (this.#activationFibers && (await this.activationWake(participant, fiber)))
      return this.#activationFibers;
    return talk;
  }

  /** The durable activation that woke this turn and its configuration; undefined for a person's turn. */
  private async activationWake(participant: ConversationParticipant, fiber: TurnFiber) {
    if (!fiber.messageId.startsWith("activation:")) return undefined;
    const inspection = await withActivations(this.environment, (store) =>
      store.inspect({
        scope: fiber.scope as ActivationAddress["scope"],
        participant,
        actorId: fiber.actorId,
      }),
    );
    const wake = inspection.activations.find(
      (entry) => entry.messageId === fiber.messageId && entry.sessionId === fiber.sessionId,
    );
    if (wake === undefined) return undefined;
    const configuration = inspection.configurations.find(
      (entry) => entry.id === wake.configurationId,
    );
    return { wake, configuration };
  }

  private async policyResponse(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<{ readonly evaluationId: string; readonly text: string } | undefined> {
    const scope = fiber.scope as RuntimeScope;
    const found = await this.activationWake(participant, fiber);
    if (found === undefined) return undefined;
    const { configuration } = found;
    const policyEnabled =
      configuration?.enabled === true && configuration.compiledRoutine === "policy";
    if (!policyEnabled && fiber.attempt === 1) return undefined;
    const result = await withWakeTriageClient(this.environment, async (client) =>
      evaluatePolicyWake(
        client,
        await composePrivateArtifactStore(this.environment, client),
        participant,
        fiber,
        !policyEnabled,
      ),
    );
    if (result === undefined || result.evaluation.outcome.status !== "evaluated") return undefined;
    const authentication = composeRuntime(this.environment).authentication;
    const authority = await authentication.world.resolveWorld(participant.principalId, scope);
    if (
      authority === undefined ||
      authority.banned === true ||
      authority.personaId !== participant.personaId ||
      authority.principalId !== participant.principalId
    )
      throw new Error("command context unavailable");
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      principalId: authority.principalId,
      worldMembershipId: authority.membershipId,
      personaId: authority.personaId,
      roles: authority.roles,
      grants: authority.grants,
      privacyCeiling: authority.privacyCeiling,
      correlationId: fiber.messageId,
      requestId: result.evaluationId,
      callerKind: "system",
      facts: {},
      authentication: { method: "system" },
      codeVersion: authentication.codeVersion,
      protocolVersion: 1,
    });
    assertWorldCommandContext(context, scope);
    const commandId = decodeOpaqueId(
      result.evaluationId.replace("policy-evaluation:", "policy-command:"),
      "CommandId",
    );
    const proposal = { ...result.evaluation.outcome.proposal };
    const prepared = await withCommandOwner(
      this.environment.HYPERDRIVE?.connectionString ?? "",
      (owner) =>
        owner.prepareBuilt(
          scope,
          participant.principalId,
          commandId,
          (fields) => ({
            scope,
            epochs: fields.epochs,
            command: {
              schemaVersion: 1,
              commandId,
              type: "actor.policy-propose",
              target: {
                version: 1,
                tenantId: scope.tenantId,
                worldId: scope.worldId,
                timelineId: scope.timelineId,
                kind: "world",
                id: scope.worldId,
              },
              expected: { partitionRevision: fields.expectedRevision ?? result.revision },
              issuedAt: fields.issuedAt ?? nowDate().toISOString(),
              context: {
                version: 1,
                correlationId: decodeOpaqueId(
                  fields.context?.correlationId ?? fiber.messageId,
                  "CorrelationId",
                ),
                requestId: decodeOpaqueId(fields.context?.requestId ?? commandId, "RequestId"),
              },
              attribution: {
                effectiveActorId: fiber.actorId,
                causalRootActionId: decodeOpaqueId(commandId, "ActionId"),
              },
              payload: { schemaVersion: 1, evaluationId: result.evaluationId, proposal },
            },
          }),
          { correlationId: context.correlationId },
        ),
    );
    // With the opt-in withdrawn only an already decided command can supply the answer.
    if (!policyEnabled && prepared.stored === undefined) return undefined;
    const committed = await this.stores()(async (store) => {
      if (store.submitPolicyTurn === undefined) throw new Error("policy submission unavailable");
      return store.submitPolicyTurn(participant, fiber, async () => {
        if (!policyEnabled) return prepared.stored;
        try {
          await withWakeTriageClient(this.environment, async (client) =>
            shadowPolicyWake(
              client,
              await composePrivateArtifactStore(this.environment, client),
              participant,
              fiber,
              result,
              this.policyShadowModel(),
              this.refusalCases(
                admittedShadowDecider(
                  this.policyShadowDecider(
                    fiber,
                    this.decisionRecorder(participant, fiber, "private_cognition", client),
                  ),
                  async () => {
                    const reserved = await withActivations(this.environment, (store) =>
                      store.reservePolicyShadowModel(
                        {
                          scope: fiber.scope as ActivationAddress["scope"],
                          participant,
                          actorId: fiber.actorId,
                        },
                        fiber,
                      ),
                    );
                    if (!reserved) return { admitted: false, cause: "activation_policy_denied" };
                    return this.admit(participant, fiber, "model_call", this.policyShadowModel());
                  },
                ),
                participant,
                fiber,
                null,
              ),
            ),
          );
        } catch {
          console.warn(
            JSON.stringify({ event: "policy-shadow-failed", evaluationId: result.evaluationId }),
          );
        }
        let committed = prepared.stored;
        if (committed === undefined) {
          if (!prepared.ready || prepared.input === undefined) throw new Error("world not ready");
          committed = await submitOwnedWorldCommand(this.environment, prepared.input, context);
        }
        return committed;
      });
    });
    if (committed === undefined) return undefined;
    return {
      evaluationId: result.evaluationId,
      text:
        committed.value.status === "committed"
          ? "Policy action committed."
          : "Policy action refused.",
    };
  }

  protected research(): TurnResearchHost | undefined {
    // A production actor step reserves its own measured worst case (`preparer`); the policy's
    // fixed reserve covers the scripted fixture.
    return composeRuntime(this.environment).research;
  }

  /** The fetch that asks a space's admission hook; a test worker overrides it. */
  protected admissionFetch(): typeof fetch {
    return globalThis.fetch;
  }

  private admit(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    category: "model_call" | "tool_call",
    resource?: string,
    source: TurnUsageAdmissionSource = "run_step",
  ): Promise<AdmissionAnswer> {
    return admitSpend(
      this.stores(),
      this.admissionFetch(),
      () => this.environment.USAGE_WEBHOOK_SECRET,
      participant,
      fiber,
      category,
      resource,
      source,
      this.#providerTimeline?.kind === "branch",
    );
  }

  /** A shadow's decider asks admission before its model call, as the turn's own calls do. */
  private admittedShadow(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    source: Exclude<TurnUsageAdmissionSource, "run_step">,
    decider: ShadowDecider | undefined,
    policyVersion: string | null,
  ): ShadowDecider | undefined {
    return this.refusalCases(
      admittedShadowDecider(decider, () =>
        this.admit(participant, fiber, "model_call", undefined, source),
      ),
      participant,
      fiber,
      policyVersion,
    );
  }

  /**
   * A principal-attributed shadow call the provider refused opens the turn's `provider_block` case
   * (issue 270), whatever the shadow does with the outcome; the outcome itself is unchanged.
   */
  private refusalCases(
    decider: ShadowDecider | undefined,
    participant: ConversationParticipant,
    fiber: TurnFiber,
    policyVersion: string | null,
  ): ShadowDecider | undefined {
    if (decider === undefined) return undefined;
    return {
      pick: async (request) => {
        const outcome = await decider.pick(request);
        if (outcome.status === "failed" && outcome.code === "refused")
          await this.openProviderBlock(participant, fiber, policyVersion);
        return outcome;
      },
    };
  }

  /**
   * Opens the turn's `provider_block` case; telemetry, never a gate: a failure is only logged.
   * `blockTurn` marks the running turn refused with it, for the actor's own model step only.
   */
  private async openProviderBlock(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    policyVersion: string | null,
    blockTurn = false,
  ): Promise<void> {
    await withWakeTriageClient(this.environment, (client) =>
      openProviderBlockCase(client, participant, fiber, policyVersion, blockTurn),
    ).catch(() =>
      console.warn(
        JSON.stringify({
          event: "moderation-case-failed",
          code: "provider-block-case-open-failed",
        }),
      ),
    );
  }

  private fibers(
    scope: RuntimeScope,
    actorId: string,
    fixtureOnly = false,
    activation = false,
  ): TurnFibers {
    const create = (host: TurnFiberHost) =>
      new TurnFibers(host, this.#fibers ?? this.#fixtureFibers);
    const durable: TurnFiberHost["durable"] = (fiber, participant, run) =>
      this.runFiber(`turn:${fiber.sessionId}:${fiber.messageId}`, async (fiberContext) => {
        fiberContext.stash({
          participant,
          scope,
          actorId,
          sessionId: fiber.sessionId,
          messageId: fiber.messageId,
          ...(fiber.previewFixtureRunKey ? { pairedFixture: true } : {}),
        } satisfies TurnFiberSnapshot);
        return run();
      });
    if (fixtureOnly) {
      this.#fixtureFibers ??= create({
        holder: this.instanceId,
        actorId,
        stores: this.stores(true),
        durable,
        respond: async () => {
          throw new Error("a paired fixture cannot dispatch an ordinary model");
        },
        capabilityRevision: () => this.recovery?.capabilityRevision ?? 0,
        checkpointed: (fiber, phase) => this.turnCheckpointed(fiber, phase),
      });
      return this.#fixtureFibers;
    }
    if (this.#fibers)
      return activation && this.#activationFibers ? this.#activationFibers : this.#fibers;
    const host: TurnFiberHost = {
      holder: this.instanceId,
      actorId,
      stores: this.stores(),
      respond: this.responder(),
      prepare: this.preparer(),
      research: this.research(),
      priceGuestStep: (input, prompt) => {
        // Authored replies must decide whether a model is needed before spending.
        if (this.scriptedAnswer(prompt) !== undefined || stancesInPrompt(prompt) !== undefined)
          return undefined;
        const { question, asksVote, asksPrice } = guestQuestions(input, true);
        if (question || asksVote || asksPrice) return undefined;
        return { withheld: this.#providerTimeline?.kind === "branch" };
      },
      readyModelStep: async (participant, fiber, limits, promptEpoch, spending) => {
        const withheld = this.#providerTimeline?.kind === "branch";
        const result =
          spending ??
          (await this.stores()((store) =>
            store.readyModelStep!(participant, fiber, limits, withheld, promptEpoch),
          ));
        if (typeof result === "string") return result;
        return admitSpend(
          this.stores(),
          this.admissionFetch(),
          () => this.environment.USAGE_WEBHOOK_SECRET,
          participant,
          fiber,
          "model_call",
          undefined,
          "run_step",
          withheld,
          result,
        );
      },
      grants: (participant, fiber) =>
        this.grants(
          participant,
          fiber.scope,
          fiber.actorId,
          fiber.sessionId,
          spokenTurn(fiber),
          guestClaimRevocations(participant, fiber),
        ),
      submitCommand: (participant, fiber, proposal, call) =>
        this.submitCommand(participant, fiber, proposal, call),
      executeSelf: (participant, fiber, proposal, definition, input) =>
        this.executeSelf(participant, fiber, proposal, definition, input),
      plainLine: async (participant, fiber, referred) =>
        spokenTurn(fiber) ? this.unansweredLine(participant, fiber, referred) : undefined,
      turnsAway: async (participant, fiber) =>
        (await this.talkRegard(participant, spokenTurn(fiber), fiber.scope, fiber.actorId))
          ?.kind === "refuse",
      capabilityRevision: () => this.recovery?.capabilityRevision ?? 0,
      admit: (participant, fiber, category, resource, source) =>
        this.admit(participant, fiber, category, resource, source),
      checkpointed: (fiber, phase) => this.turnCheckpointed(fiber, phase),
      afterReply: (participant, fiber, reply, prompt) =>
        this.judgeActorReply(participant, fiber, reply, prompt),
      replyJudge: (participant, fiber) =>
        this.refusalCases(this.replyJudgeDecider(fiber), participant, fiber, null),
      crisisReferral: (participant, fiber, message) =>
        this.crisisReferral(participant, fiber, message),
      providerBlocked: async (participant, fiber) => {
        const { alias, aliases } = actorModelConfiguration(this.environment.WORLD_MODEL_CONFIG);
        const policyVersion = aliases.find((item) => item.alias === alias)?.policyVersion ?? null;
        await this.openProviderBlock(participant, fiber, policyVersion, true);
      },
      authoredResponse: async (participant, fiber, input) => {
        const heard = stancesInPrompt(input.prompt);
        const scripted = this.scriptedAnswer(input.prompt);
        const { question, asksVote, asksPrice } = guestQuestions(
          input.input,
          spokenTurn(fiber) && input.referral === undefined,
        );
        if (heard === undefined && scripted === undefined && !question && !asksVote && !asksPrice)
          return undefined;
        const regard =
          input.referral === undefined
            ? await this.talkRegard(participant, spokenTurn(fiber), fiber.scope, fiber.actorId)
            : undefined;
        // It asks of a wrong before it speaks of its promise, but after what it was asked and knows.
        const held =
          regard?.kind === "refuse" ||
          (regard?.kind === "question" &&
            heard === undefined &&
            regard.promise.includes(scripted ?? ""))
            ? regard.line
            : undefined;
        if ((asksVote || asksPrice) && held === undefined) {
          const context = this.#talkContexts.get(participant);
          if (context) {
            const text = await withActorCapabilityClient(this.environment, (client) =>
              (asksVote ? readVoteAnswer : readPriceAnswer)(
                client,
                context,
                fiber.scope as RuntimeScope,
                actorId,
              ),
            );
            if (text)
              return {
                text,
                sources: authoredSources(text, actorId),
                usage: { inputTokens: 0, outputTokens: 0, costMicrousd: 0, calls: 0 },
              };
          }
        }
        if (heard !== undefined && held === undefined)
          return this.stanceResponse(participant, fiber, heard, input.referral);
        if (question && held === undefined && scripted === undefined) {
          const context = this.#talkContexts.get(participant);
          if (!context) return undefined;
          return withActorCapabilityClient(this.environment, (client) =>
            readPlanAnswer(
              client,
              context,
              fiber.scope as RuntimeScope,
              actorId,
              question,
              input.prompt,
            ),
          );
        }
        const text = held ?? scripted;
        if (text === undefined) return undefined;
        return {
          text,
          sources: authoredSources(text, actorId),
          usage: { inputTokens: 0, outputTokens: 0, costMicrousd: 0, calls: 0 },
        };
      },
      deterministicResponse: (participant, fiber) => this.policyResponse(participant, fiber),
      beforeModel: async (participant, fiber, input) => {
        this.rememberSceneReference(participant, fiber, input.input);
        let autonomous = false;
        if (fiber.messageId.startsWith("activation:")) {
          const result = await withActivations(this.environment, (store) =>
            store.beforeModel(
              { scope: scope as ActivationAddress["scope"], participant, actorId },
              fiber,
            ),
          );
          autonomous = result !== undefined;
          if (result === "deferred" || result === "noop" || result === "completed")
            throw new ActivationGateBlockedError(result === "completed" ? "noop" : result);
        }
        return autonomous;
      },
      shadowModel: async (participant, fiber, input, autonomous) => {
        const moderation = async () => {
          if (autonomous) return;
          try {
            const policy = moderationShadowPolicy(this.environment.MODERATION_SHADOW_CONFIG);
            if (policy !== undefined)
              await withWakeTriageClient(this.environment, (client) =>
                shadowActorMessage(
                  client,
                  participant,
                  fiber,
                  input,
                  policy,
                  this.admittedShadow(
                    participant,
                    fiber,
                    "moderation_shadow",
                    this.moderationDecider(
                      policy,
                      fiber,
                      this.decisionRecorder(participant, fiber, "conversation", client),
                    ),
                    policy.policyVersion,
                  ),
                  (record) =>
                    this.observeModeration(fiber.principalId, {
                      source: "inbound",
                      tenantId: fiber.scope.tenantId,
                      worldId: fiber.scope.worldId,
                      record,
                    }),
                  this.environment.MODERATION_CASE_CONFIG,
                ),
              );
          } catch {
            console.warn(
              JSON.stringify({
                event: "moderation-shadow-evidence-failed",
                actorId: fiber.actorId,
                sessionId: fiber.sessionId,
                messageId: fiber.messageId,
              }),
            );
          }
        };
        const wake = async () => {
          try {
            const context = this.#talkContexts.get(participant);
            const policy = wakeTriagePolicy(this.environment.WAKE_TRIAGE_CONFIG);
            if (policy !== undefined)
              await withWakeTriageClient(this.environment, (client) =>
                shadowActorWake(
                  client,
                  participant,
                  fiber,
                  input,
                  policy,
                  this.admittedShadow(
                    participant,
                    fiber,
                    "wake_triage",
                    this.triageDecider(
                      policy,
                      fiber,
                      this.decisionRecorder(participant, fiber, "prompt", client),
                    ),
                    policy.policyVersion,
                  ),
                  async () =>
                    (
                      await this.grants(
                        participant,
                        fiber.scope,
                        fiber.actorId,
                        fiber.sessionId,
                        spokenTurn(fiber),
                      )
                    )?.available(),
                  context && this.#talkPolicies.get(context)?.dayLengthMs,
                ),
              );
          } catch {
            // Shadow evidence must never prevent the existing full turn, including database outages.
            console.warn(
              JSON.stringify({
                event: "wake-triage-evidence-failed",
                actorId: fiber.actorId,
                sessionId: fiber.sessionId,
                messageId: fiber.messageId,
              }),
            );
          }
        };
        await Promise.all([moderation(), wake()]);
      },
      durable,
    };
    const key = actorId === this.#pilotActorId ? this.pilotKey() : undefined;
    if (!key) return (this.#fibers = create(host));

    // A wake shares the actor's lanes but never inherits the member Talk credential.
    const gateway = rubricPilotGateway(key, this.environment.RUNTIME_SIGNING_SECRET);
    const deps = this.actorModelDeps(gateway);
    if (!deps) throw new Error("pilot responder unavailable");
    this.#fibers = create({
      ...host,
      stores: this.stores(false, true),
      prepare: actorPreparedResponder({
        ...deps,
        configuration: RUBRIC_PILOT_MODEL,
        modelGateway: "vercel",
      }),
      replyJudge: (participant, fiber) =>
        this.refusalCases(
          this.replyJudgeDecider(fiber, {
            VERCEL_AI_GATEWAY_API_KEY: key,
            ...(this.environment.RUNTIME_SIGNING_SECRET && {
              RUNTIME_SIGNING_SECRET: this.environment.RUNTIME_SIGNING_SECRET,
            }),
          }),
          participant,
          fiber,
          null,
        ),
      reservePilotCall: (participant, fiber, ceiling) =>
        withActorCapabilityClient(this.environment, (client) =>
          reservePilotModelCall(client, participant, fiber, ceiling),
        ),
    });
    this.#activationFibers = create(host);
    return activation ? this.#activationFibers : this.#fibers;
  }
}

export interface WorkflowEvent {
  readonly payload: workflows.WorkflowShellInput;
}
export interface WorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(
    name: string,
    config: BirthWorkflowStepConfig | IngestionWorkflowStepConfig,
    callback: () => Promise<T>,
  ): Promise<T>;
  sleep?(name: string, milliseconds: number): Promise<void>;
}
export interface IngestionWorkflowStepConfig {
  readonly retries: {
    readonly limit: number;
    /** A duration such as "1 second", or milliseconds. */
    readonly delay: string | number;
    readonly backoff: "exponential";
  };
}
// Assumption 10: one attempt and 3 retries, 1 s exponential backoff.
const ingestionWorkflowStepConfig: IngestionWorkflowStepConfig = {
  retries: { limit: INGESTION_STEP_RETRIES, delay: "1 second", backoff: "exponential" },
};
// Allow the Queue consumer's default 5-second batching window before rechecking progress.
const ingestionIndexStepConfig: IngestionWorkflowStepConfig = {
  retries: { ...ingestionWorkflowStepConfig.retries, delay: "10 seconds" },
};
export interface BirthWorkflowStepConfig {
  readonly retries: {
    readonly limit: number;
    readonly delay: number;
    readonly backoff: "exponential";
  };
  readonly timeout: string;
}
// Explicitly pin Cloudflare's documented defaults, rather than inheriting future provider changes:
// https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/
const birthWorkflowStepConfig: BirthWorkflowStepConfig = {
  retries: { limit: 5, delay: 10_000, backoff: "exponential" },
  timeout: "10 minutes",
};
abstract class WorkflowAdapter extends WorkflowEntrypoint<
  RuntimeEnvironment,
  workflows.WorkflowShellInput
> {
  protected abstract readonly shell: {
    run(input: workflows.WorkflowShellInput): Promise<workflows.WorkflowShellResult>;
  };
  override run(event: WorkflowEvent, step: WorkflowStep): Promise<workflows.WorkflowShellResult> {
    return step.do("portable-runtime-shell", () => this.shell.run(event.payload));
  }
}
const isWakeLimit = (error: unknown) =>
  error instanceof Error && error.message === "activation wake limit reached";

/** Failures that every retry repeats: the pack's own defect, or a stage fenced by a terminal case. */
function deterministicBirthFailure(error: unknown): error is Error {
  return (
    error instanceof WorldGenesisDefectError ||
    (error instanceof ProvisioningStageError && error.status === "failed")
  );
}

function conflictRefusal(error: ProvisioningCaseConflictError): ProvisioningRefusal {
  return { code: "PROVISIONING_CASE_CONFLICT", path: "workflow", message: error.message };
}

abstract class BirthWorkflowAdapter extends WorkflowEntrypoint<
  RuntimeEnvironment,
  LifecycleWorkflowEnvelope
> {
  protected stepConfig(): BirthWorkflowStepConfig {
    return birthWorkflowStepConfig;
  }

  /** The world owner's raises of the pack size limits, from the optional `WORLD_PACK_LIMITS` binding. */
  protected packLimits(): Partial<WorldPackLimits> | undefined {
    const raises = this.env.WORLD_PACK_LIMITS;
    return raises === undefined ? undefined : parseWorldPackLimits(raises);
  }

  protected createProvisioningStore(
    client: PostgreSqlClient,
    _envelope: LifecycleWorkflowEnvelope,
  ): WorldProvisioningStore {
    return new PostgreSqlWorldProvisioningStore(client);
  }

  protected withProvisioningPorts<T>(
    operation: (ports: WorldProvisioningPorts, request: ProvisionWorldRequest) => Promise<T>,
    envelope: LifecycleWorkflowEnvelope,
  ): Promise<T> {
    return withLifecycleWorkflowClient(this.env, async (client) => {
      const request = await new PostgreSqlLifecycleWorkflowStore(client).read(envelope);
      try {
        return await operation(
          {
            store: this.createProvisioningStore(client, envelope),
            genesis: {
              seed: ({ artifact, source }) =>
                seedProvisioningBirth(artifact, source, this.packLimits()),
            },
            decodeResource,
          },
          request,
        );
      } catch (error) {
        // The envelope matched this run's registration, so a conflict refuses this case for good.
        if (error instanceof ProvisioningCaseConflictError) {
          await new PostgreSqlWorldProvisioningStore(client).recordFailure({
            authorization: request.authorization,
            caseId: request.caseId,
            refusal: conflictRefusal(error),
          });
        }
        throw error;
      }
    });
  }

  protected async execute<T>(
    input: unknown,
    operation: (ports: WorldProvisioningPorts, request: ProvisionWorldRequest) => Promise<T>,
  ) {
    const envelope = decodeLifecycleWorkflowEnvelope(input);
    try {
      return await this.withProvisioningPorts(operation, envelope);
    } catch (error) {
      if (error instanceof WorldProvisioningRefusedError) {
        return { version: 1, disposition: "refused", refusal: error.refusal };
      }
      if (error instanceof ProvisioningCaseConflictError) {
        return { version: 1, disposition: "refused", refusal: conflictRefusal(error) };
      }
      if (deterministicBirthFailure(error)) {
        // Workflows fails the step without retrying it.
        // https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/#force-a-workflow-instance-to-fail
        throw new NonRetryableError(`${error.name}: ${error.message}`);
      }
      throw error;
    }
  }
}

export class WorldCatchUpWorkflow extends WorkflowEntrypoint<
  RuntimeEnvironment,
  CatchUpWorkflowEnvelope
> {
  protected stepConfig(): BirthWorkflowStepConfig {
    return birthWorkflowStepConfig;
  }
  protected get metrics(): RuntimeMetrics {
    return analyticsEngineMetrics(this.env.METRICS);
  }

  override async run(event: { readonly payload: CatchUpWorkflowEnvelope }, step: WorkflowStep) {
    const envelope = decodeCatchUpWorkflowEnvelope(event.payload);
    const name = await runtimeRouteName("space", envelope);
    // A step of its own, so an execution counts once, when it starts, however often `run` replays:
    // a launch that failed counts nothing, and a retried or restarted one counts when it runs.
    await step.do("catch-up-started-v1", this.stepConfig(), async () => {
      const { tenantId, worldId } = envelope;
      recordMetric(this.metrics, {
        name: "catch_up_starts",
        tenantId,
        worldId,
        label: "workflow",
        value: 1,
      });
      return { started: true };
    });
    // Native step history is recoverable execution state; each callback reads canonical progress.
    for (let index = 0; ; index += 1) {
      const result = await step.do(
        `catch-up-owner-activation-v1-${index}`,
        this.stepConfig(),
        async () => {
          const owner = ownerObject(this.env, this.env.SPACE_DO, name);
          if (owner.catchUp === undefined) throw new Error("physical catch-up owner required");
          return owner.catchUp(envelope);
        },
      );
      if (result.disposition !== "continue") return result;
    }
  }
}

export class WorldProvisioningWorkflow extends BirthWorkflowAdapter {
  override async run(event: { readonly payload: LifecycleWorkflowEnvelope }, step: WorkflowStep) {
    const envelope = decodeLifecycleWorkflowEnvelope(event.payload);
    const outcome = await step.do("provision-world-to-verified-v1", this.stepConfig(), () =>
      this.execute(envelope, async (ports, request) => {
        await new workflows.WorldProvisioningWorkflow().run(request, ports);
        return { version: 1, disposition: "verified" };
      }),
    );
    if (outcome.disposition === "refused") return outcome;
    const handoff = await step.do("launch-world-readiness-v1", this.stepConfig(), () =>
      reconcileWorldProvisioning(this.env, envelope),
    );
    return { ...outcome, envelope, readinessInstanceId: handoff.readinessInstanceId };
  }
}

export class WorldReadinessWorkflow extends BirthWorkflowAdapter {
  override run(event: { readonly payload: LifecycleWorkflowEnvelope }, step: WorkflowStep) {
    const envelope = decodeLifecycleWorkflowEnvelope(event.payload);
    return step.do("verified-birth-to-ready-v1", this.stepConfig(), () =>
      this.execute(envelope, async (ports, request) => {
        const world = await new workflows.WorldReadinessWorkflow().run(request, ports);
        return { version: 1, disposition: "ready", world };
      }),
    );
  }
}
export class WorldPackUpgradeWorkflow extends WorkflowAdapter {
  protected readonly shell = new workflows.WorldPackUpgradeWorkflow();
}
export class IngestionWorkflow extends WorkflowEntrypoint<
  RuntimeEnvironment,
  IngestionWorkflowParams
> {
  protected stepConfig(): IngestionWorkflowStepConfig {
    return ingestionWorkflowStepConfig;
  }

  /** The index step's retries: each one rechecks whether the index Queue has delivered. */
  protected indexStepConfig(): IngestionWorkflowStepConfig {
    return ingestionIndexStepConfig;
  }

  /** One connection's ports for one step attempt. */
  protected withPorts<T>(operation: (ports: RuntimeIngestionPorts) => Promise<T>): Promise<T> {
    return withIngestionPorts(this.env, operation);
  }

  /**
   * The only ingestion driver: each step attempt re-reads canonical progress, so a run restarted
   * after a crash, with or without its step history, resumes from the request's row.
   */
  override async run(event: { readonly payload: IngestionWorkflowParams }, step: WorkflowStep) {
    const { traceId, ...reference } = event.payload;
    const envelope = decodeIngestionWorkflowEnvelope(reference);
    return withTrace({ traceId }, () => this.executeIngestion(envelope, step));
  }

  private async executeIngestion(envelope: IngestionWorkflowEnvelope, step: WorkflowStep) {
    const workflow = new workflows.IngestionWorkflow();
    const authorization = ingestionSystemAuthorization(envelope);
    for (let index = 0; ; index += 1) {
      const progress = await step.do(`ingestion-read-v2-${index}`, () =>
        this.withPorts(async (ports) => {
          const record = await ports.store.read(authorization, envelope);
          if (record === undefined)
            throw new NonRetryableError(`ingestion request ${envelope.requestId} not found`);
          return { state: record.state, authorityMode: record.authorityMode };
        }),
      );
      const next = ingestionStepFor(progress.state, progress.authorityMode);
      if (next === undefined) {
        // Settle due ends and erase artifacts before optional model work can fail.
        let settled = await step.do(`ingestion-settle-v1-${index}`, this.stepConfig(), () =>
          this.withPorts((ports) => workflow.settle(envelope, ports)),
        );
        // The world's mode, budgets or hook may refuse the optional model work: try it again each
        // hour for a day, then leave the source without it.
        for (let wait = 0, withheld = true; withheld && settled === "available"; wait += 1) {
          withheld = false;
          const name = wait === 0 ? `${index}` : `${index}-wait-${wait}`;
          if (wait > 0) {
            if (wait > 24 || step.sleep === undefined) break;
            await step.sleep(`ingestion-graph-wait-v1-${name}`, 3_600_000);
            settled = await step.do(`ingestion-settle-v1-${name}`, this.stepConfig(), () =>
              this.withPorts((ports) => workflow.settle(envelope, ports)),
            );
            if (settled !== "available") break;
          }
          try {
            // A provider refusal ends the model step; when its recording failed there, the step
            // returns the refusal and only the recording is retried, in a step of its own, so the
            // refused content is never sent to a provider again (issue 270).
            const refusal = await step.do(
              `ingestion-graph-extract-v1-${name}`,
              this.stepConfig(),
              () =>
                this.withPorts(async (ports) => {
                  try {
                    await workflow.step(envelope, ports);
                    return null;
                  } catch (error) {
                    if (error instanceof UnrecordedGraphProviderRefusal)
                      return { policyVersion: error.policyVersion, pending: error.pending };
                    if (error instanceof UsageRefused) return "withheld" as const;
                    throw error;
                  }
                }),
            );
            if (refusal === "withheld") withheld = true;
            else if (refusal !== null)
              await step.do(`ingestion-graph-refusal-v1-${name}`, this.stepConfig(), () =>
                this.withPorts(async (ports) => {
                  const record = await ports.store.read(authorization, envelope);
                  if (record === undefined || ports.graphRefusal === undefined)
                    throw new NonRetryableError(
                      `ingestion request ${envelope.requestId} cannot record its graph refusal`,
                    );
                  await ports.graphRefusal(record, refusal.policyVersion, refusal.pending);
                }),
              );
          } finally {
            // An end may have become due while the model was running.
            settled = await step.do(
              `ingestion-settle-after-extract-v1-${name}`,
              this.stepConfig(),
              () => this.withPorts((ports) => workflow.settle(envelope, ports)),
            );
          }
        }
        return { version: 1, state: settled } as const;
      }
      let withheld: string | null;
      try {
        withheld = await step.do(
          `ingestion-${next}-v1-${index}`,
          next === "index" ? this.indexStepConfig() : this.stepConfig(),
          () =>
            this.withPorts(async (ports) => {
              // An attempt whose transition committed before it crashed leaves the next step to the
              // next iteration, so this step's retries and failure stay this step's.
              const record = await ports.store.read(authorization, envelope);
              if (
                record === undefined ||
                ingestionStepFor(record.state, record.authorityMode) !== next
              )
                return null;
              try {
                await workflow.step(envelope, ports);
                return null;
              } catch (error) {
                if (error instanceof UsageRefused) return error.message;
                throw error;
              }
            }),
        );
      } catch (error) {
        // An uncertain command result can have a committed receipt. The sweep resumes publication
        // with the same command ID instead of terminating while the outcome is still unknown.
        if (progress.state === "observation_recorded") throw error;
        // `failed` when the step's attempts are spent; a later state when the last attempt committed
        // but its reply was lost, and the run carries on from it. If this write cannot be made either,
        // the instance errors with the request open, and the scheduled sweep restarts it.
        // A failed request is settled by the next iteration (it may have stored an artifact).
        await step.do(`ingestion-fail-${next}-v1-${index}`, () =>
          this.withPorts((ports) => workflow.fail(envelope, ports, next)),
        );
        continue;
      }
      // The request stays open, so the scheduled sweep tries it again.
      if (withheld !== null) throw new Error(withheld);
    }
  }
}
const consolidationStepConfig: BirthWorkflowStepConfig = {
  retries: { limit: 3, delay: 1_000, backoff: "exponential" },
  // A decision step can contain 64 bounded gateway calls (at most five seconds each).
  timeout: "10 minutes",
};

export class ConsolidationWorkflow extends WorkflowEntrypoint<
  RuntimeEnvironment,
  ConsolidationWorkflowEnvelope
> {
  /** The native fixture replaces just the model availability, leaving the workflow and SQL real. */
  protected decisionAdapter(): DecisionAdapter | undefined {
    return undefined;
  }

  override async run(
    event: { readonly payload: ConsolidationWorkflowEnvelope },
    step: WorkflowStep,
  ) {
    return withTrace({ traceId: freshTraceId() }, async () => {
      const envelope = decodeConsolidationWorkflowEnvelope(event.payload);
      const workflow = new workflows.ConsolidationWorkflow();
      const connect = runtimeConnection(this.env);
      let state: ConsolidationJobState = "requested";
      for (const next of CONSOLIDATION_STEPS) {
        try {
          state = await step.do(`consolidation-${next}-v1`, consolidationStepConfig, () =>
            withConsolidationPorts(
              this.env,
              connect,
              envelope,
              this.decisionAdapter(),
              async (ports) => (await workflow.step(envelope, ports, next)).state,
              undefined,
              (client) => composePrivateArtifactStore(this.env, client),
            ),
          );
        } catch {
          state = await step.do(`consolidation-fail-${next}-v1`, consolidationStepConfig, () =>
            withConsolidationStore(connect, (store) => workflow.fail(envelope, { store }, next)),
          );
        }
        if (consolidationStepFor(state) === undefined) break;
      }
      return { version: 1, state } as const;
    });
  }
}
/** The fork pins the preview cut before waiting across deployments. */
export class AuthoringWorkflow extends WorkflowEntrypoint<
  RuntimeEnvironment,
  AuthoringWorkflowRequest
> {
  override async run(
    event: { readonly payload: AuthoringWorkflowRequest },
    step: WorkflowStep & {
      waitForEvent(
        name: string,
        options: { type: string; timeout: string },
      ): Promise<{ payload: unknown }>;
    },
  ) {
    const input = decodeAuthoringWorkflowRequest(event.payload);
    const drive = (phase: "fork" | "apply" | "abandon") =>
      step.do(`authoring-${phase}-v1`, birthWorkflowStepConfig, async () => {
        try {
          const snapshot = await withLifecycleWorkflowClient(this.env, (storeClient) =>
            withLifecycleWorkflowClient(this.env, (client) =>
              new workflows.AuthoringWorkflow().run(input, {
                store: new PostgreSqlAuthoringWorkflowStore(storeClient),
                client,
                membership: composeRuntime(this.env).authentication.world,
                now: () => BigInt(clockNow()),
                durablePhase: phase,
                stopAtPreviewReady: true,
              }),
            ),
          );
          return snapshot.state;
        } catch (error) {
          // A fork refusal is recorded under the step's fork request ID, so every retry replays it:
          // fail the step without retrying, as for a deterministic birth failure.
          if (error instanceof ForkRefusedError)
            throw new NonRetryableError(`${error.name}: ${error.message}`);
          throw error;
        }
      });
    const state = await drive("fork");
    if (state !== "preview_applying") return { version: 1, state };
    try {
      const resume = await step.waitForEvent("authoring-resume-v1", {
        type: "resume",
        timeout: "7 days",
      });
      if (resume.payload !== input.applicationRunId)
        throw new NonRetryableError("authoring run mismatch");
    } catch (error) {
      await drive("abandon");
      throw error;
    }
    return { version: 1, state: await drive("apply") };
  }
}
export class AgentJobWorkflow extends WorkflowAdapter {
  protected readonly shell = new workflows.AgentJobWorkflow();
}
type TransferInput = workflows.WorkflowShellInput & {
  readonly wave3?: Pick<RouteCheckpoint, "candidate" | "nonce">;
};
export class TransferRecoveryWorkflow extends WorkflowEntrypoint<
  RuntimeEnvironment,
  TransferInput
> {
  override async run(
    event: { readonly payload: TransferInput },
    step: WorkflowStep & {
      waitForEvent(
        name: string,
        options: { type: string; timeout: string },
      ): Promise<{ payload: unknown }>;
    },
  ) {
    const probe = event.payload.wave3;
    if (!probe)
      return step.do("portable-runtime-shell", () =>
        new workflows.TransferRecoveryWorkflow().run(event.payload),
      );
    // A replay returns the stored value without executing this invocation's callback.
    let wroteCheckpoint = false;
    const saved = await step.do("deployment-checkpoint", async () => {
      wroteCheckpoint = true;
      const version =
        this.env.PROVIDER_ENVIRONMENT === "local"
          ? "hosted only"
          : this.env.QUALIFICATION_VERSION?.id;
      if (!version) throw new Error("Missing deployment version");
      return `${probe.candidate}:${probe.nonce}:${version}`;
    });
    // Use the native 24-hour event window for the operator to redeploy.
    const resumed = await step.waitForEvent("deployment", {
      type: "redeployed",
      timeout: "24 hours",
    });
    if (resumed.payload !== probe.nonce) throw new Error("Mismatched deployment event");
    return wroteCheckpoint ? "continued" : `replayed:${saved}:${resumed.payload}`;
  }
}

function keepWork(state: { waitUntil(work: Promise<unknown>): void }, work: Promise<unknown>) {
  state.waitUntil(retainWork(work));
}
