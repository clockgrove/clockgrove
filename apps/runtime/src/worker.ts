import {
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  BranchRefusedError,
  broughtReceipt,
  CanonicalNodeError,
  commonsReceipt,
  computePayloadHash,
  damageReceipt,
  decodeVisitorTransition,
  encodeCanonicalNode,
  examinedReceipt,
  fasteningReceipt,
  freeTextRefusal,
  type HeldWords,
  type IdentityLinkPort,
  isRuleControlCommand,
  isVisitorCommand,
  type Journal,
  JournalRevisionConflictError,
  JournalRouteNotFoundError,
  mediaReceipt,
  OPTIONS_UNCHANGED,
  PartitionStateIntegrityError,
  READ_HOLDINGS,
  type RuntimeAuthorizationDenial,
  type RuntimeLogEvent,
  type RuntimeLogger,
  type RuntimeLogIds,
  type RuntimeLogOutcome,
  type RuntimeResponseCode,
  rejectionCode,
  runtimeLogRecord,
  type SafetyRuleName,
  SpeechNeedsCheck,
  soundCue,
  soundReceipt,
  speechReceipt,
  VISITOR_ANSWER,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_DECISION,
  VISITOR_EXAMINED,
  VISITOR_FASTENING,
  VISITOR_HEARING,
  VISITOR_HOLDING,
  VISITOR_JOIN,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_SENSE,
  VISITOR_SHOVE,
  VISITOR_SOUND,
  VISITOR_SPEECH,
  VISITOR_TEAR,
  VISITOR_TRANSITION,
  VISITOR_USE,
  VISITOR_WRITE,
  type VisitorOffer,
  type VisitorRefereePayload,
  type VisitorUsePayload,
  validSpeechText,
  validWriting,
  type WorldCommandResult,
  WorldContinuationPendingError,
  WRITING_LENGTH,
  withoutBeliefs,
  withoutGames,
} from "@clockgrove/application";
import {
  type ActorHouseholdRequest,
  type ActorHouseholdView,
  type ActorMuteRequest,
  type ActorMuteView,
  type AuthoringWorkflowRequest,
  type AuthoringWorkflowView,
  authoredSources,
  type BringingCap,
  type BringingPolicy,
  type BrowserScope,
  type ChangeViewedSpace,
  type ClientViewTrace,
  type CommandId,
  CommandIdempotencyInvariantError,
  type ContextInspection,
  type ContextInspectRequest,
  ContractDecodeError,
  type ConversationSession,
  type CreatePreviewPair,
  type DecisionCognitionRequest,
  type DecisionCognitionView,
  type DecisionCounterfactualRequest,
  type DocumentChangeRequest,
  type DocumentReadRequest,
  type DocumentVersionView,
  decodeCanonicalNode,
  decodeOpaqueId,
  type EcologyObservation,
  type EntitySelection,
  type EntitySelectionRequest,
  type Flashback,
  type FlashbackMarks,
  type FlashbackMarksRequest,
  type FollowDisposition,
  type GraphTraversal,
  type IngestionDeletionRequestInput,
  type IngestionRequestInput,
  type LivingScene,
  type MediaKind,
  type PairedPreviewAdvanceRequest,
  type PairedPreviewAdvanceResult,
  type PreviewActivityReceipt,
  type PreviewActivityRequest,
  type PreviewDecisionComparison,
  type PreviewDecisionComparisonRequest,
  type PreviewPairHandles,
  type PreviewRuleExperiment,
  type PrincipalId,
  type RecordedWhy,
  type ResidentHistory,
  type ResidentHistoryRequest,
  type RuleFiringReadRequest,
  type RuleFiringView,
  type RunInspectRequest,
  type RunSearch,
  type RunSearchRequest,
  type RunWalk,
  type SceneInterest,
  type SettingsTargetRequest,
  type SpaceId,
  type StartAuthoringWorkflowRequest,
  type TalkReceipt,
  type UsageAdmissionHookRegistration,
  type UsageAdmissionHookRequest,
  type UsageBudgetList,
  type UsageBudgetRequest,
  type UsagePage,
  type UsageQueryRequest,
  type UsageWebhookRegistration,
  type UsageWebhookRequest,
  type VoiceMode,
  type WorldAwaySummary,
  type WorldDayFeed,
  type WorldDirectory,
  type WorldMembershipId,
  type WorldModeRequest,
  type WorldModeState,
  type WorldOfferList,
  type WorldOfferRequest,
  type WorldPersonaId,
  type WorldStatus,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type { UseCondition, WorldState } from "@clockgrove/domain";
import {
  ALOUD_LINE,
  currentTrace,
  freshTraceId,
  type ResidentLines,
  WorldModeRefusedError,
  withTrace,
} from "@clockgrove/persistence";
import type { ActivationOwners } from "./activation-routes.js";
import { type AnswerLine, answerFields } from "./answer-lines.js";
import { type AttemptDetails, attemptSpeech, freshAttempts } from "./attempt-envelope.js";
import type { CanonicalRuntimeStateSource } from "./canonical-state.js";
import { nowDate } from "./clock.js";
import { consoleRuntimeLogger } from "./cloudflare-logs.js";
import type { CognitionChangeOutcome } from "./cognition.js";
import {
  ConversationRefusedError,
  type ConversationStores,
  lastTalkFrame,
  type TurnOwners,
} from "./conversations.js";
import type { CostTotals } from "./cost-totals.js";
import type { DeliveryStores } from "./delivery-routes.js";
import type { FlashbackInput } from "./flashback.js";
import type { GraphTraversalInput } from "./graph-inspector.js";
import { placeReads } from "./guest-citations.js";
import { isGuestCredentialPrincipal } from "./guest-shared.js";
import {
  DECLINED_LINE,
  decodeGuestTalkRequest,
  guestSaidId,
  guestTalkId,
  guestThread,
  guestTurnContext,
  linesClaiming,
  moderationReason,
  residentAct,
  sourcesSaid,
  spokenLines,
  UNHEARD_REASON,
} from "./guest-talk.js";
import type { IngestionAccepted } from "./ingestion.js";
import {
  type CausalEntryInput,
  type CausalEntryView,
  OBSERVE_GRANT,
  type RuntimeActionInput,
  type RuntimeOperatorActionOutcome,
  type RuntimeStateInput,
  type RuntimeStateView,
} from "./inspector.js";
import type { JournalInput, JournalPage } from "./journal-inspector.js";
import { MemoryRuntimeLocalStorage } from "./local-storage.js";
import { OwnerMailboxError } from "./mailbox.js";
import type { McpRuntimePort } from "./mcp.js";
import type { ModelCallPage, ModelCallSearch } from "./model-calls.js";
import type { ModelCostQuery } from "./model-costs.js";
import type { ModelRerun, RerunBudget } from "./model-rerun.js";
import {
  assertSelection,
  DayFeedRefusedError,
  EntitySelectionUnavailableError,
} from "./observation.js";
import type { OwnerWorldPage, OwnerWorldQuery } from "./owner-worlds.js";
import { SpaceDO } from "./owners.js";
import {
  PERSONAL_DETAILS_HEADER,
  type PersonalDetailsPort,
  type PreparedJudgement,
  personalDetailsCall,
  personalDetailsDoor,
  personalDetailsJudged,
  personalDetailsSeen,
} from "./personal-details.js";
import { countPlay } from "./play-metrics.js";
import type { Openable } from "./player-media.js";
import type {
  PolicyBindingRetirementView,
  PolicyBindingRetireRequest,
  PolicyBindingsRequest,
  PolicyBindingsView,
} from "./policy-bindings.js";
import type { PrivateWorldsPort } from "./private-worlds.js";
import { mayHoldPurchaseGrant, PURCHASE_GRANT } from "./purchases.js";
import { withRequestTrace } from "./request-trace.js";
import type { GrantRight, Route, RouteBindings } from "./routes/group.js";
import { playOperationFor } from "./routes/play.js";
import { routeFor } from "./routes/registered.js";
import {
  authenticationRefusal,
  BodyTooLargeError,
  failure,
  holdsOperateGrant,
  jsonResponse,
  loggableIds,
  ownerInterrupted,
  type RequestNote,
  readBoundedJson,
  readBoundedText,
  readMetadata,
  refusal,
  type SpeechReferral,
  withSpeechReferral,
  worldResultStatus,
} from "./routes/requests.js";
import type { VisitorReads } from "./routes/visitor-read.js";
import {
  findSensitiveText,
  SENSITIVE_TEXT_STATUS,
  screenSensitiveText,
  sensitiveTextRefusal,
} from "./sensitive-text.js";
import type {
  IdentifiedRuntimeRequest,
  RuntimeRequestMetadata,
  TrustedRuntimeRequestAuthenticator,
} from "./trusted-composition.js";
import type { RuntimeInstanceId, RuntimeScope } from "./types.js";
import type { ClientViewInput } from "./view-trace.js";
import { visitorText } from "./visitor-text.js";
import { VISITOR_DENIED } from "./visitors.js";
import {
  type ActScreening,
  type AddressedLine,
  AddressRefused,
  assertReadsHoldings,
  authorizeVisitorReceipt,
  decodeWorldCommandInput,
  generatedId,
  isBranchPhysicalCommand,
  mayWriteBranch,
  movedTheClock,
  type PrepareBuiltOptions,
  type PreparedBuiltCommand,
  type PreparedCommandFields,
  privateVisitorReceipt,
  refuseOnlooker,
  runtimeFailureClass,
  runtimeFailureDetail,
  unplacedDenial,
  WorldCatchingUpError,
  type WorldCommandInput,
  WorldOwnerFailedError,
  WorldOwnerUnavailableError,
  worldCommandGrant,
} from "./world-commands.js";
import type { WorldNewsPort } from "./world-news.js";

export interface RuntimeRequestAuthenticator {
  /** Returns a context established by the trusted composition boundary. */
  authenticate(request: Request): Promise<TrustedContext>;
}

export interface RuntimeOwnerBindings extends RouteBindings {
  recordInspection?(inspection: InspectionOutcome, status: number): Promise<void>;
  readonly startAuthoringWorkflow?: (
    request: StartAuthoringWorkflowRequest,
    context: TrustedContext,
    mode: "start" | "resume" | "archive" | null,
  ) => Promise<AuthoringWorkflowView & { providerStatus?: string }>;
  readonly authoringWorkflow?: (
    request: AuthoringWorkflowRequest,
    context: TrustedContext,
  ) => Promise<AuthoringWorkflowView>;
  readonly mcp?: McpRuntimePort | undefined;
  readonly mcpStrictlyPublic?: () => boolean;
  readonly sceneConnection?: (
    scope: RuntimeScope,
    context: TrustedContext,
    interest: SceneInterest,
    credentialPrincipal: PrincipalId,
  ) => Promise<Response>;
  /** Worlds people start and enter by invitation; absent, their routes answer 503. */
  readonly privateWorlds?: PrivateWorldsPort;
  /** Members' own agreements to be told of news; absent, their route answers 503. */
  readonly worldNews?: WorldNewsPort;
  /** Management's identity links (`IDENTITY_LINK_ROUTE`); absent, linking answers 503. */
  readonly identityLinking?: IdentityLinkPort | undefined;
  /** Signs and checks scene stream connection tickets; absent, the exchange and the join answer 503. */
  readonly connectionTickets?: { readonly secret: string };
  /** Holds heard text with real personal details (issue 1889); absent, nothing is judged. */
  readonly personalDetails?: PersonalDetailsPort;
  /** Private help returned only to the person submitting this line. */
  readonly speechReferral?: (
    scope: RuntimeScope,
    context: TrustedContext,
    commandId: CommandId,
    message: string,
    prepared?: PreparedJudgement,
  ) => Promise<SpeechReferral | undefined>;
  /** The world's enabled safety rules (`SAFETY_RULES`); `invalid` refuses what a rule could cover. */
  readonly safetyRules?: readonly SafetyRuleName[] | "invalid";
  /** The installed pack's allowed media kinds, read on each Settings read; absent, the world declares none. */
  readonly allowedMedia?: (
    scope: RuntimeScope,
    context: TrustedContext,
  ) => Promise<readonly MediaKind[]>;
  /** The media kinds the installed pack grants a shared-space guest, whose token carries no grant. */
  readonly guestMedia?: (
    scope: RuntimeScope,
    context: TrustedContext,
  ) => Promise<readonly MediaKind[]>;
  /** The installed pack's bringing rules, read on each Settings read; absent or undefined, none. */
  readonly bringing?: (
    scope: RuntimeScope,
    context: TrustedContext,
  ) => Promise<BringingPolicy | undefined>;
  /** The deployment's bringing cap (`BRING_MEDIA`); `invalid` reports level off. */
  readonly bringingCap?: BringingCap | "invalid" | undefined;
  /** What the caller's own play of the last few minutes opened (`openedMedia`). */
  readonly openedMedia?: (
    scope: RuntimeScope,
    context: TrustedContext,
    event: string,
  ) => Promise<Openable | undefined>;
  /** Names a writing's checked words, which its command carries only as that id. */
  readonly writings?: {
    /** The id that stands for a command's words, and only for those (`heldWordsId`). */
    id(kind: "writing" | "attempt", commandId: string, words: string): Promise<string>;
  };
  /** Erases the file and words of a thing just torn up; what fails is tried again by the cron. */
  readonly eraseTorn?: (thing: string) => Promise<void>;
  readonly observation?: {
    observe(scope: BrowserScope, context: TrustedContext): Promise<LivingScene>;
    structuralRelationships?(
      scope: BrowserScope,
      context: TrustedContext,
    ): Promise<{
      version: 1;
      relationships: readonly import("@clockgrove/domain").StructuralRelationship[];
    }>;
    speaker?(
      input: EntitySelectionRequest,
      context: TrustedContext,
      guestRoom: boolean,
    ): Promise<Pick<EntitySelection["physical"], "lifecycle" | "conversationMode"> | undefined>;
    select?(
      input: EntitySelectionRequest,
      context: TrustedContext,
      guestRoom?: boolean,
    ): Promise<EntitySelection>;
    residentHistory?(
      input: ResidentHistoryRequest,
      context: TrustedContext,
    ): Promise<ResidentHistory>;
    ecology?(scope: BrowserScope, context: TrustedContext): Promise<EcologyObservation>;
    /** The canonical clock and recent material feed, under the scene's authority. */
    status?(scope: BrowserScope, context: TrustedContext): Promise<WorldStatus>;
    dayFeed?(scope: BrowserScope, day: bigint, context: TrustedContext): Promise<WorldDayFeed>;
    summary?(
      scope: BrowserScope,
      context: TrustedContext,
      readThroughEventId?: import("@clockgrove/contracts").EventId,
      afterEventId?: import("@clockgrove/contracts").EventId,
    ): Promise<WorldAwaySummary>;
    /** The canonical state a public Say's audience is resolved over. */
    state?(scope: BrowserScope, context: TrustedContext): Promise<WorldState>;
    /** The journaled moments that changed a surface's zones, for flashback entry points. */
    marks?(request: FlashbackMarksRequest, context: TrustedContext): Promise<FlashbackMarks>;
  };
  /** Decides a viewed-space change; null answers success without a selection. */
  readonly changeViewedSpace?: (
    request: ChangeViewedSpace,
    authorize: (scope: BrowserScope) => Promise<TrustedContext>,
  ) => Promise<FollowDisposition | null>;
  /** The scope's arrival readiness, or undefined when the principal may not observe it. */
  readonly worldReadiness?: (
    principalId: PrincipalId,
    scope: BrowserScope,
  ) => Promise<"ready" | "provisioning" | "failed" | undefined>;
  /** The authenticated principal's observable scopes, under `runtime:world-observe` per row. */
  readonly worldDirectory?: (
    principalId: import("@clockgrove/contracts").PrincipalId,
  ) => Promise<WorldDirectory>;
  getSpace(routeName: string, scope: RuntimeScope): SpaceDO;
  /**
   * The canonical journal, when the bindings expose it. The Worker uses it, without creating an
   * owner, to answer exact retries of decided commands before authorization and to record
   * authorization denials.
   */
  readonly journal?: Journal;
  readonly worldCommands?: VisitorReads & {
    /** Owner checks the audience under lock and rolls back with SpeechNeedsCheck for a listener. */
    submitUnheard?(
      input: WorldCommandInput,
      context: TrustedContext,
      placed?: boolean,
    ): Promise<WorldCommandResult>;
    loadJoin?(input: WorldCommandInput, context: TrustedContext): Promise<void>;
    previewVisitor?(
      input: WorldCommandInput,
      context: TrustedContext,
      placed?: boolean,
    ): ReturnType<import("./world-commands.js").PostgreSqlCommandOwner["previewVisitor"]>;
    prepare(
      input: WorldCommandInput,
      principalId: import("@clockgrove/contracts").PrincipalId,
      screening?: ActScreening,
      authorize?: () => Promise<TrustedContext>,
    ): Promise<
      {
        readonly ready: boolean;
        readonly tenantMember: boolean;
        readonly stored?: WorldCommandResult;
        /** The space's mode, read for a command not yet decided (0085). */
        readonly mode?: WorldModeState;
        /** Its live place was found with the rest, so `submit` need not ask for it (issue 2051). */
        readonly placed?: true;
      } & Pick<
        PreparedBuiltCommand,
        | "wordHistory"
        | "introductions"
        | "passed"
        | "resumeWords"
        | "installation"
        | "authored"
        | "branchMember"
        | "judgement"
      >
    >;
    submit(
      input: WorldCommandInput,
      context: TrustedContext,
      placed?: boolean,
    ): Promise<WorldCommandResult>;
    /** The sensitive-looking values the world's installed pack wrote, read as the caller; absent, none are exempt. */
    authoredSensitiveValues?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): Promise<ReadonlySet<string>>;
    /** The line a resident's author wrote for when it has no other answer. */
    plainLine?(scope: RuntimeScope, context: TrustedContext, actorId: string): Promise<string>;
    /** What a resident said to the caller aloud before the caller's own line `said`, and which lines made `claims`. */
    saidBefore?(
      context: TrustedContext,
      said: WorldCommandResult["events"][number],
      actorId: string,
      claims: readonly string[],
    ): Promise<ResidentLines>;
    /** Prepares a command the server builds, in one connection (`PostgreSqlCommandOwner`). */
    prepareBuilt?(
      scope: RuntimeScope,
      principalId: import("@clockgrove/contracts").PrincipalId,
      commandId: import("@clockgrove/contracts").CommandId,
      build: (fields: PreparedCommandFields) => WorldCommandInput,
      options?: PrepareBuiltOptions,
      authorize?: () => Promise<TrustedContext>,
    ): Promise<PreparedBuiltCommand>;
    deny(
      input: WorldCommandInput,
      principalId: import("@clockgrove/contracts").PrincipalId,
      denial: RuntimeAuthorizationDenial,
    ): Promise<WorldCommandResult>;
  };
  /**
   * The audited causal-chain inspector; every authorized or refused access writes one audit row. It
   * checks each read's grant and ceiling itself: `recordedWhy` is the only observation read.
   */
  readonly inspector?: AuditedPort<CausalEntryInput, CausalEntryView> & {
    recordedWhy(input: CausalEntryInput, context: TrustedContext): Promise<RecordedWhy>;
  };
  /** Private conversations; absent when no artifact keyring is bound, so they fail closed. */
  readonly conversations?: ConversationStores;
  readonly prepareConversationPartition?: (
    context: TrustedContext,
    scope: BrowserScope,
  ) => Promise<void>;
  /** The actor owners that run Talk turns (`ActorAgentDO`); absent, Talk fails closed too. */
  readonly turns?: TurnOwners;
  readonly activations?: ActivationOwners;
  readonly deliveries?: DeliveryStores;
  readonly readActorMute?: (
    input: SettingsTargetRequest,
    context: import("@clockgrove/contracts/trusted").TrustedExecutionContext,
  ) => Promise<boolean>;
  /** The viewer's own client view traced, under the observe grant and the inspector audit. */
  readonly viewTrace?: AuditedPort<ClientViewInput, ClientViewTrace>;
  /**
   * Flashbacks (issue 273): an entry's moment replayed read-only from the journal with its recorded
   * context and causes, under the observe grant and the inspector's audit and rate limit.
   */
  readonly flashback?: AuditedPort<FlashbackInput, Flashback>;
  /** Run walks and metadata search, under the inspector's grant, limit and audit (0036). */
  readonly runs?: {
    readonly walk: AuditedPort<RunInspectRequest, RunWalk>;
    readonly counterfactual?: AuditedPort<DecisionCounterfactualRequest, unknown>;
    readonly search: AuditedPort<RunSearchRequest, RunSearch>;
    readonly ownerWorlds?: AuditedPort<OwnerWorldQuery, OwnerWorldPage>;
    readonly modelCosts?: AuditedPort<ModelCostQuery, CostTotals>;
    readonly modelCalls?: AuditedPort<ModelCallSearch, ModelCallPage>;
    readonly rerun?: AuditedPort<ModelRerun, unknown>;
    readonly rerunBudget?: AuditedPort<RerunBudget, unknown>;
  };
  /** Usage events by player and time window (0076), under the inspector's grant, limit and audit. */
  readonly usage?: AuditedPort<UsageQueryRequest, UsagePage>;
  /** The world debugger's journal window and replay (0080), under the inspector's grant and audit. */
  readonly journalPages?: AuditedPort<JournalInput, JournalPage>;
  /** The world graph's bounded traversal (0100), under the inspector's grant, limit and audit. */
  readonly graphTraversal?: AuditedPort<GraphTraversalInput, GraphTraversal>;
  /** Registers the caller's scoped usage webhook. */
  readonly usageWebhooks?: AuditedPort<UsageWebhookRequest, UsageWebhookRegistration>;
  /** Sets a budget of the caller's space (0084); needs `runtime:world-operate`. */
  readonly usageBudgets?: AuditedPort<UsageBudgetRequest, UsageBudgetList>;
  /** Registers the space's scoped admission hook. */
  readonly usageAdmissionHooks?: AuditedPort<
    UsageAdmissionHookRequest,
    UsageAdmissionHookRegistration
  >;
  /** Sets the space's mode (0085); needs `runtime:world-operate`. */
  readonly worldModes?: AuditedPort<WorldModeRequest, WorldModeState>;
  readonly previewActivity?: AuditedPort<PreviewActivityRequest, PreviewActivityReceipt>;
  /** Sets or withdraws an offer of the space (0086); needs `runtime:world-purchase`. */
  readonly worldOffers?: AuditedPort<WorldOfferRequest, WorldOfferList>;
  /** Context manifests and governed actor documents (0037), audited like the run inspector. */
  readonly policyBindings?: AuditedPort<PolicyBindingsRequest, PolicyBindingsView>;
  readonly policyBindingRetire?: AuditedPort<
    PolicyBindingRetireRequest,
    PolicyBindingRetirementView
  >;
  readonly cognition?: {
    readonly context: AuditedPort<ContextInspectRequest, ContextInspection>;
    readonly read: AuditedPort<DocumentReadRequest, DocumentVersionView>;
    readonly change: AuditedPort<DocumentChangeRequest, CognitionChangeOutcome>;
    /** Operator mutes (issue 374, G8); absent in compositions that predate it, so it fails closed. */
    readonly mute?: AuditedPort<ActorMuteRequest, ActorMuteView>;
  };
  /**
   * One routine decision's cognition chain (issue 499) under `runtime:world-inspect`, its content
   * only under `private_cognition`; audited and rate limited as the causal inspector.
   */
  readonly decisionCognition?: AuditedPort<DecisionCognitionRequest, DecisionCognitionView>;
  readonly forkPreviewPair?: (
    input: CreatePreviewPair,
    parent: TrustedContext,
  ) => Promise<PreviewPairHandles>;
  readonly preparePreviewExperiment?: (
    input: PreviewRuleExperiment,
    parent: TrustedContext,
  ) => ReturnType<typeof import("./preview-experiment.js").preparePreviewExperiment>;
  readonly fastForwardPreview?: (
    input: PairedPreviewAdvanceRequest,
    parent: TrustedContext,
    branches: readonly [TrustedContext, TrustedContext],
    runFixture?: import("./preview-fast-forward.js").RunPairedFixture,
  ) => Promise<PairedPreviewAdvanceResult>;
  readonly previewComparison?: AuditedPort<
    PreviewDecisionComparisonRequest,
    PreviewDecisionComparison
  >;
  readonly actorHousehold?: AuditedPort<ActorHouseholdRequest, ActorHouseholdView>;
  readonly ruleFirings?: AuditedPort<RuleFiringReadRequest, RuleFiringView>;
  /** The audited runtime-state inspector, under the same grant, limit and audit. */
  readonly runtimeState?: AuditedPort<RuntimeStateInput, RuntimeStateView>;
  /** The audited operator actions under `runtime:world-operate`. */
  readonly operator?: AuditedPort<RuntimeActionInput, RuntimeOperatorActionOutcome>;
  /** Source ingestion requests (#544) under `runtime:world-ingest`. */
  readonly ingestion?: AuditedPort<IngestionRequestInput, IngestionAccepted>;
  /** A requester's deletion of its source (#544), under `runtime:world-ingest`. */
  readonly ingestionDeletion?: AuditedPort<IngestionDeletionRequestInput, IngestionAccepted>;
}

/** An authorized read or action, and the record of its refusal. */
export interface AuditedPort<I, O> {
  inspect(input: I, context: TrustedContext): Promise<O>;
  deny(
    input: I,
    principalId: import("@clockgrove/contracts").PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ): Promise<void>;
}

export class LocalRuntimeOwnerBindings implements RuntimeOwnerBindings {
  private readonly owners = new Map<string, SpaceDO>();
  private readonly storage = new Map<string, MemoryRuntimeLocalStorage>();

  constructor(
    private readonly canonical: CanonicalRuntimeStateSource,
    readonly journal: Journal,
  ) {}

  getSpace(routeName: string, scope: RuntimeScope): SpaceDO {
    let owner = this.owners.get(routeName);
    if (owner === undefined) {
      const storage = this.storage.get(routeName) ?? new MemoryRuntimeLocalStorage();
      this.storage.set(routeName, storage);
      owner = new SpaceDO({
        scope,
        routeName,
        runtimeInstanceId: `local:${routeName}` as RuntimeInstanceId,
        storage,
        canonical: this.canonical,
        journal: this.journal,
      });
      this.owners.set(routeName, owner);
    }
    return owner;
  }

  destroyRuntimeLocalState(routeName: string): void {
    this.storage.get(routeName)?.destroy();
    this.owners.delete(routeName);
  }

  seedRuntimeLocalState(
    routeName: string,
    state: Parameters<MemoryRuntimeLocalStorage["seedStale"]>[0],
  ): void {
    const storage = this.storage.get(routeName) ?? new MemoryRuntimeLocalStorage();
    storage.seedStale(state);
    this.storage.set(routeName, storage);
    this.owners.delete(routeName);
  }
}

/** The outcome each stable error code stands for, when no command outcome was set. */
const CODE_OUTCOMES: Readonly<Record<RuntimeResponseCode, RuntimeLogOutcome>> = {
  authentication_refused: "refused",
  "world-gone": "refused",
  "guest-signed-in": "refused",
  authorization_refused: "refused",
  invalid_noop_command: "refused",
  request_too_large: "refused",
  invalid_world_command: "refused",
  invalid_inspection_request: "refused",
  world_not_ready: "refused",
  timeline_missing: "refused",
  timeline_other_world: "refused",
  branch_partition_missing: "refused",
  branch_archived: "refused",
  branch_apply_failed: "refused",
  branch_apply_pending: "conflict",
  branch_stopped: "refused",
  preview_control_conflict: "conflict",
  branch_event_limit: "refused",
  compare_too_large: "refused",
  branch_clock_running: "conflict",
  branch_run_cancelled: "refused",
  branch_run_complete: "conflict",
  branch_run_conflict: "conflict",
  branch_run_mode_refused: "refused",
  branch_run_paused: "conflict",
  branch_base_incomplete: "conflict",
  manifest_hash_mismatch: "failed",
  branch_base_mismatch: "failed",
  space_not_found: "refused",
  command_not_found: "refused",
  event_not_found: "refused",
  schedule_not_found: "refused",
  run_not_found: "refused",
  rule_firing_not_found: "refused",
  manifest_not_found: "refused",
  document_not_found: "refused",
  policy_binding_not_found: "refused",
  decision_not_found: "refused",
  conversation_not_found: "refused",
  inspection_rate_limited: "refused",
  graph_node_not_found: "refused",
  graph_depth_exceeded: "refused",
  graph_node_cap_exceeded: "refused",
  graph_edge_type_unknown: "refused",
  graph_deadline_exceeded: "refused",
  stale_epoch: "conflict",
  noop_command_conflict: "conflict",
  world_command_conflict: "conflict",
  command_id_reused: "conflict",
  world_continuation_pending: "conflict",
  world_mode_refused: "refused",
  purchase_not_granted: "refused",
  world_catching_up: "unavailable",
  owner_unavailable: "unavailable",
  database_unavailable: "unavailable",
  owner_mailbox_full: "unavailable",
  owner_mailbox_expired: "unavailable",
  owner_mailbox_timeout: "unavailable",
  place_overloaded: "unavailable",
  inspector_unavailable: "unavailable",
  durable_state_corrupt: "failed",
  noop_command_failed: "failed",
  world_command_failed: "failed",
  inspection_failed: "failed",
  invalid_runtime_action: "refused",
  message_not_found: "refused",
  publication_not_failed: "refused",
  owner_not_found: "refused",
  owner_already_near: "refused",
  owner_none_nearer: "refused",
  owner_busy: "refused",
  message_not_published: "refused",
  runtime_action_rate_limited: "refused",
  runtime_action_unavailable: "unavailable",
  runtime_action_failed: "failed",
  invalid_ingestion_request: "refused",
  unsupported_media_type: "refused",
  source_too_large: "refused",
  audio_too_long: "refused",
  ingestion_request_conflict: "conflict",
  world_source_limit_reached: "refused",
  invalid_ingestion_deletion: "refused",
  ingestion_request_not_found: "refused",
  ingestion_request_not_deletable: "conflict",
};

import { InspectionOutcome } from "./inspection-outcomes.js";

// Writing cannot be recovered from receipts. Hold only the immediately pending sentence
// per visit, with a worker-wide ceiling of 512 KiB of UTF-16 text (512 characters each).
const pendingQuestions = new Map<string, { commandId: string; words: string }>();
function questionKey(scope: RuntimeScope, context: TrustedContext) {
  return JSON.stringify([
    scope.tenantId,
    scope.worldId,
    scope.timelineId,
    scope.spaceId,
    context.principalId,
    context.worldMembershipId,
    context.personaId,
  ]);
}

export class RuntimeWorker {
  constructor(
    readonly authenticator: TrustedRuntimeRequestAuthenticator,
    readonly bindings: RuntimeOwnerBindings,
    readonly logger: RuntimeLogger = consoleRuntimeLogger,
  ) {}

  fetch(request: Request): Promise<Response> {
    return withRequestTrace(request, () => this.route(request));
  }

  playOperation(name: string, input: Request) {
    return this.dispatch(playOperationFor(name), input);
  }

  private async route(request: Request): Promise<Response> {
    countPlay("runtimeRequests");
    const read = placeReads.get(request);
    if (read) return this.playOperation(read, request);
    const route = routeFor(request.method, new URL(request.url).pathname);
    if (route === undefined) return jsonResponse({ error: "not_found" }, 404);
    return this.dispatch(route, request);
  }

  private dispatch(route: Route, request: Request): Promise<Response> {
    if (route.logs === null)
      return route.answer(this, request, { ids: {}, authorization: "not_evaluated" });
    return this.answer(route.logs, async (note) => {
      const write = this.bindings.recordInspection;
      const inspection = write && InspectionOutcome.forRoute(route);
      if (!inspection || !write) return route.answer(this, request, note);
      note.inspection = inspection;
      const response = await route.answer(this, request, note);
      try {
        await inspection.finish(request, response.status, write);
        return response;
      } catch (error) {
        return failure(note, error, "inspector_unavailable", 503);
      }
    });
  }

  /**
   * One operational log per response, separate from durable inspection evidence.
   */
  private async answer(
    event: RuntimeLogEvent,
    handle: (note: RequestNote) => Promise<Response>,
  ): Promise<Response> {
    const note: RequestNote = { ids: {}, authorization: "not_evaluated" };
    const response = await handle(note);
    this.logger.log(
      runtimeLogRecord(response.status < 400 ? "info" : "warn", event, {
        ...loggableIds(note.ids, note.callerIds),
        traceId: currentTrace()?.traceId,
        authorization: note.authorization,
        outcome: note.outcome ?? (note.code === undefined ? undefined : CODE_OUTCOMES[note.code]),
        code: note.rejection ?? note.code,
        status: response.status,
        routingEpoch: note.routingEpoch === undefined ? undefined : Number(note.routingEpoch),
        revision: note.revision === undefined ? undefined : Number(note.revision),
        failureClass: note.failureClass,
      }),
    );
    return response;
  }

  /** Trusted MCP composition only: client identity is verified outside caller-controlled HTTP data. */
  fetchMcpCommand(request: Request, clientId: string): Promise<Response> {
    return withRequestTrace(request, () => this.mcpCommand(request, clientId));
  }

  private mcpCommand(request: Request, clientId: string): Promise<Response> {
    // Engineering metadata bound: one provider-issued identifier plus its credential-kind prefix.
    if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 256)
      return Promise.resolve(jsonResponse({ error: "authentication_refused" }, 401));
    return this.answer("world_command_answered", (note) =>
      this.worldCommand(request, note, clientId),
    );
  }

  async worldCommand(
    request: Request,
    note: RequestNote,
    mcpClientId?: string,
    preview = false,
  ): Promise<Response> {
    let visitor: WorldCommandInput["command"] | undefined;
    let scope: RuntimeScope | undefined;
    let ruled: Ruled | undefined;
    let trusted: TrustedContext | undefined;
    let said: string | undefined;
    let pending: WorldCommandInput["pendingClarification"];
    let body: unknown;
    let envelope: string | undefined;
    const answer = await this.submitWorldCommand(
      request,
      note,
      async () => {
        let input = decodeWorldCommandInput(body);
        if (preview) {
          if (!isVisitorCommand(input.command.type))
            throw new ContractDecodeError("command.type", "expected visitor act");
          // Always judge now, even when asked with a previously submitted envelope.
          input = {
            ...input,
            requireVisitorIdentity: true,
            command: {
              ...input.command,
              commandId: decodeOpaqueId(crypto.randomUUID(), "CommandId"),
            },
          };
        }
        // Only this worker says what an attempt was last asked on.
        if (input.command.type === VISITOR_REFEREE && "unless" in (input.command.payload as object))
          throw new ContractDecodeError("payload", "expected an action");
        scope = input.scope;
        let writing: HeldWords | undefined;
        let attempt: HeldWords | undefined;
        let sensitive: readonly string[] | undefined;
        let heard: readonly string[] | undefined;
        let seen: readonly string[] | undefined;
        let publicIds = false;
        if (isVisitorCommand(input.command.type)) {
          visitor = input.command;
          // The caller's own metadata is screened too: it reaches the request log and receipts,
          // and the command ID names the events others are delivered.
          // The attribution's causal IDs are the caller's own too, and the journal keeps them.
          const { causalRootActionId, immediateCauseId } = input.command.attribution;
          const causes = [causalRootActionId, ...(immediateCauseId ? [immediateCauseId] : [])];
          const leaves = visitorText(input.command);
          const { correlationId, requestId } = input.command.context;
          const ids = [correlationId, requestId, input.command.commandId, ...causes];
          const texts = [...leaves, ...ids];
          // The caller's IDs are kept out of the request log unless they are generated ones.
          note.callerIds = true;
          // A referee attempt and a sense are answered to their sender alone; other text is heard.
          // Metadata is judged unless it is a generated ID, and is always heard: the command ID
          // names the events, and the cause of a sound, that others are delivered.
          const metadata = ids.filter((id) => !generatedId(id));
          publicIds = metadata.length > 0;
          if (senderOnlyVisitorCommand(input.command.type)) {
            seen = leaves;
            if (metadata.length > 0) heard = metadata;
          } else heard = [...leaves, ...metadata];
          if (texts.some((text) => findSensitiveText(text).length > 0)) sensitive = texts;
          // Erasable writings and attempts travel in the command by id alone.
          let payload: object | undefined;
          const { commandId } = input.command;
          if (input.command.type === VISITOR_WRITE) {
            writing = await this.holdWords("writing", commandId, writingOf(input.command));
            const { target } = input.command.payload as { target?: unknown };
            payload = { schemaVersion: 1, target, writing: writing.id };
          } else if (input.command.type === VISITOR_REFEREE && this.bindings.writings) {
            const words = attemptOf(input.command);
            if (words !== undefined) attempt = await this.holdWords("attempt", commandId, words);
            if (attempt) {
              const { action: _words, ...hints } = input.command.payload as Record<string, unknown>;
              payload = { ...hints, held: attempt.id };
            }
          }
          if (payload) {
            input = {
              ...input,
              command: { ...input.command, payload } as WorldCommandInput["command"],
            };
            visitor = input.command;
          }
          said = attempt?.words;
        }
        return {
          input: {
            ...input,
            ...(attempt && freshAttempts.has(request) && { freshWords: true }),
            ...(mcpClientId === undefined ? {} : { mcpClientId }),
          },
          ...(sensitive === undefined ? {} : { sensitive }),
          ...(preview || heard === undefined ? {} : { heard, publicIds }),
          ...(preview || seen === undefined ? {} : { seen }),
          ...(writing === undefined ? {} : { writing }),
          ...(attempt === undefined ? {} : { attempt }),
        };
      },
      (result, replayed, _personaId, context, question, referral) => {
        if (visitor?.type === VISITOR_REFEREE && !preview) {
          ruled = result;
          trusted = context;
          pending = question;
        }
        return worldResult(note, result, replayed, visitor, referral);
      },
      {
        // Allow the same envelope as MCP. Keep it for an act the player's words become.
        readBody: async () => {
          envelope = await readBoundedText(request, 128 * 1024);
          if (envelope === undefined) throw new BodyTooLargeError();
          body = JSON.parse(envelope);
          return body;
        },
        physicalCommand: mcpClientId === undefined,
        ...(preview && { preview: true, recordDenial: false, authorizeFirst: true }),
      },
    );
    if (!ruled || !trusted || !scope) return answer;
    const {
      held: _held,
      confirmCommandId: _confirm,
      ...payload
    } = (visitor as unknown as WorldCommandInput["command"]).payload as Record<string, unknown>;
    const replay = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      body: envelope!,
    });
    return this.settleAttempt(replay, note, ruled, answer, {
      scope,
      beforePick: freshAttempts.get(request),
      speech: attemptSpeech.get(request),
      context: trusted,
      payload,
      ...(said !== undefined && { said }),
      ...(pending !== undefined && { pending }),
      ...(mcpClientId !== undefined && { mcpClientId }),
    });
  }

  /**
   * A ruling on a player's own words counts while what they could do is unchanged. Otherwise the
   * referee is asked again, as a command of its own whose id comes from the last: each ask has its
   * receipt, so asking for the same command again answers from them all and no model is asked twice.
   */
  private async settleAttempt(
    request: Request,
    note: RequestNote,
    ruled: Ruled,
    answer: Response,
    attempt: Attempt,
  ): Promise<Response> {
    const earlierAsks: CommandId[] = [];
    for (let ask = 1; ; ask++) {
      const { commandId, value } = ruled;
      if (attempt.speech) {
        if ("nextAct" in value && typeof value.nextAct === "number")
          attempt.speech.nextAct = value.nextAct;
        else delete attempt.speech.nextAct;
      }
      let unless: string | undefined;
      if (value.status === "committed" && value.chosen && value.visitorSpaceId) {
        await attempt.beforePick?.(value.chosen.type, value.chosen.payload);
        const played = await this.playChosen(request, note, attempt, {
          ask: ruled.ask,
          direct: value.directPhrase === true,
          attemptId: commandId,
          offer: value.chosen,
          spaceId: value.visitorSpaceId,
        });
        ({ answer } = played);
        const { type, payload } = value.chosen;
        if (
          attempt.speech &&
          !played.refused &&
          answer.ok &&
          typeof payload.text === "string" &&
          ["visitor.say", "visitor.whisper", "visitor.emote"].includes(type)
        )
          attempt.speech.text = payload.text;
        // Others may have acted since the choice was made: asked again, if that changed the options.
        unless = value.refereeOptions;
        if (!played.refused || unless === undefined) return answer;
      } else if (value.status !== "refused" || value.refusal.code !== "scene-changed")
        return answer;
      if (ask === REFEREE_ASKS) return answer;
      earlierAsks.push(commandId);
      const next = await this.askAgain(request, note, attempt, `${commandId}:again`, unless, [
        ...earlierAsks,
      ]);
      if (!next.ruled) return next.answer;
      if (
        next.ruled.value.status === "refused" &&
        next.ruled.value.refusal.code === OPTIONS_UNCHANGED
      )
        return answer;
      ({ ruled, answer } = next as { ruled: Ruled; answer: Response });
    }
  }

  private async askAgain(
    request: Request,
    note: RequestNote,
    { scope, context, payload, said, pending, mcpClientId }: Attempt,
    id: string,
    unless: string | undefined,
    earlierAsks: readonly CommandId[],
  ): Promise<{ readonly ruled?: Ruled | undefined; readonly answer: Response }> {
    const { personaId, worldMembershipId, correlationId } = context;
    if (personaId === undefined || worldMembershipId === undefined)
      throw new AuthorizationRefusedError(VISITOR_DENIED);
    const attempt = said === undefined ? undefined : await this.holdWords("attempt", id, said);
    return this.playedNow(request, note, {
      scope,
      who: { ...context, personaId, worldMembershipId },
      correlationId,
      id,
      type: VISITOR_REFEREE,
      payload: {
        ...payload,
        ...(attempt && { held: attempt.id }),
        ...(unless !== undefined && { unless }),
      },
      revision: true,
      mcpClientId,
      retry: { earlierAsks, ...(pending && { pendingClarification: pending }) },
      attempt,
    });
  }

  /** Submits a command of this worker's making, again while the world moves before its lock. */
  private async playedNow(
    request: Request,
    note: RequestNote,
    command: BuiltVisitorCommand,
    heard?: readonly string[],
  ): Promise<{ readonly ruled?: Ruled | undefined; readonly answer: Response }> {
    for (let attempt = 1; ; attempt++) {
      let ruled: Ruled | undefined;
      const answer = await this.visitorCommand(
        request,
        command,
        note,
        (settled) => {
          ruled = settled;
        },
        heard,
      );
      if (ruled || note.code !== "world_command_conflict" || attempt === CHOSEN_ATTEMPTS)
        return { ruled, answer };
      delete note.code;
      delete note.failureClass;
    }
  }

  /**
   * Plays the act a player's own words became, as that player's own named command: it is authorized,
   * screened, judged and refused as if they had named it. Its id comes from the attempt's, so asking
   * again answers from both receipts, and no model is asked twice.
   */
  private async playChosen(
    request: Request,
    note: RequestNote,
    { scope, context, said, pending, mcpClientId }: Attempt,
    { attemptId, offer, spaceId, ask, direct }: ChosenAct,
  ): Promise<{ readonly answer: Response; readonly refused?: boolean }> {
    const { act, says, type, resident, heard: composed, invited, writes } = offer;
    const id = `${attemptId}:act`;
    // The choice says where in the player's words the writing stands: they themselves are in no record.
    const source = offer.clarifiedWriting ? pending?.words : said;
    const writing =
      writes && source !== undefined
        ? await this.holdWords("writing", id, source.slice(writes.from, writes.to))
        : undefined;
    const payload = writing ? { ...offer.payload, writing: writing.id } : offer.payload;
    const { personaId, worldMembershipId } = context;
    if (personaId === undefined || worldMembershipId === undefined)
      throw new AuthorizationRefusedError(VISITOR_DENIED);
    const ruling = direct
      ? undefined
      : { changed: true, act, reason: says, disclosure: AI_DECISION };
    const told = (result: WorldCommandResult, extra: object = {}) =>
      jsonResponse(
        encodeCanonicalNode({
          ...result,
          value: { ...result.value, ...(ruling && { ruling }), ...extra },
        }),
        worldResultStatus(result),
      );
    // A sound aimed at a resident is answered as words to it are, but it holds no words of theirs.
    const sound = type === VISITOR_SOUND ? soundTo(payload) : undefined;
    if (resident) {
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      const talk = new Request(request.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          version: 1,
          ...scope,
          actorId: resident.id,
          messageId: attemptId,
          text: sound ? sound.cue : payload.text,
        }),
      });
      const answered = await this.guestTalk(
        talk,
        note,
        spaceId,
        sound,
        ask,
        act.speech === "report",
      );
      if (answered?.ok) {
        const value = { status: "committed", visitorSpaceId: spaceId, ...(ruling && { ruling }) };
        const { actText, ...answer } = (await answered.json()) as { actText?: string };
        const talked = { resident, answer };
        return {
          answer: jsonResponse(
            encodeCanonicalNode({
              commandId: attemptId,
              outcome: "committed",
              value: { ...value, ...(actText && { actText }), talked },
              events: [],
            }),
            200,
          ),
        };
      }
      if (answered) return { answer: answered };
      // No one there can take a turn: the sound is made, and heard, all the same.
      delete note.code;
      delete note.failureClass;
      delete note.outcome;
    }
    const speech = typeof payload.text === "string" ? [payload.text] : undefined;
    const heard = writing ? [writing.words] : (speech ?? composed);
    const { correlationId } = context;
    const who = { ...context, personaId, worldMembershipId };
    const own =
      resident && sound
        ? // The first line of the talk it would have begun, byte for byte: whichever route made the
          // sound, asking again finds that receipt.
          {
            id: guestSaidId(
              guestTalkId(context.principalId, {
                scope,
                actorId: decodeOpaqueId(resident.id, "ObjectId"),
                messageId: attemptId,
              }),
            ),
          }
        : { id, mcpClientId };
    const command = {
      ...{ scope, who, correlationId, type, payload, spaceId, invited, writing },
      ...own,
    };
    // Speech stands on nothing that moves; any other act names the state it is judged on.
    const { ruled: result, answer } = await this.playedNow(
      request,
      note,
      { ...command, ask, revision: speech === undefined },
      heard,
    );
    if (!result) return { answer };
    const { value } = result;
    return {
      // The receipt as the named command's sender reads it, with what the words became.
      answer: told(decodeCanonicalNode(await answer.json()) as WorldCommandResult),
      refused: value.status === "refused" && value.refusal.code !== "confirmation-required",
    };
  }

  async submitWorldCommand(
    request: Request,
    note: RequestNote,
    decode: (identified: IdentifiedRuntimeRequest) => Promise<
      | {
          readonly input: WorldCommandInput;
          readonly prepared?: PreparedBuiltCommand;
          /** Refused after authorization, before the command is submitted. */
          readonly refused?: "purchase_not_granted";
          /** A visitor's texts holding a sensitive-looking detail; screened once the caller is authorized. */
          readonly sensitive?: readonly string[];
          /** A visitor's texts others will hear; judged for personal details once authorized. */
          readonly heard?: readonly string[];
          readonly publicIds?: boolean;
          readonly talkLine?: boolean;
          /** A visitor's texts only its sender sees; judged in the background, never held. */
          readonly seen?: readonly string[];
          /** Words others will read on a thing, kept apart from the command that names their id. */
          readonly writing?: HeldWords;
          /** An attempt's words, kept apart until it is settled. */
          readonly attempt?: HeldWords;
        }
      | {
          readonly resourceError:
            | JournalRouteNotFoundError
            | CommandIdempotencyInvariantError
            | "world_not_ready";
          readonly commandId: CommandId;
          readonly metadata: RuntimeRequestMetadata;
        }
    >,
    answer: (
      result: WorldCommandResult,
      replayed: "replayed" | undefined,
      personaId?: WorldPersonaId,
      context?: TrustedContext,
      question?: WorldCommandInput["pendingClarification"],
      referral?: SpeechReferral,
    ) => Response,
    options: {
      /** The grant the command needs instead of `worldCommandGrant`'s. */
      readonly grant?: string;
      /** Whether a refused caller's command is recorded as a denied receipt (the default). */
      readonly recordDenial?: false;
      /** Whether the command is taken in every world mode, as a clock control is. */
      readonly modeExempt?: true;
      /** Whether even a stored receipt is answered only to an authorized caller. */
      readonly authorizeFirst?: true;
      readonly readBody?: () => Promise<unknown>;
      readonly alongsideTurn?: (settle: () => void | Promise<void>) => void;
      readonly physicalCommand?: boolean;
      readonly preview?: true;
    } = {},
  ): Promise<Response> {
    let check: Promise<SpeechReferral | undefined> | undefined;
    let input: WorldCommandInput | undefined;
    // What waits until the act has an answer, so that nothing but its question asks PostgreSQL
    // before its place does (issue 2051).
    const afterwards: (() => void)[] = [];
    let resume: (() => void | Promise<void>) | undefined;
    try {
      const identified = options.readBody
        ? await this.authenticator.identifyWith(request, options.readBody)
        : await this.authenticator.identify(request);
      const decoded = await decode(identified);
      // A reuse conflict reveals placement just as a missing route or unready partition does.
      // Exact retries still replay their stored receipt below.
      if ("resourceError" in decoded) {
        const { commandId, metadata } = decoded;
        note.ids = { ...identified.scope, ...metadata, commandId };
        try {
          await this.authenticator.authorize(
            { ...identified, commandId },
            metadata,
            "runtime:world-command",
          );
        } catch (error) {
          if (!(error instanceof AuthorizationRefusedError) || error.denial === undefined)
            throw error;
          note.authorization = "denied";
          return answer(
            unplacedDenial(commandId, error.denial),
            undefined,
            error.denial.inputs.personaId,
          );
        }
        note.authorization = "authorized";
        if (decoded.resourceError === "world_not_ready")
          return refusal(note, "world_not_ready", 409);
        throw decoded.resourceError;
      }
      input = decoded.input;
      // A shared guest only ever acts as its own visitor: no other command, and so no command
      // naming another actor, is accepted from it (issue 1761).
      if (
        isGuestCredentialPrincipal(identified.principalId) &&
        !isVisitorCommand(input.command.type)
      ) {
        note.authorization = "denied";
        return refusal(note, "authorization_refused", 403);
      }
      note.ids = {
        ...input.scope,
        correlationId: input.command.context.correlationId,
        requestId: input.command.context.requestId,
        commandId: input.command.commandId,
      };
      note.routingEpoch = input.epochs.routingEpoch;
      const bindings = this.bindings.worldCommands;
      if (bindings === undefined) throw new WorldOwnerUnavailableError();
      const physicalBranch =
        options.physicalCommand === true && input.scope.timelineId.startsWith("branch:");
      const askedCommand = input.command;
      const grant = options.grant ?? worldCommandGrant(input);
      let authorized: Promise<TrustedContext> | undefined;
      const authorize = () =>
        (authorized ??= this.authenticator.authorize(
          { ...identified, commandId: askedCommand.commandId },
          {
            requestId: askedCommand.context.requestId,
            correlationId: askedCommand.context.correlationId,
          },
          grant,
          // A branch gives observing and commanding as separate rights.
          physicalBranch && isBranchPhysicalCommand(askedCommand.type)
            ? grant === OBSERVE_GRANT
              ? "read"
              : "command"
            : undefined,
        ));
      const prepared =
        decoded.prepared ??
        (await bindings.prepare(
          input,
          identified.principalId,
          await this.screening(request, input.scope, identified.principalId, decoded),
          authorize,
        ));
      if (prepared.installation) input = { ...input, installation: prepared.installation };
      if (prepared.wordHistory) input = { ...input, wordHistory: prepared.wordHistory };
      if (prepared.introductions) input = { ...input, introductions: prepared.introductions };
      if (prepared.passed) input = { ...input, passed: prepared.passed };
      if (prepared.resumeWords) input = { ...input, resumeWords: prepared.resumeWords };
      // A preview must never enter the receipt replay path, which can finish a turn.
      if (options.preview && prepared.stored) throw new WorldOwnerUnavailableError();
      const { personalDetails } = this.bindings;
      const { judgement } = prepared;
      if (judgement?.admission?.decision === "admitted") {
        const { scope } = input;
        afterwards.push(() => {
          if (judgement.taken !== true)
            personalDetails?.release?.(scope, identified.principalId, judgement.call);
        });
      }
      if (!prepared.tenantMember) throw new AuthorizationRefusedError("tenant membership required");
      const visitorMovedTime =
        prepared.stored !== undefined &&
        isVisitorCommand(input.command.type) &&
        movedTheClock(prepared.stored);
      const privateRetry =
        prepared.stored !== undefined &&
        (visitorMovedTime || privateVisitorReceipt(prepared.stored));
      // An owner's read is asked afresh each time, and `prepare` looks up no answer to it: who may not
      // ask it now is refused, and told nothing of a read before it.
      const readsHoldings = input.command.type === READ_HOLDINGS;
      if (
        prepared.stored !== undefined &&
        !privateRetry &&
        options.authorizeFirst !== true &&
        !isGuestCredentialPrincipal(identified.principalId)
      )
        return answer(prepared.stored, "replayed", decoded.prepared?.storedPersonaId);
      if (!prepared.ready && !readsHoldings) {
        if (input.guestSpeech) throw new AddressRefused("selection_unavailable");
        return refusal(note, "world_not_ready", 409);
      }
      let context: TrustedContext;
      try {
        context = await authorize();
      } catch (error) {
        if (
          error instanceof AuthorizationRefusedError &&
          error.denial !== undefined &&
          !privateRetry &&
          // Recording the denial would answer with the receipt of the caller's own earlier read.
          !readsHoldings &&
          options.recordDenial !== false &&
          // A denied receipt would keep the sensitive text, or text the personal-details judge has
          // not seen (heard or only the sender's); such a caller gets the plain refusal.
          decoded.sensitive === undefined &&
          !personalDetailsJudged(this.bindings.personalDetails, input.scope, [
            ...(decoded.heard ?? []),
            ...(decoded.seen ?? []),
          ])
        ) {
          note.authorization = "denied";
          let result: WorldCommandResult;
          try {
            result = await bindings.deny(input, identified.principalId, error.denial);
          } catch (conflict) {
            // A concurrent resource intent can claim the ID after preparation.
            if (
              decoded.prepared === undefined ||
              !(conflict instanceof CommandIdempotencyInvariantError)
            )
              throw conflict;
            result = unplacedDenial(input.command.commandId, error.denial);
          }
          return answer(result, undefined, error.denial.inputs.personaId);
        }
        throw error;
      }
      note.operator = holdsOperateGrant(context);
      if (
        input.requireVisitorIdentity &&
        (!context.worldMembershipId ||
          !context.personaId ||
          input.command.attribution.worldMembershipId !== context.worldMembershipId ||
          input.command.attribution.personaId !== context.personaId)
      )
        throw new AuthorizationRefusedError(VISITOR_DENIED);
      if (input.mcpClientId !== undefined && context.personaId === undefined)
        throw new AuthorizationRefusedError("world persona required");
      if (options.grant === PURCHASE_GRANT && !mayHoldPurchaseGrant(context))
        throw new AuthorizationRefusedError("an actor or system identity never grants a purchase");
      if (readsHoldings) {
        assertReadsHoldings(context);
        if (!prepared.ready) return refusal(note, "world_not_ready", 409);
      }
      note.authorization = "authorized";
      // These refusals leave no receipt to settle a provisional invitation.
      const { command, scope } = input;
      const words =
        decoded.writing?.words ??
        (command.type === "visitor.say" || command.type === "visitor.whisper"
          ? (command.payload as { text?: unknown }).text
          : undefined);
      const judge = () => {
        if (options.preview || typeof words !== "string" || prepared.stored) return;
        const attempt = attemptSpeech.get(request);
        if (attempt?.check) return attempt.check;
        const pending = this.bindings
          .speechReferral?.(scope, context, command.commandId, words, judgement)
          .catch(() => undefined);
        if (attempt && pending) attempt.check = pending;
        return pending;
      };
      const refuseBeforeSubmit = async (response: Response) => {
        if (command.type === VISITOR_JOIN && !options.preview && prepared.stored === undefined)
          await this.bindings.privateWorlds?.cancelEntry(scope, context);
        return withSpeechReferral(response, await check);
      };
      if (decoded.sensitive !== undefined) {
        const refused = await this.sensitiveText(
          decoded.sensitive,
          input.scope,
          context,
          note,
          prepared.authored,
        );
        if (refused !== undefined) return await refuseBeforeSubmit(refused);
      }
      if (decoded.refused !== undefined)
        return await refuseBeforeSubmit(refusal(note, decoded.refused, 409));
      if (prepared.stored !== undefined) {
        authorizeVisitorReceipt(prepared.stored, context);
        // Only play time needs the owner to finish living through an act. A town clock
        // recorded the busy end at commit, so a retry can answer ahead of queued work.
        const { value } = prepared.stored;
        const advancesPlay =
          visitorMovedTime && !(value.status === "committed" && value.nextFreeAt !== undefined);
        const stored = advancesPlay ? await bindings.submit(input, context) : prepared.stored;
        return answer(stored, "replayed", decoded.prepared?.storedPersonaId, context);
      }
      // Operators can control the clock and rule execution in any world mode.
      if (
        prepared.mode !== undefined &&
        (prepared.mode.mode === "read_only" || prepared.mode.mode === "paused") &&
        input.clockCommand === undefined &&
        !isRuleControlCommand(input.command.type) &&
        !readsHoldings &&
        options.modeExempt !== true
      ) {
        note.code = "world_mode_refused";
        return await refuseBeforeSubmit(
          jsonResponse({ error: "world_mode_refused", ...prepared.mode }, 409),
        );
      }
      if (decoded.writing !== undefined) {
        const unsafe = this.freeTextSafety(context, note);
        if (unsafe !== undefined) return await refuseBeforeSubmit(unsafe);
      }
      // The actor owner checks heard Talk lines. Replays never start another check.
      if (!decoded.talkLine) check = judge();
      // Only the sender's answer gets this copy. Neither the stored receipt nor events change.
      const respond = async (
        result: WorldCommandResult,
        question?: WorldCommandInput["pendingClarification"],
      ) => {
        const referral = await check;
        return answer(result, undefined, context.personaId, context, question, referral);
      };
      const heard = decoded.heard;
      let residentOnly = false;
      if (
        heard &&
        bindings.submitUnheard &&
        !decoded.publicIds &&
        ["visitor.say", "visitor.whisper", "visitor.emote"].includes(input.command.type) &&
        personalDetailsJudged(personalDetails, input.scope, heard)
      ) {
        try {
          const result = await bindings.submitUnheard(
            {
              ...input,
              unheardOnly: judgement?.watchedEntry === false ? "players" : "watched",
              ...(judgement?.revision !== undefined && { audienceRevision: judgement.revision }),
            },
            context,
            prepared.placed,
          );
          const seen = {
            texts: heard,
            scope: input.scope,
            context,
            ...(judgement && { prepared: judgement }),
          };
          // Take the prepared grant before unused-grant cleanup.
          afterwards.unshift(() => personalDetailsSeen({ port: personalDetails, ...seen }));
          return respond(result);
        } catch (error) {
          if (!(error instanceof SpeechNeedsCheck)) throw error;
          residentOnly = !error.player;
        }
      }
      if (heard !== undefined) {
        resume = personalDetails?.defer?.();
        const [decision, load] = await Promise.allSettled([
          this.personalDetails(
            heard,
            input.scope,
            context,
            note,
            request,
            judgement && { prepared: judgement },
          ),
          command.type === VISITOR_JOIN && judgement && !options.preview
            ? bindings.loadJoin?.(input, context)
            : undefined,
        ]);
        if (decision.status === "rejected") throw decision.reason;
        const held = decision.value;
        if (held === undefined && load.status === "rejected") throw load.reason;
        if (held !== undefined) {
          if (held.status === 503 && residentOnly) note.dropped = true;
          if (decoded.talkLine) check = judge();
          return await refuseBeforeSubmit(held);
        }
      }
      if (decoded.seen !== undefined) {
        const seen = { texts: decoded.seen, scope: input.scope, context };
        afterwards.push(() => personalDetailsSeen({ port: personalDetails, ...seen }));
      }
      const held = decoded.writing ?? decoded.attempt;
      const key = decoded.attempt && questionKey(input.scope, context);
      const question = key
        ? input.earlierAsks
          ? input.pendingClarification
          : pendingQuestions.get(key)
        : undefined;
      const submission =
        held === undefined
          ? input
          : { ...input, held, ...(question && { pendingClarification: question }) };
      const placed =
        prepared.placed ??
        (prepared.branchMember && mayWriteBranch(input, context, prepared.branchMember));
      if (options.preview) {
        if (!bindings.previewVisitor) throw new WorldOwnerUnavailableError();
        const preview = await bindings.previewVisitor(submission, context, placed);
        return jsonResponse(preview, 200);
      }
      const result = await withTrace(
        {
          ...(currentTrace() ?? { traceId: freshTraceId() }),
          commandId: submission.command.commandId,
        },
        () => bindings.submit(submission, context, placed),
      );
      if (
        submission.guestSpeech &&
        result.value.status === "committed" &&
        resume &&
        options.alongsideTurn
      ) {
        options.alongsideTurn(resume);
        resume = undefined;
      }
      if (submission.command.type === VISITOR_TEAR && result.outcome === "committed")
        await this.eraseTorn(result);
      // The question can be issued on any fresh ask. Replays return before submission.
      if (key && decoded.attempt) {
        if (pendingQuestions.get(key) === question) pendingQuestions.delete(key);
        if (
          result.value.status === "refused" &&
          result.value.refusal.reason?.startsWith("Which do you mean: ")
        ) {
          if (pendingQuestions.size >= 512)
            pendingQuestions.delete(pendingQuestions.keys().next().value!);
          pendingQuestions.set(key, { commandId: result.commandId, words: decoded.attempt.words });
        }
      }
      return respond(result, question);
    } catch (error) {
      if (error instanceof AddressRefused) {
        note.outcome = "refused";
        return jsonResponse({ error: error.code }, 409);
      }
      if (error instanceof WorldModeRefusedError) {
        note.code = "world_mode_refused";
        return withSpeechReferral(
          jsonResponse({ error: "world_mode_refused", ...error.state }, 409),
          await check,
        );
      }
      return withSpeechReferral(
        this.worldCommandFailure(
          note,
          error,
          input === undefined,
          input !== undefined && isVisitorCommand(input.command.type),
        ),
        await check,
      );
    } finally {
      await resume?.();
      if (afterwards.length) {
        // A seen judgement takes its prepared grant before cleanup checks for an unused one.
        const observe = async () => {
          for (const run of afterwards) await run();
        };
        if (!this.bindings.personalDetails?.deferObservation?.(observe)) await observe();
      }
    }
  }

  /** What the act's one question asks for its text, whose screening waits for authorization. */
  private async screening(
    request: Request,
    scope: RuntimeScope,
    principalId: PrincipalId,
    texts: { readonly heard?: readonly string[]; readonly sensitive?: readonly string[] },
  ): Promise<ActScreening> {
    const judgeCall =
      texts.heard &&
      (await personalDetailsCall({
        port: this.bindings.personalDetails,
        texts: texts.heard,
        scope,
        principalId,
        ticket: request.headers.get(PERSONAL_DETAILS_HEADER),
      }));
    return {
      ...(judgeCall === undefined ? {} : { judgeCall }),
      ...(texts.sensitive === undefined ? {} : { sensitive: true }),
    };
  }

  /** Words as a command names them: their id stands for them, so changed words are another command. */
  private async holdWords(
    kind: "writing" | "attempt",
    commandId: string,
    words: string,
  ): Promise<HeldWords> {
    const { writings } = this.bindings;
    if (writings === undefined) throw new WorldOwnerUnavailableError();
    return { id: await writings.id(kind, commandId, words), words };
  }

  /** The torn thing is closed to everyone already; the world now erases what it held. */
  private async eraseTorn({ events }: WorldCommandResult): Promise<void> {
    const torn = events.find(({ type }) => type === VISITOR_USE);
    if (torn)
      await this.bindings
        .eraseTorn?.((torn.payload as VisitorUsePayload).targetId)
        .catch(() => undefined);
  }

  worldCommandFailure(
    note: RequestNote,
    error: unknown,
    decodingInput: boolean,
    visitor = false,
  ): Response {
    if (error instanceof AuthenticationRefusedError) {
      note.authorization = "unauthenticated";
      return authenticationRefusal(note, error);
    }
    if (error instanceof AuthorizationRefusedError) {
      note.authorization = "denied";
      if (visitor) {
        note.code = "authorization_refused";
        return jsonResponse({ error: note.code, reason: VISITOR_DENIED }, 403);
      }
      return refusal(note, "authorization_refused", 403);
    }
    if (error instanceof BodyTooLargeError) return refusal(note, "request_too_large", 413);
    if (
      decodingInput &&
      (error instanceof ContractDecodeError ||
        error instanceof CanonicalNodeError ||
        error instanceof SyntaxError)
    )
      return refusal(note, "invalid_world_command", 400);
    if (error instanceof PartitionStateIntegrityError)
      return failure(note, error, "durable_state_corrupt", 500);
    if (error instanceof JournalRevisionConflictError)
      return failure(note, error, "world_command_conflict", 409, { kind: error.kind });
    if (error instanceof CommandIdempotencyInvariantError)
      return failure(note, error, "command_id_reused", 409);
    if (error instanceof WorldContinuationPendingError)
      return failure(note, error, "world_continuation_pending", 409);
    if (error instanceof WorldCatchingUpError)
      return failure(note, error, "world_catching_up", 503, {}, { "retry-after": "1" });
    if (error instanceof BranchRefusedError) return refusal(note, error.code, 409);
    if (error instanceof JournalRouteNotFoundError) return refusal(note, "space_not_found", 404);
    // The physical owner's mailbox answered for it: retry the same accepted bytes after the hint.
    if (error instanceof OwnerMailboxError)
      return failure(
        note,
        error,
        error.code,
        503,
        { retryAfterSeconds: error.retryAfterSeconds },
        { "retry-after": String(error.retryAfterSeconds) },
      );
    // Server failures: the commit outcome may be unknown, so retry with the same accepted bytes.
    if (error instanceof WorldOwnerUnavailableError)
      return failure(note, error, "owner_unavailable", 503, {}, UNAVAILABLE_RETRY);
    // The cause stays in the server log; the response names only the stable code and, to an
    // operator, the cause's fixed-vocabulary detail (`runtimeFailureDetail`). A relayed owner
    // failure was logged by the owner that caught it. PostgreSQL unreachable, here or in the
    // owner (its class crosses the relay), is an outage, not a failure of the command: retry the
    // same accepted bytes later, as for `owner_unavailable`.
    const response =
      runtimeFailureClass(error) === "database_unavailable"
        ? failure(note, error, "database_unavailable", 503, {}, UNAVAILABLE_RETRY)
        : failure(
            note,
            error,
            "world_command_failed",
            500,
            note.operator === true ? { ...runtimeFailureDetail(error) } : {},
          );
    if (!(error instanceof WorldOwnerFailedError))
      this.logger.log(
        runtimeLogRecord(
          "error",
          "world_command_failed",
          {
            ...loggableIds(note.ids, note.callerIds),
            traceId: currentTrace()?.traceId,
            failureClass: note.failureClass,
          },
          error,
        ),
      );
    return response;
  }

  /** The media kinds the installed pack allows, and those the caller was granted. */
  async mediaGrant(
    scope: RuntimeScope,
    context: TrustedContext,
    policy?: { allowedMedia: readonly MediaKind[]; guestMedia: readonly MediaKind[] },
  ) {
    const allowed =
      policy?.allowedMedia ?? (await this.bindings.allowedMedia?.(scope, context)) ?? [];
    // No issuer grants a guest anything: the world's owner does, in the pack.
    const granted = context.roles.some((role) => role === "world-guest")
      ? (policy?.guestMedia ?? (await this.bindings.guestMedia?.(scope, context)))
      : context.facts.media;
    return { allowed, granted };
  }

  /**
   * A shared guest talks with a resident aloud (issue 2192): the guest's line is its own `visitor.say`,
   * the resident answers through its ordinary Talk turn, and the answer is journaled as the resident's
   * speech, so whoever hears either line perceives it. A turn that gives no answer is answered with
   * the author's plain line and no cause, unless moderation refused it: then no one speaks, and the
   * guest is told. Words the judge left unjudged are not kept: they get the plain line alone.
   */
  guestTalk(request: Request, note: RequestNote): Promise<Response>;
  /**
   * With a sound in place of a line, undefined when no turn can begin. This call then made no sound,
   * but an earlier one may have, under the same `guestSaidId`.
   */
  guestTalk(
    request: Request,
    note: RequestNote,
    spaceId: SpaceId,
    sound: SoundTo | undefined,
    ask?: Ask,
    reported?: boolean,
  ): Promise<Response | undefined>;
  async guestTalk(
    request: Request,
    note: RequestNote,
    /** The room the guest's words were said in, when they were chosen as talk there. */
    spaceId?: SpaceId,
    /** The sound the guest makes at the resident, which has no words. */
    sound?: SoundTo,
    ask?: Ask,
    reported = false,
  ): Promise<Response | undefined> {
    // The place session can settle the judge while the actor uses its own connection.
    // Join the write before using the place again, including when there is no turn.
    let settle: (() => void | Promise<void>) | undefined;
    try {
      const identified = await this.authenticator.identify(request.clone());
      const talk = decodeGuestTalkRequest(await readBoundedJson(request.clone()));
      const { scope, actorId } = talk;
      // The correlation is logged and journaled, so a caller's own is taken only in the generated form.
      const { correlationHeader } = identified;
      const metadata = readMetadata(
        correlationHeader !== null && generatedId(correlationHeader) ? correlationHeader : null,
      );
      note.ids = { ...scope, ...metadata };
      const context = await this.authenticator.authorize(identified, metadata, OBSERVE_GRANT);
      refuseOnlooker(context);
      const { personaId, worldMembershipId } = context;
      if (
        context.callerKind !== "person" ||
        personaId === undefined ||
        worldMembershipId === undefined
      )
        throw new AuthorizationRefusedError("guest talk refused");
      note.authorization = "authorized";
      const unsafe = this.freeTextSafety(context, note);
      if (unsafe !== undefined) return unsafe;
      const sensitive = await this.sensitiveText([talk.messageId, talk.text], scope, context, note);
      if (sensitive) return sensitive;
      const talkId = guestTalkId(context.principalId, talk);
      const who = { ...context, personaId, worldMembershipId };
      const first = sound ?? { type: "visitor.say", fields: { text: talk.text, actorId } };
      // A talk whose first line is recorded is answered as it was, though the resident died since.
      const begun = async () => {
        const said = await this.prepareVisitorCommand(
          {
            scope,
            who,
            correlationId: metadata.correlationId,
            id: guestSaidId(talkId),
            type: first.type,
            payload: { schemaVersion: 1, ...first.fields },
          },
          context.principalId,
        );
        return said.stored?.value.status === "committed";
      };
      // A sound can carry beyond the speaker's room. Only speech uses the guest's
      // standing and witnessed words to open a conversation outside the membership room.
      const speaking = sound === undefined;
      // A fresh place ruling can start the actor load beside the save. Neither the
      // ruling nor the load decides whether the resident is still there.
      const chosen = speaking && ask !== undefined;
      if (chosen) assertSelection(scope, context);
      const voice = chosen
        ? ask.voice
        : await this.addressed(scope, actorId, context, note, begun, speaking).catch((error) => {
            if (sound === undefined || !(error instanceof EntitySelectionUnavailableError))
              throw error;
            return this.observationRefusal(note, error);
          });
      if (voice instanceof Response) return sound ? undefined : voice;
      const { conversations: stores, turns: owners } = this.bindings;
      const plainLine = this.bindings.worldCommands?.plainLine;
      if (stores === undefined || owners === undefined || plainLine === undefined) {
        if (sound) return undefined;
        note.outcome = "unavailable";
        return jsonResponse({ error: "conversation_unavailable" }, 503);
      }
      const line = async (
        part: Pick<
          BuiltVisitorCommand,
          "id" | "type" | "payload" | "answerLines" | "spaceId" | "ask"
        >,
        heard?: readonly string[],
        lineNote: RequestNote = { ids: {}, authorization: "not_evaluated" },
      ) => {
        let committed: (WorldCommandResult & { addressed?: AddressedLine }) | undefined;
        const response = await this.visitorCommand(
          request,
          {
            scope,
            who,
            correlationId: metadata.correlationId,
            talkMessage: talk.messageId,
            ...part,
          },
          lineNote,
          (result) => {
            if (result.value.status === "committed") committed = result;
          },
          heard,
          (write) => {
            settle = write;
          },
        );
        return committed ?? response;
      };
      const sayNote: RequestNote = { ids: {}, authorization: "not_evaluated" };
      const heardWords = sound ? undefined : [talk.text];
      const turnContext = guestTurnContext(context);
      const participant = { ...turnContext, personaId };
      const thread = { scope, actorId, threadId: guestThread(actorId) };
      const loadThread = (voiceMode: VoiceMode) =>
        owners.loadTalk?.(participant, { ...thread, voiceMode }).then(
          (loaded) => ({ loaded }),
          (error: unknown) => ({ error }),
        );
      const [say, initial] = await Promise.all([
        line(
          {
            id: guestSaidId(talkId),
            type: first.type,
            payload: { schemaVersion: 1, ...first.fields },
            spaceId,
            ask,
          },
          heardWords,
          sayNote,
        ),
        voice && loadThread(voice),
      ]);
      if (say instanceof Response && sayNote.dropped !== true) return say;
      const said = say instanceof Response ? undefined : say;
      note.outcome = "committed";
      let receipt: TalkReceipt | undefined;
      const answered = async (body: object) => {
        // For the person who spoke alone, whatever the resident answers: nobody near hears it.
        const referral = receipt
          ? receipt.message.referral
          : said && speaking
            ? await this.bindings
                .speechReferral?.(scope, context, said.commandId, talk.text)
                .catch(() => undefined)
            : say instanceof Response
              ? ((await say.json()) as { referral?: SpeechReferral }).referral
              : undefined;
        return jsonResponse({
          version: 1,
          said: said === undefined ? null : { commandId: said.commandId },
          ...(referral && { referral: { text: referral.text, resource: referral.resource } }),
          ...(said?.value.status === "committed" && {
            ...(sound && { actText: said.value.actText }),
            changeNumber: said.value.changeNumber,
            revision: said.value.revision,
          }),
          ...body,
        });
      };
      if (said !== undefined) {
        const spoken = ownEvent(said.events);
        const heard = (spoken?.payload as { witnesses?: unknown } | undefined)?.witnesses;
        if (!Array.isArray(heard) || !heard.includes(actorId))
          return answered({ reply: null, reason: "They did not hear you." });
      }

      let refused: string | undefined;
      let session: Pick<ConversationSession, "sessionId" | "disclosure"> | undefined;
      try {
        if (said?.addressed && said.addressed.actorId !== actorId)
          throw new EntitySelectionUnavailableError();
        const voiceMode = said?.addressed?.voiceMode ?? voice;
        if (!voiceMode) throw new EntitySelectionUnavailableError();
        const load = voiceMode === voice ? initial : await loadThread(voiceMode);
        const guestThread = {
          ...thread,
          voiceMode,
          heardEventId: speaking && said ? ownEvent(said.events)?.eventId : undefined,
        };
        if (load && "error" in load) throw load.error;
        // A dropped line still needs participant access for moderation. If open binds
        // another ID, the next talk_begin tells the owner to reload before acceptance.
        session =
          load && said
            ? load.loaded
            : await stores((store) => store.open(participant, guestThread));
        if (said !== undefined) {
          const turn = owners
            .talk(actorId, participant, turnContext, {
              scope,
              sessionId: session.sessionId,
              ...(load && { guestThread }),
              messageId: talkId,
              text: reported ? `[Reported speech] ${talk.text}` : talk.text,
            })
            .then(lastTalkFrame);
          const write = settle;
          settle = undefined;
          const [reply, settled] = await Promise.allSettled([turn, write?.()]);
          if (settled.status === "rejected") throw settled.reason;
          if (reply.status === "rejected") throw reply.reason;
          const last = reply.value;
          // The turn is durable and still running or lost its owner: the same message resumes it.
          if (last === undefined || last.type === "delta" || last.type === "tool")
            return jsonResponse({ error: "turn_interrupted" }, 503, UNAVAILABLE_RETRY);
          if (last.type === "refused" && last.error === "conversation_busy")
            return jsonResponse({ error: "turn_interrupted" }, 503, UNAVAILABLE_RETRY);
          if (last.type === "receipt") receipt = last.receipt;
          else refused = last.error;
        }
      } catch (error) {
        if (ownerInterrupted(error))
          return jsonResponse({ error: "turn_interrupted" }, 503, UNAVAILABLE_RETRY);
        if (!(error instanceof ConversationRefusedError)) throw error;
        refused = error.code;
      }
      if (receipt === undefined) {
        // Another refusal may come before moderation is asked, and an unheard line starts no turn.
        if (moderationReason(refused) === undefined)
          refused = await stores((store) =>
            store.turnModeration(participant, scope, actorId, session?.sessionId ?? null, talkId),
          );
        const reason = moderationReason(refused);
        if (reason !== undefined) return answered({ reply: null, code: refused, reason });
      }
      const act = receipt?.command && residentAct(receipt.command);
      const words =
        receipt === undefined
          ? []
          : act?.status === "declined"
            ? [DECLINED_LINE]
            : spokenLines(receipt.reply.text);
      const lines = words.length ? words : [await plainLine(scope, context, actorId)];
      // A turn aloud keeps the sources of what it said; a refused command left all of that unsaid.
      const known = words.length
        ? (act?.status !== "declined" && receipt?.reply.grounding?.sources) || []
        : authoredSources(lines.join(" "), actorId);
      const sources = known.map(({ claim, words, how, parts, memory }, source) => ({
        ...(memory && {
          memory,
          ...(receipt && {
            hear: { sessionId: receipt.reply.sessionId, sequence: receipt.reply.sequence, source },
          }),
        }),
        claim,
        words,
        how,
        ...(parts && { parts }),
      }));
      const given = sourcesSaid(lines, known);
      const asked = said && ownEvent(said.events);
      const answersFor = given.flatMap((all) =>
        all.flatMap((one) => (one.before ? one.claim : [])),
      );
      const before =
        asked && answersFor.length > 0
          ? await this.bindings.worldCommands?.saidBefore?.(context, asked, actorId, answersFor)
          : undefined;
      const answer = lines.map(
        (text, index): AnswerLine => ({
          id: `${talkId}:${said === undefined ? "plain" : ALOUD_LINE + index}`,
          actorId,
          text,
          sources: given[index]!.flatMap(({ before: earlier, ...source }) => {
            if (!earlier) return [source];
            const saidIn = before && linesClaiming(source.claim, before);
            return saidIn ? [{ ...source, saidIn }] : [];
          }),
          ...(!words.length && {
            plainReason: !said ? "budget" : receipt ? "invalid" : "unavailable",
          }),
        }),
      );
      const [opening, ...answerLines] = answer;
      const spoken = await line({
        id: opening!.id,
        type: VISITOR_ANSWER,
        payload: { schemaVersion: 1, ...answerFields(opening!, []) },
        answerLines,
        // Only a plain response without a player's line starts a new act.
        ...(!said && { spaceId, ask }),
      });
      if (spoken instanceof Response) {
        if (spoken.status >= 500 || said === undefined) return spoken;
        return answered({ reply: null, reason: "They did not answer." });
      }
      return answered({
        reply: { actorId, text: lines.join(" "), ...(sources.length > 0 && { sources }) },
        ...(act && { act }),
        ...(said === undefined && { reason: UNHEARD_REASON }),
        ...(session && { disclosure: session.disclosure }),
      });
    } catch (error) {
      return this.observationRefusal(note, error);
    } finally {
      await settle?.();
    }
  }

  /** A visitor's command the server builds under a fixed id, or its earlier attempt and receipt. */
  private async prepareVisitorCommand(
    {
      scope,
      who,
      correlationId,
      id,
      type,
      payload,
      revision,
      mcpClientId,
      talkMessage,
      answerLines,
      spaceId,
      invited,
      ask,
    }: BuiltVisitorCommand,
    principalId: PrincipalId,
    screening?: ActScreening,
  ): Promise<PreparedBuiltCommand> {
    const prepareBuilt = this.bindings.worldCommands?.prepareBuilt;
    if (prepareBuilt === undefined) throw new WorldOwnerUnavailableError();
    const { tenantId, worldId, timelineId } = scope;
    const { personaId, worldMembershipId } = who;
    const commandId = decodeOpaqueId(id, "CommandId");
    const metadata = { requestId: crypto.randomUUID(), correlationId };
    const issuedAt = nowDate().toISOString();
    return prepareBuilt(
      scope,
      principalId,
      commandId,
      (built) => ({
        scope,
        epochs: built.epochs,
        ...(answerLines && { answerLines }),
        requireVisitorIdentity: true,
        ...(mcpClientId !== undefined && { mcpClientId }),
        ...(spaceId !== undefined && { visitorSpaceId: spaceId }),
        ...(invited !== undefined && { visitorInvited: invited }),
        command: {
          schemaVersion: 1,
          commandId,
          type,
          target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
          expected:
            built.expectedRevision === undefined
              ? {}
              : { partitionRevision: built.expectedRevision },
          issuedAt: built.issuedAt ?? issuedAt,
          context: { version: 1, ...(built.context ?? metadata) },
          attribution: {
            principalId: who.principalId,
            worldMembershipId,
            personaId,
            effectiveActorId: personaId,
            causalRootActionId: `action-${commandId}`,
          },
          payload,
        } as unknown as WorldCommandInput["command"],
      }),
      {
        ...(talkMessage && { talkMessage }),
        ...(revision && { revision }),
        ...(ask?.settledMode && { settledMode: ask.settledMode }),
        correlationId,
        ...(screening !== undefined && { screening }),
      },
      async () => who,
    );
  }

  /** Submits a server-built visitor command through every door; `settled` is given its receipt. */
  private visitorCommand(
    request: Request,
    built: BuiltVisitorCommand,
    note: RequestNote,
    settled: (result: WorldCommandResult) => void,
    heard?: readonly string[],
    alongsideTurn?: (settle: () => void | Promise<void>) => void,
  ): Promise<Response> {
    return this.submitWorldCommand(
      request,
      note,
      async () => {
        const texts = {
          ...(heard !== undefined && { heard }),
          ...(heard?.some((text) => findSensitiveText(text).length > 0) && { sensitive: heard }),
        };
        const prepared = await this.prepareVisitorCommand(
          built,
          built.who.principalId,
          await this.screening(request, built.scope, built.who.principalId, texts),
        );
        if (prepared.input === undefined)
          throw new AuthorizationRefusedError("tenant membership required");
        return {
          input: {
            ...prepared.input,
            ...built.retry,
            ...(built.ask && { ask: built.ask }),
            ...(built.talkMessage !== undefined &&
              built.type === "visitor.say" && { guestSpeech: true as const }),
          },
          prepared,
          talkLine: built.talkMessage !== undefined,
          ...texts,
          ...(built.writing && { writing: built.writing }),
          ...(built.attempt && { attempt: built.attempt }),
        };
      },
      (result, replayed, _persona, _context, _question, referral) => {
        settled(result);
        return worldResult(
          { ids: {}, outcome: "refused", authorization: "not_evaluated" },
          result,
          replayed,
          { type: built.type, payload: built.payload } as WorldCommandInput["command"],
          referral,
        );
      },
      { recordDenial: false, ...(alongsideTurn && { alongsideTurn }) },
    );
  }

  /**
   * The refusal for a visitor's text holding a card number, IBAN, private key or API key the world's
   * pack did not write; none when clean. It names only the category, and reads the pack only on a hit.
   */
  async sensitiveText(
    texts: Parameters<typeof screenSensitiveText>[0],
    scope: RuntimeScope,
    context: TrustedContext,
    note: RequestNote,
    /** The values the pack wrote, when the act's one question read them. */
    authored?: () => ReadonlySet<string>,
  ): Promise<Response | undefined> {
    const category = await screenSensitiveText(
      texts,
      () =>
        authored?.() ??
        this.bindings.worldCommands?.authoredSensitiveValues?.(scope, context) ??
        new Set<string>(),
    );
    if (category === undefined) return undefined;
    note.outcome = "refused";
    return jsonResponse(sensitiveTextRefusal(category), SENSITIVE_TEXT_STATUS);
  }

  /**
   * Holds text others will hear until the personal-details judge answers (issue 1889): the
   * refusal, the confirmation request or the unavailable answer; none when it goes ahead.
   */
  async personalDetails(
    texts: readonly string[],
    scope: RuntimeScope,
    context: TrustedContext,
    note: RequestNote,
    request: Request,
    options?: { prepared?: PreparedJudgement; audience?: "open" },
  ): Promise<Response | undefined> {
    const answer = await personalDetailsDoor({
      port: this.bindings.personalDetails,
      texts,
      scope,
      context,
      ticket: request.headers.get(PERSONAL_DETAILS_HEADER),
      ...options,
    });
    if (answer === undefined) return undefined;
    note.outcome = answer.status === 503 ? "unavailable" : "refused";
    return jsonResponse(answer.body, answer.status);
  }

  /**
   * The enabled safety rules covering free text a player sends (Say, Talk, and opening a chat): the
   * refusal naming the rule and the missing claim, or none when the caller carries every fact they
   * need. The interaction card's Talk reports the same answer (`talkRefused` on the scene join).
   */
  freeTextSafety(context: TrustedContext, note: RequestNote): Response | undefined {
    const refusal = freeTextRefusal(context, this.bindings.safetyRules ?? []);
    if (refusal === undefined) return undefined;
    if (refusal === "invalid") {
      note.outcome = "unavailable";
      return jsonResponse({ error: "safety_rules_invalid" }, 503);
    }
    note.outcome = "refused";
    return jsonResponse(
      { error: "safety_claim_missing", rule: refusal.rule, claim: refusal.claim },
      403,
    );
  }

  /**
   * The card's Talk capability, enforced here too: only a projected entity that declares a
   * Conversation mode is addressed. Answers its declared voice, or the refusal.
   */
  async addressed(
    scope: BrowserScope,
    actorId: string,
    context: TrustedContext,
    note: RequestNote,
    allowDead: boolean | (() => Promise<boolean>) = false,
    guestRoom = false,
  ): Promise<Response | VoiceMode> {
    const select = this.bindings.observation?.select;
    if (select === undefined) return refusal(note, "inspector_unavailable", 503);
    const input = { version: 1, ...scope, objectId: actorId } as EntitySelectionRequest;
    const actor =
      (await this.bindings.observation?.speaker?.(input, context, guestRoom)) ??
      (await select(input, context, guestRoom)).physical;
    if (
      actor.lifecycle === "dead" &&
      !(typeof allowDead === "function" ? await allowDead() : allowDead)
    ) {
      note.outcome = "refused";
      return jsonResponse({ error: "conversation_not_active" }, 409);
    }
    if (actor.conversationMode !== undefined) return actor.conversationMode;
    note.outcome = "refused";
    return jsonResponse({ error: "talk_unavailable" }, 409);
  }

  /** An observation read's refusal or failure, answered with its stable code. */
  observationRefusal(note: RequestNote, error: unknown): Response {
    if (error instanceof BranchRefusedError) return refusal(note, error.code, 409);
    if (error instanceof AuthenticationRefusedError) {
      note.authorization = "unauthenticated";
      return authenticationRefusal(note, error);
    }
    if (error instanceof AuthorizationRefusedError) {
      note.authorization = "denied";
      return refusal(note, "authorization_refused", 403);
    }
    if (error instanceof BodyTooLargeError) return refusal(note, "request_too_large", 413);
    if (error instanceof ContractDecodeError || error instanceof SyntaxError)
      return refusal(note, "invalid_inspection_request", 400);
    if (error instanceof DayFeedRefusedError) {
      note.outcome = "refused";
      return jsonResponse({ error: error.code }, 409);
    }
    if (error instanceof EntitySelectionUnavailableError) {
      note.outcome = "refused";
      return jsonResponse({ error: "selection_unavailable" }, 409);
    }
    if (error instanceof JournalRouteNotFoundError) return refusal(note, "world_not_ready", 409);
    const response =
      runtimeFailureClass(error) === "database_unavailable"
        ? failure(note, error, "inspector_unavailable", 503)
        : failure(note, error, "inspection_failed", 500);
    this.logger.log(
      runtimeLogRecord(
        "error",
        "scene_observation_failed",
        {
          ...loggableIds(note.ids, note.callerIds),
          traceId: currentTrace()?.traceId,
          failureClass: note.failureClass,
        },
        error,
      ),
    );
    return response;
  }

  /**
   * One audited inspector read or operator action. Authentication and malformed requests are refused
   * before anything is recorded; an authorization refusal is recorded by the port, then answered 403.
   */
  async audited<I extends { readonly scope: RuntimeScope }, O>(
    request: Request,
    note: RequestNote,
    route: {
      readonly decode: (value: unknown) => I;
      readonly invalid: RuntimeResponseCode;
      /** A decode error answered by its own code instead of `invalid`. */
      readonly decodeRefusal?: (error: unknown) => Response | undefined;
      /** The most body bytes read; a larger body is answered by `tooLarge` unparsed. */
      readonly maxBodyBytes?: number;
      readonly tooLarge?: () => Response;
      readonly port: AuditedPort<I, O> | undefined;
      readonly right: GrantRight;
      /** The ID the request's trusted metadata derives from. */
      readonly seed: (input: I) => string;
      readonly ids: (input: I) => RuntimeLogIds;
      readonly answer: (output: O, input: I) => Response;
      readonly refuse: (error: unknown) => Response | undefined;
      readonly unavailable: RuntimeResponseCode;
      readonly failed: readonly [RuntimeResponseCode, RuntimeLogEvent];
    },
  ): Promise<Response> {
    // A bounded body is read and parsed once, after the session is verified and before any copy:
    // its scope is taken from the parsed body, so the request is never cloned.
    const maxBodyBytes = route.maxBodyBytes;
    try {
      let body: unknown;
      const identified = await this.authenticator.identifyWith(
        request,
        async () => {
          if (maxBodyBytes === undefined) body = await readBoundedJson(request);
          else {
            const text = await readBoundedText(request, maxBodyBytes);
            if (text === undefined) throw new BodyTooLargeError();
            body = JSON.parse(text);
          }
          return body;
        },
        note.inspection,
      );
      let input: I;
      try {
        input = route.decode(body);
        note.inspection?.select(input);
      } catch (error) {
        // A well-formed request over a bound has its own typed refusal; any other is invalid.
        return (
          route.decodeRefusal?.(error) ?? route.refuse(error) ?? refusal(note, route.invalid, 400)
        );
      }
      note.ids = route.ids(input);
      const port = route.port;
      if (port === undefined) return refusal(note, route.unavailable, 503);
      const seeded = { ...identified, commandId: route.seed(input) };
      const metadata = this.authenticator.metadata(seeded);
      let context: TrustedContext;
      try {
        context = await this.authenticator.authorize(
          seeded,
          metadata,
          route.right.grant,
          route.right.access,
        );
      } catch (error) {
        if (error instanceof AuthorizationRefusedError)
          await port.deny(input, identified.principalId, error.denial, metadata.correlationId);
        throw error;
      }
      note.authorization = "authorized";
      note.ids = {
        ...note.ids,
        correlationId: context.correlationId,
        requestId: context.requestId,
      };
      const output = await port.inspect(input, context);
      note.inspection?.served(output);
      return route.answer(output, input);
    } catch (error) {
      if (route.right.access === "read" && error instanceof BranchRefusedError)
        return refusal(note, error.code, 409);
      if (error instanceof BodyTooLargeError)
        return (
          route.tooLarge?.() ??
          refusal(note, maxBodyBytes === undefined ? "request_too_large" : route.invalid, 413)
        );
      if (error instanceof AuthenticationRefusedError) {
        note.authorization = "unauthenticated";
        return authenticationRefusal(note, error);
      }
      if (error instanceof AuthorizationRefusedError) {
        note.authorization = "denied";
        return refusal(note, "authorization_refused", 403);
      }
      const refused = route.refuse(error);
      if (refused !== undefined) return refused;
      if (error instanceof ContractDecodeError || error instanceof SyntaxError)
        return refusal(note, route.invalid, 400);
      // PostgreSQL is unreachable: nothing was returned or changed and no audit row could be
      // written, so the request is refused as unavailable, retryable later, rather than failed
      //. Either way the Worker caught the cause, so it logs it.
      const [code, event] = route.failed;
      const response =
        runtimeFailureClass(error) === "database_unavailable"
          ? failure(note, error, route.unavailable, 503)
          : failure(note, error, code, 500);
      this.logger.log(
        runtimeLogRecord(
          "error",
          event,
          {
            ...loggableIds(note.ids, note.callerIds),
            traceId: currentTrace()?.traceId,
            failureClass: note.failureClass,
          },
          error,
        ),
      );
      return response;
    }
  }
}

/** A sound made at a resident: the command it is, and the server's words that tell the resident. */
interface SoundTo {
  readonly type: typeof VISITOR_SOUND;
  readonly fields: { readonly action: unknown };
  readonly cue: string;
}

function writingOf({ payload }: WorldCommandInput["command"]): string {
  const { text } = payload as { text?: unknown };
  if (!validWriting(text) || Object.keys(payload as object).length !== 3)
    throw new ContractDecodeError(
      "payload",
      `expected a target and 1 to ${WRITING_LENGTH} characters`,
    );
  return text;
}

/** The words stay private even when a strike names its tool or target. */
function attemptOf({ payload }: WorldCommandInput["command"]): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const { action, held } = payload as { action?: unknown; held?: unknown };
  // Only this worker names held words.
  if (held !== undefined) throw new ContractDecodeError("payload", "expected an action");
  return validSpeechText(action) ? action : undefined;
}

function soundTo({ action }: VisitorOffer["payload"]): SoundTo {
  const { kind } = action as { kind: Parameters<typeof soundCue>[0] };
  return { type: VISITOR_SOUND, fields: { action }, cue: soundCue(kind) };
}

/** A visitor command whose answer only its sender sees: a referee attempt or a sense. */
function senderOnlyVisitorCommand(type: string): boolean {
  return type === VISITOR_REFEREE || type === VISITOR_SENSE;
}

/**
 * When to retry a world command PostgreSQL or its owner could not take (issue 1968). Decision: the
 * 1 s hint `world_catching_up` and the owner mailbox already give; a retry during an outage is
 * refused again without a durable effect, so a short hint costs a refused request, not work.
 */
const UNAVAILABLE_RETRY = { "retry-after": "1" } as const;

/** How often a chosen act is judged again when the world moved between its reading and its lock. */
const CHOSEN_ATTEMPTS = 3;
/** How often one attempt asks the referee, when what the player could do keeps changing. */
const REFEREE_ASKS = 3;
const AI_DECISION = { voiceMode: "interpreted", text: "AI decision" } as const;

type Ask = WorldCommandInput["ask"];
type Ruled = Pick<WorldCommandResult, "commandId" | "value"> & { readonly ask?: Ask };

/** A player's attempt in their own words, as each ask of the referee sends it. */
interface Attempt {
  readonly speech: AttemptDetails | undefined;
  readonly beforePick?:
    | ((type: string, payload: Record<string, unknown>) => Promise<void>)
    | undefined;
  readonly scope: RuntimeScope;
  readonly context: TrustedContext;
  /** Its payload, without the words when they are held apart. */
  readonly payload: object;
  readonly said?: string;
  readonly pending?: WorldCommandInput["pendingClarification"];
  readonly mcpClientId?: string;
}

/** What a player's own words became, and where they stood when they said them. */
interface ChosenAct {
  readonly direct: boolean;
  readonly ask?: Ask;
  readonly attemptId: CommandId;
  readonly offer: VisitorOffer;
  readonly spaceId: SpaceId;
}

interface BuiltVisitorCommand {
  readonly talkMessage?: string;
  readonly answerLines?: readonly AnswerLine[];
  readonly ask?: Ask;
  readonly scope: RuntimeScope;
  readonly who: TrustedContext & {
    readonly personaId: WorldPersonaId;
    readonly worldMembershipId: WorldMembershipId;
  };
  readonly correlationId: RuntimeRequestMetadata["correlationId"];
  readonly id: string;
  readonly type: string;
  readonly payload: object;
  /** Reads the revision a first attempt is judged on. */
  readonly revision?: boolean;
  readonly mcpClientId?: string | undefined;
  /** The room the act belongs to, checked by its owner under the lock. */
  readonly spaceId?: SpaceId | undefined;
  /** The invitations the act rewrites, checked with it. */
  readonly invited?: VisitorOffer["invited"];
  /** The words of a writing, kept apart from the command that names their id. */
  readonly writing?: HeldWords | undefined;
  /** The words of an attempt, kept apart likewise. */
  readonly attempt?: HeldWords | undefined;
  readonly retry?: Pick<WorldCommandInput, "earlierAsks" | "pendingClarification">;
}

/** What visitors hear, sense and hold unseen, and who goes after them: no answer to a command carries it. */
const HIDDEN_EVENTS: ReadonlySet<string> = new Set([
  VISITOR_DECISION,
  VISITOR_HEARING,
  VISITOR_HOLDING,
  VISITOR_SENSE,
  "pursuit.found",
  "pursuit.lost",
  "pursuit.tracked",
]);

/** The event of the act itself, after the marker of a player who came back into play with it. */
const ownEvent = <Event extends { readonly type: string }>(events: readonly Event[]) =>
  events.find(({ type }) => type !== "visitor.standing");

/** A world command's committed or rejected receipt, new or (`replayed`) stored. */
function worldResult(
  note: RequestNote,
  result: WorldCommandResult,
  replayed?: "replayed",
  visitor?: WorldCommandInput["command"],
  referral?: SpeechReferral,
): Response {
  note.outcome = replayed ?? result.outcome;
  if (note.outcome === "rejected") note.rejection = rejectionCode(result);
  if (result.value.status === "committed") note.revision = result.value.revision;
  const {
    ask: _ask,
    addressed: _addressed,
    ...publicResult
  } = result as WorldCommandResult & { ask?: Ask; addressed?: AddressedLine };
  const visible = {
    ...publicResult,
    events: withoutGames(result.events, visitor?.type)
      .filter(({ type }) => !HIDDEN_EVENTS.has(type))
      .map(withoutBeliefs),
  };
  const receipt = visitor ? visitorReceipt(visible, visitor) : visible;
  return jsonResponse(
    encodeCanonicalNode(referral ? { ...receipt, referral } : receipt),
    worldResultStatus(result),
  );
}

/** A recorded condition without its lead, which may be a thing this visitor has not discovered. */
function withoutLead<Transition extends { readonly condition?: UseCondition }>({
  condition,
  ...transition
}: Transition) {
  if (!condition) return transition;
  const { lead: _lead, ...seen } = condition;
  return { ...transition, ...(Object.keys(seen).length > 0 && { condition: seen }) };
}

/** The numbers left out between an act's events would say how many private ones stand there. */
const withoutPlace = ({
  streamSequence: _stream,
  partitionSequence: _partition,
  ...event
}: WorldCommandResult["events"][number]) => event;

function visitorReceipt(result: WorldCommandResult, command: WorldCommandInput["command"]) {
  if (result.value.status === "denied")
    return { ...result, value: { ...result.value, reason: VISITOR_DENIED } };
  const events = result.events.map((event) => {
    // Secondary drafts carry canonical actor IDs even when the visitor used a protected handle.
    if (
      event.type === "visitor.quiet" ||
      (command.type === VISITOR_REFEREE && event.type !== VISITOR_REFEREE) ||
      ("kernelEvent" in (event.payload as object) && isVisitorCommand(command.type))
    ) {
      const payload = {};
      return { ...event, policyVersions: {}, payload, payloadHash: computePayloadHash(payload) };
    }
    if (event.type === VISITOR_SPEECH) return speechReceipt(event);
    if (event.type === VISITOR_BROUGHT) return broughtReceipt(event);
    if (event.type === VISITOR_MEDIA) return mediaReceipt(event);
    if (event.type === VISITOR_COMMONS) return commonsReceipt(event);
    if (event.type === VISITOR_FASTENING) return fasteningReceipt(event);
    if (event.type === VISITOR_SOUND) return soundReceipt(event);
    if (event.type === VISITOR_EXAMINED) return examinedReceipt(event);
    if (event.type === VISITOR_MOBILITY) {
      // Witnesses, nested contents and policy scopes belong to the journal.
      const payload = { kind: (event.payload as { kind: string }).kind };
      return { ...event, policyVersions: {}, payload, payloadHash: computePayloadHash(payload) };
    }
    // A successful use records resolved object IDs. Return the visitor's public operands.
    if (event.type === VISITOR_USE || event.type === VISITOR_REFEREE) {
      if (event.type === VISITOR_USE) {
        // Physical observations may follow any act. Their source and prior pose are private.
        if ("notice" in (event.payload as object)) return damageReceipt(event);
        // A command result has already shed the journal delta. Still project the caller's handles.
        const use = event.payload as { kind?: string };
        if (use.kind === "hit" || use.kind === "mend" || "damage" in use || "restoration" in use) {
          const { action } = command.payload as {
            action?: { kind: string; toolId?: string; targetId: string; materialId?: string };
          };
          if (!action)
            return {
              ...event,
              policyVersions: {},
              payload: {},
              payloadHash: computePayloadHash({}),
            };
          const { kind, toolId, targetId, materialId } = action;
          const payload = {
            kind,
            use: kind,
            ...(toolId && { toolId }),
            targetId,
            ...(materialId && { materialId }),
            ...((event.payload as VisitorUsePayload).confirmed && { confirmed: true }),
          };
          return {
            ...event,
            policyVersions: {},
            payload,
            payloadHash: computePayloadHash(payload),
          };
        }
        if (command.type === VISITOR_SHOVE) {
          const target = command.payload as { characterId: string } | { objectId: string };
          const payload = {
            use: "shove",
            targetId: "characterId" in target ? target.characterId : target.objectId,
          };
          return {
            ...event,
            policyVersions: {},
            payload,
            payloadHash: computePayloadHash(payload),
          };
        }
        if (command.type === VISITOR_TEAR) {
          const { deed: _deed, ...torn } = event.payload as VisitorUsePayload;
          const { target: targetId } = command.payload as { target: string };
          const payload = withoutLead({ ...torn, targetId });
          return { ...event, payload, payloadHash: computePayloadHash(payload) };
        }
        // An asked act names its operands within what was asked.
        const { action = command.payload } = command.payload as { action?: unknown };
        const { toolId, targetId } = action as VisitorUsePayload;
        const {
          asked: _character,
          deed: _deed,
          work: _work,
          ...used
        } = event.payload as VisitorUsePayload;
        const payload = withoutLead({ ...used, ...(toolId && { toolId }), targetId });
        return { ...event, payload, payloadHash: computePayloadHash(payload) };
      }
      const { effect, outcome } = event.payload as VisitorRefereePayload;
      if (!effect.transition) return event;
      const targetId =
        (command.payload as { targetId?: string }).targetId ??
        (result.value.status === "committed" ? result.value.refereeTargetId : undefined);
      const toolId =
        (command.payload as { toolId?: string }).toolId ??
        (result.value.status === "committed" ? result.value.refereeToolId : undefined);
      if (!targetId || !toolId) throw new TypeError("Missing visitor referee operand handle.");
      const payload = {
        outcome: { ...outcome, targetId, toolId },
        effect: { ...effect, transition: withoutLead({ ...effect.transition, targetId }) },
      };
      return { ...event, payload, payloadHash: computePayloadHash(payload) };
    }
    if (event.type !== VISITOR_TRANSITION) return event;
    const {
      places: _places,
      arrivalWay: _arrivalWay,
      heardArrivals: _heardArrivals,
      heardDepartures: _heardDepartures,
      arrivals: _arrivals,
      departures: _departures,
      from: _from,
      forGood: _forGood,
      ...payload
    } = decodeVisitorTransition(event);
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  });
  if (result.value.status === "committed" && result.value.refereeTargetId) {
    const { refereeTargetId: _target, refereeToolId: _tool, ...value } = result.value;
    return { ...result, value, events: events.map(withoutPlace) };
  }
  return { ...result, events: events.map(withoutPlace) };
}
