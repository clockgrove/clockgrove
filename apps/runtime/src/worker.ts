import {
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  BranchRefusedError,
  CanonicalNodeError,
  computePayloadHash,
  DeliveryRefusedError,
  decodeVisitorTransition,
  encodeCanonicalNode,
  ForkRefusedError,
  freeTextRefusal,
  GraphNodeNotFoundError,
  GraphTraversalRefusedError,
  type IdentityLinkPort,
  IngestionRequestConflictError,
  IngestionRequestNotDeletableError,
  IngestionRequestNotFoundError,
  IngestionRequestRefusedError,
  IngestionSourceLimitError,
  InspectedCommandNotFoundError,
  InspectedEventNotFoundError,
  InspectedScheduleNotFoundError,
  InspectorRateLimitedError,
  isRuleControlCommand,
  isTrustedId,
  isVisitorCommand,
  type Journal,
  JournalRevisionConflictError,
  JournalRouteNotFoundError,
  mediaReceipt,
  normalizeInboundEnvelope,
  PAIRED_FIXTURE_INPUT,
  PartitionStateIntegrityError,
  PreviewCredentialDenied,
  RuntimeActionRateLimitedError,
  type RuntimeAuthorizationDenial,
  type RuntimeAuthorizationResult,
  type RuntimeFailureClass,
  type RuntimeLogEvent,
  type RuntimeLogger,
  type RuntimeLogIds,
  type RuntimeLogOutcome,
  type RuntimeResponseCode,
  resolveInboundSourceIdentity,
  runtimeLogRecord,
  type SafetyRuleName,
  safeMcpNetworkRefusal,
  speechReceipt,
  TokenRefusedError,
  VISITOR_ANSWER,
  VISITOR_BRING,
  VISITOR_HEARING,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_SENSE,
  VISITOR_SPEECH,
  VISITOR_TEAR,
  VISITOR_TRANSITION,
  VISITOR_USE,
  VISITOR_WITHDRAW,
  VISITOR_WRITE,
  type VisitorOffer,
  type VisitorRefereePayload,
  type VisitorUsePayload,
  validSpeechText,
  validWriting,
  WORLD_INGEST_GRANT,
  type WorldCommandResult,
  WorldContinuationPendingError,
  WRITING_LENGTH,
  withoutActBelief,
} from "@clockgrove/application";
import {
  type ActorHouseholdRequest,
  type ActorHouseholdView,
  type ActorMuteRequest,
  type ActorMuteView,
  type AuthoringWorkflowRequest,
  type AuthoringWorkflowView,
  type BringingCap,
  type BringingPolicy,
  type BrowserScope,
  type ChangeViewedSpace,
  type ClientPresents,
  type ClientViewTrace,
  CONNECTION_TICKET_ROUTE,
  type CommandId,
  CommandIdempotencyInvariantError,
  type ContextInspection,
  type ContextInspectRequest,
  ContractDecodeError,
  type ConversationSession,
  type CreatePreviewPair,
  capBringing,
  DEFAULT_CHANNEL,
  type DecisionCognitionRequest,
  type DecisionCognitionView,
  type DecisionCounterfactualRequest,
  type DocumentChangeRequest,
  type DocumentReadRequest,
  type DocumentVersionView,
  decodeActorMuteRequest,
  decodeAuthoringWorkflowRequest,
  decodeBrowserScope,
  decodeCanonicalNode,
  decodeChangeViewedSpace,
  decodeClientViewTraceRequest,
  decodeConnectionTicketRequest,
  decodeContextInspectRequest,
  decodeCreatePreviewPair,
  decodeDecisionCognitionRequest,
  decodeDecisionCounterfactualRequest,
  decodeDocumentChangeRequest,
  decodeDocumentReadRequest,
  decodeEntitySelectionRequest,
  decodeFlashbackMarksRequest,
  decodeFlashbackRequest,
  decodeGiftRequest,
  decodeInfluenceRequest,
  decodeIngestionDeletion,
  decodeIngestionRequest,
  decodeObservationRequest,
  decodeOpaqueId,
  decodePairedPreviewAdvance,
  decodePreviewActivityRequest,
  decodePreviewDecisionComparison,
  decodePreviewRuleExperiment,
  decodePurchaseRequest,
  decodeRecordedWhyRequest,
  decodeResidentHistoryRequest,
  decodeRunInspectRequest,
  decodeRunSearchRequest,
  decodeRuntimeNoOpRequest,
  decodeSayRequest,
  decodeSceneInterest,
  decodeSettingsRequest,
  decodeSettingsTargetRequest,
  decodeStartAuthoringWorkflowRequest,
  decodeUsageAdmissionHookRequest,
  decodeUsageBudgetRequest,
  decodeUsageQueryRequest,
  decodeUsageWebhookRequest,
  decodeWorldDayFeedRequest,
  decodeWorldDirectoryRequest,
  decodeWorldModeRequest,
  decodeWorldOfferRequest,
  type EcologyObservation,
  type EntitySelection,
  type EntitySelectionRequest,
  encodeAuthoringWorkflowView,
  encodeFlashback,
  encodeWorldAwaySummary,
  encodeWorldDayFeed,
  encodeWorldStatus,
  type Flashback,
  type FlashbackMarks,
  type FlashbackMarksRequest,
  type FollowDisposition,
  type GraphTraversal,
  IDENTITY_LINK_ROUTE,
  INGESTION_MAX_REQUEST_BYTES,
  IngestionAudioTooLongError,
  type IngestionDeletionRequestInput,
  IngestionMediaTypeError,
  type IngestionRequestInput,
  IngestionSourceTooLargeError,
  type LivingScene,
  MEDIA_KINDS,
  type MediaEntitlements,
  type MediaKind,
  mediaEntitlements,
  type PairedPreviewAdvanceRequest,
  type PairedPreviewAdvanceResult,
  type PreviewActivityReceipt,
  type PreviewActivityRequest,
  type PreviewDecisionComparison,
  type PreviewDecisionComparisonRequest,
  type PreviewPairHandles,
  type PreviewRuleExperiment,
  type PrincipalId,
  type PurchaseRequest,
  type RecordedWhy,
  type ResidentHistory,
  type ResidentHistoryRequest,
  type RuleFiringReadRequest,
  type RuleFiringView,
  type RunInspectRequest,
  type RunSearch,
  type RunSearchRequest,
  type RunWalk,
  SCENE_PROTOCOL,
  SCENE_TICKET_PREFIX,
  type SceneInterest,
  type SettingsReadRequest,
  type SettingsRequest,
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
  wireValue,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type { WorldState } from "@clockgrove/domain";
import {
  ActorMuteRefusedError,
  currentTrace,
  freshTraceId,
  withTrace,
} from "@clockgrove/persistence";
import {
  ACTIVATION_ROUTES,
  type ActivationOwners,
  type ActivationRoute,
  activationCall,
  activationRefusal,
} from "./activation-routes.js";
import { decodeActorHouseholdInput } from "./actor-household.js";
import type { CanonicalRuntimeStateSource } from "./canonical-state.js";
import { nowDate } from "./clock.js";
import { consoleRuntimeLogger } from "./cloudflare-logs.js";
import {
  ActorMuteTargetNotFoundError,
  type CognitionChangeOutcome,
  DocumentNotFoundError,
  GOVERN_GRANT,
  ManifestNotFoundError,
} from "./cognition.js";
import { signConnectionTicket, verifyConnectionTicket } from "./connection-tickets.js";
import {
  BRANCH_SESSION_ROUTES,
  CONVERSATION_REFUSAL_STATUS,
  CONVERSATION_ROUTES,
  type ConversationCall,
  ConversationRefusedError,
  type ConversationRoute,
  type ConversationStores,
  conversationCall,
  FREE_TEXT_CONVERSATION_ROUTES,
  lastTalkFrame,
  READ_CONVERSATION_ROUTES,
  type TurnOwners,
} from "./conversations.js";
import type { CostTotals } from "./cost-totals.js";
import { DecisionNotFoundError } from "./decision-cognition.js";
import { type DeliveryStores, deliveryConsentCall, previewInboxCall } from "./delivery-routes.js";
import type { FlashbackInput } from "./flashback.js";
import {
  decodeGraphTraversalInput,
  GRAPH_ROUTES,
  type GraphTraversalInput,
} from "./graph-inspector.js";
import {
  GUEST_JOIN_ROUTE,
  GUEST_PERCEPTIONS_ROUTE,
  GUEST_TALK_ROUTE,
  guestJoin,
  isGuestPrincipal,
} from "./guest-shared.js";
import {
  DECLINED_LINE,
  decodeGuestTalkRequest,
  guestTalkId,
  guestThread,
  guestTurnContext,
  moderationReason,
  residentAct,
  spokenLines,
  UNHEARD_REASON,
} from "./guest-talk.js";
import { identityLink } from "./identity-links.js";
import type { IngestionAccepted } from "./ingestion.js";
import {
  type CausalEntryInput,
  type CausalEntryView,
  decodeCausalChainInput,
  decodeRuntimeActionInput,
  decodeRuntimeStateInput,
  entryIdentity,
  INSPECT_GRANT,
  OBSERVE_GRANT,
  OPERATE_GRANT,
  type RuntimeActionInput,
  type RuntimeOperatorActionOutcome,
  type RuntimeStateInput,
  type RuntimeStateView,
} from "./inspector.js";
import {
  type ResourceIntent,
  resourceCommand,
  resourceCommandId,
  resourceReceipt,
  sayAudience,
  scriptedSay,
} from "./interactions.js";
import { decodeJournalInput, type JournalInput, type JournalPage } from "./journal-inspector.js";
import { MemoryRuntimeLocalStorage } from "./local-storage.js";
import { OwnerMailboxError } from "./mailbox.js";
import {
  MCP_INSTALL_GRANT,
  MCP_ROUTES,
  type McpRuntimeAction,
  type McpRuntimePort,
} from "./mcp.js";
import {
  answerMedia,
  decodeMediaRequest,
  deskBudgetSpent,
  MEDIA_ROUTES,
  type MediaDeskPort,
  type MediaPath,
  mediaFile,
  mediaOpening,
  NOT_OPENED,
  type Openable,
  ownMedia,
} from "./media-desk.js";
import { decodeModelCallSearch, type ModelCallPage, type ModelCallSearch } from "./model-calls.js";
import { decodeModelCostQuery, type ModelCostQuery } from "./model-costs.js";
import {
  decodeModelRerun,
  decodeRerunBudget,
  type ModelRerun,
  type RerunBudget,
} from "./model-rerun.js";
import { DayFeedRefusedError, EntitySelectionUnavailableError } from "./observation.js";
import {
  AUTHORIZATION_REFUSED_RESULT,
  type NoOpRequestMetadata,
  recordNoOpDenial,
  SpaceDO,
  StoredRejectionError,
  storedNoOpOutcome,
} from "./owners.js";
import {
  PERSONAL_DETAILS_HEADER,
  type PersonalDetailsPort,
  personalDetailsDoor,
  personalDetailsJudged,
  personalDetailsSeen,
} from "./personal-details.js";
import {
  decodePolicyBindingRetireRequest,
  decodePolicyBindingsRequest,
  PolicyBindingNotFoundError,
  type PolicyBindingRetirementView,
  type PolicyBindingRetireRequest,
  type PolicyBindingsRequest,
  type PolicyBindingsView,
} from "./policy-bindings.js";
import {
  decodePrivateWorldBody,
  type PrivateWorldAction,
  type PrivateWorldsPort,
  privateWorldAction,
  privateWorldAnswer,
} from "./private-worlds.js";
import {
  mayHoldPurchaseGrant,
  PURCHASE_GRANT,
  purchaseCommand,
  purchaseReceipt,
  purchaseRequestCommandId,
} from "./purchases.js";
import { withRequestTrace } from "./request-trace.js";
import { runtimeRouteName } from "./routing.js";
import {
  decodeRuleFiringInput,
  RuleFiringNotFoundError,
  RuleFiringReadDeadlineError,
} from "./rule-inspector.js";
import { RunNotFoundError } from "./runs.js";
import {
  findSensitiveText,
  SENSITIVE_TEXT_STATUS,
  screenSensitiveText,
  sensitiveTextRefusal,
  stringLeaves,
} from "./sensitive-text.js";
import {
  authenticationRefusalBody,
  type IdentifiedRuntimeRequest,
  type RuntimeRequestMetadata,
  type TrustedRuntimeRequestAuthenticator,
} from "./trusted-composition.js";
import {
  type NoOpResponse,
  RuntimeEpochConflictError,
  type RuntimeInstanceId,
  RuntimeRouteNotFoundError,
  type RuntimeScope,
} from "./types.js";
import { UsageSigningUnavailableError } from "./usage-webhooks.js";
import type { ClientViewInput } from "./view-trace.js";
import { VISITOR_DENIED } from "./visitors.js";
import {
  authorizeVisitorReceipt,
  decodeWorldCommandInput,
  generatedId,
  isBranchPhysicalCommand,
  isWorldWatcher,
  type PrepareBuiltOptions,
  type PreparedBuiltCommand,
  type PreparedCommandFields,
  privateVisitorReceipt,
  refuseOnlooker,
  refuseWatcher,
  runtimeFailureClass,
  runtimeFailureDetail,
  unplacedDenial,
  visitorLogIds,
  WorldCatchingUpError,
  type WorldCommandInput,
  WorldOwnerFailedError,
  WorldOwnerUnavailableError,
  worldAuthorization,
  worldCommandGrant,
} from "./world-commands.js";

export interface RuntimeRequestAuthenticator {
  /** Returns a context established by the trusted composition boundary. */
  authenticate(request: Request): Promise<TrustedContext>;
}

export interface RuntimeOwnerBindings {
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
  ) => Promise<Response>;
  /** Worlds people start and enter by invitation; absent, their routes answer 503. */
  readonly privateWorlds?: PrivateWorldsPort;
  /** Management's identity links (`IDENTITY_LINK_ROUTE`); absent, linking answers 503. */
  readonly identityLinking?: IdentityLinkPort | undefined;
  /** Signs and checks scene stream connection tickets; absent, the exchange and the join answer 503. */
  readonly connectionTickets?: { readonly secret: string };
  /** Holds heard text with real personal details (issue 1889); absent, nothing is judged. */
  readonly personalDetails?: PersonalDetailsPort;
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
  /** Keeps a writing's checked words apart from the journal, for the command that names their id. */
  readonly writings?: {
    /** The id that stands for a command's words, and only for those (`heldWordsId`). */
    id(kind: "writing" | "attempt", commandId: string, words: string): Promise<string>;
    /** False when the command already holds other words. */
    hold(
      scope: RuntimeScope,
      context: TrustedContext,
      writing: string,
      words: string,
    ): Promise<boolean>;
    drop(scope: RuntimeScope, context: TrustedContext, writing: string): Promise<void>;
  };
  /** Erases the file and words of a thing just torn up; what fails is tried again by the cron. */
  readonly eraseTorn?: (thing: string) => Promise<void>;
  /** The optional media desk (`MEDIA_DESK`); absent or `invalid`, every media route answers off. */
  readonly mediaDesk?: MediaDeskPort | "invalid" | undefined;
  readonly observation?: {
    observe(scope: BrowserScope, context: TrustedContext): Promise<LivingScene>;
    structuralRelationships?(
      scope: BrowserScope,
      context: TrustedContext,
    ): Promise<{
      version: 1;
      relationships: readonly import("@clockgrove/domain").StructuralRelationship[];
    }>;
    select?(input: EntitySelectionRequest, context: TrustedContext): Promise<EntitySelection>;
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
  readonly worldCommands?: {
    look?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<import("./world-commands.js").PostgreSqlCommandOwner["look"]>;
    visitorContext?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<import("./world-commands.js").PostgreSqlCommandOwner["visitorContext"]>;
    visitorMap?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): ReturnType<import("./world-commands.js").PostgreSqlCommandOwner["visitorMap"]>;
    visitorEvents?(
      scope: RuntimeScope,
      context: TrustedContext,
      query: import("./guest-perceptions.js").VisitorEventQuery,
    ): ReturnType<typeof import("./guest-perceptions.js").readVisitorPage>;
    /** A visitor's open plot and its away report (`shared_plot`). */
    visitorPlot?(
      scope: RuntimeScope,
      context: TrustedContext,
      query: import("./visitor-plot.js").VisitorPlotQuery,
    ): ReturnType<import("./world-commands.js").PostgreSqlCommandOwner["visitorPlot"]>;
    /** Who left a photo or recording the visitor can reach, and when (`shared_who_left`). */
    visitorLeft?(
      scope: RuntimeScope,
      context: TrustedContext,
      target: string,
      before?: string,
    ): ReturnType<import("./world-commands.js").PostgreSqlCommandOwner["visitorLeft"]>;
    /** A shared guest's perceptions since its last read (issue 1761). */
    guestPerceptions?(
      scope: RuntimeScope,
      context: TrustedContext,
      eventIds?: readonly string[],
    ): ReturnType<typeof import("./guest-perceptions.js").readGuestPerceptions>;
    prepare(
      input: WorldCommandInput,
      principalId: import("@clockgrove/contracts").PrincipalId,
      /** The caller's external identity: with it, `standing` is read (issue 1970). */
      externalIdentityId?: string,
    ): Promise<{
      readonly ready: boolean;
      readonly tenantMember: boolean;
      readonly stored?: WorldCommandResult;
      /** The space's mode, read for a command not yet decided (0085). */
      readonly mode?: WorldModeState;
      /** The caller's membership stamp, read with its tenant membership (issue 1970). */
      readonly standing?: string;
    }>;
    submit(input: WorldCommandInput, context: TrustedContext): Promise<WorldCommandResult>;
    /** The sensitive-looking values the world's installed pack wrote, read as the caller; absent, none are exempt. */
    authoredSensitiveValues?(
      scope: RuntimeScope,
      context: TrustedContext,
    ): Promise<ReadonlySet<string>>;
    /** The line a resident's author wrote for when it has no other answer. */
    plainLine?(scope: RuntimeScope, context: TrustedContext, actorId: string): Promise<string>;
    /** Prepares a command the server builds, in one connection (`PostgreSqlCommandOwner`). */
    prepareBuilt?(
      scope: RuntimeScope,
      principalId: import("@clockgrove/contracts").PrincipalId,
      commandId: import("@clockgrove/contracts").CommandId,
      build: (fields: PreparedCommandFields) => WorldCommandInput,
      options?: PrepareBuiltOptions,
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
  readonly refereeBudgets?: AuditedPort<
    ReturnType<typeof decodeRefereeBudget>,
    { enabled: boolean; limitMicrousd: number }
  >;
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

/** What one request learned on its way, for its one answered record. Closed values only. */
/**
 * A request's ids for its log record, less any caller-sent value holding a sensitive-looking detail
 * and, for a visitor's command (`callerIds`), any command, correlation or request ID not in the
 * generated form: the record is written whether the command went ahead or was refused.
 */
function loggableIds(ids: RuntimeLogIds, callerIds = false): RuntimeLogIds {
  return Object.fromEntries(
    Object.entries(callerIds ? visitorLogIds(ids) : ids).filter(
      ([, value]) => typeof value !== "string" || findSensitiveText(value).length === 0,
    ),
  ) as RuntimeLogIds;
}

interface RequestNote {
  ids: RuntimeLogIds;
  authorization: RuntimeAuthorizationResult;
  outcome?: RuntimeLogOutcome;
  code?: RuntimeResponseCode;
  routingEpoch?: bigint;
  revision?: string;
  failureClass?: RuntimeFailureClass;
  /** The authorized caller holds `runtime:world-operate`: a server failure's body names its detail. */
  operator?: boolean;
  /** A visitor's command: its caller-made IDs are logged only in the generated form. */
  callerIds?: boolean;
  /** A usage budget left the text unjudged, so it was held; never in an answer. */
  spent?: boolean;
}

/** The outcome each stable error code stands for, when no command outcome was set. */
const CODE_OUTCOMES: Readonly<Record<RuntimeResponseCode, RuntimeLogOutcome>> = {
  authentication_refused: "refused",
  authorization_refused: "refused",
  invalid_noop_command: "refused",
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
  inspector_unavailable: "unavailable",
  durable_state_corrupt: "failed",
  noop_command_failed: "failed",
  world_command_failed: "failed",
  inspection_failed: "failed",
  invalid_runtime_action: "refused",
  message_not_found: "refused",
  publication_not_failed: "refused",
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

/**
 * The request body as UTF-8 text, or undefined when it is longer than `max` bytes: a declared
 * Content-Length over the bound is refused unread, and a streamed body stops being read at the bound.
 */
/** A bounded body exceeded its bound; answered by the route's `tooLarge`, unparsed. */
class PairedTurnInterruptedError extends Error {}

class BodyTooLargeError extends Error {
  constructor() {
    super("request body exceeds its bound");
    this.name = "BodyTooLargeError";
  }
}

async function readBoundedText(request: Request, max: number): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // Released before decoding, so at most the joined bytes and their text are held together.
  chunks.length = 0;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Invalid UTF-8 is a malformed body, answered by the route's `invalid` like malformed JSON.
    throw new SyntaxError("request body is not UTF-8");
  }
}

/** The logged IDs of a traversal entry: its scope, and its command when it starts from one. */
function entryLogIds(input: CausalEntryInput): RuntimeLogIds {
  return { ...input.scope, ...("commandId" in input ? { commandId: input.commandId } : {}) };
}

/** An entry's stable refusals: each unknown entry kind has its own code. */
/**
 * Input decoding has already finished when an audited port runs or its answer is encoded, so a
 * decode error then is a producer defect: a server failure (500, logged), never the caller's 400.
 */
async function producerDefectsFail<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof ContractDecodeError ||
      error instanceof CanonicalNodeError ||
      error instanceof SyntaxError
    )
      throw new Error("recorded evidence decoding failed", { cause: error });
    throw error;
  }
}

function entryRefusal(note: RequestNote, error: unknown): Response | undefined {
  if (error instanceof InspectedCommandNotFoundError)
    return refusal(note, "command_not_found", 404);
  if (error instanceof InspectedEventNotFoundError) return refusal(note, "event_not_found", 404);
  if (error instanceof InspectedScheduleNotFoundError)
    return refusal(note, "schedule_not_found", 404);
  if (error instanceof InspectorRateLimitedError)
    return refusal(note, "inspection_rate_limited", 429);
  return undefined;
}

function graphRefusal(note: RequestNote, error: unknown): Response | undefined {
  if (error instanceof GraphTraversalRefusedError)
    return refusal(note, error.code, error.code === "graph_deadline_exceeded" ? 503 : 422);
  if (error instanceof GraphNodeNotFoundError) return refusal(note, "graph_node_not_found", 404);
  if (error instanceof InspectorRateLimitedError)
    return refusal(note, "inspection_rate_limited", 429);
  return undefined;
}

/** An operator action's refusals by outcome; `repaired`, `replayed` and `reconciled` answer 200. */
const ACTION_REFUSALS: Readonly<
  Partial<Record<RuntimeOperatorActionOutcome, readonly [RuntimeResponseCode, number]>>
> = {
  "not-found": ["message_not_found", 404],
  "not-failed": ["publication_not_failed", 409],
  "not-published": ["message_not_published", 409],
};

export class RuntimeWorker {
  constructor(
    private readonly authenticator: TrustedRuntimeRequestAuthenticator,
    private readonly bindings: RuntimeOwnerBindings,
    private readonly logger: RuntimeLogger = consoleRuntimeLogger,
  ) {}

  fetch(request: Request): Promise<Response> {
    return withRequestTrace(request, () => this.route(request));
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname.startsWith("/v1/runtime/mcp/")) {
      const action = url.pathname.slice("/v1/runtime/mcp/".length);
      if (!(MCP_ROUTES as readonly string[]).includes(action))
        return jsonResponse({ error: "not_found" }, 404);
      try {
        const identified = await this.authenticator.identify(request.clone());
        const context = await this.authenticator.authorize(
          identified,
          undefined,
          MCP_INSTALL_GRANT,
        );
        if (!this.bindings.mcp) return jsonResponse({ error: "mcp_unavailable" }, 503);
        const input: unknown = await request.json();
        if (!input || typeof input !== "object" || Array.isArray(input))
          return jsonResponse({ error: "invalid_mcp_request" }, 400);
        return jsonResponse(
          await this.bindings.mcp.execute(
            action as McpRuntimeAction,
            input as Record<string, unknown>,
            context,
          ),
          200,
          action === "list"
            ? {
                "X-Clockgrove-MCP-Strictly-Public": String(
                  this.bindings.mcpStrictlyPublic?.() === true,
                ),
              }
            : {},
        );
      } catch (error) {
        if (error instanceof AuthenticationRefusedError)
          return jsonResponse(authenticationRefusalBody(error), 401);
        if (error instanceof AuthorizationRefusedError)
          return jsonResponse({ error: "authorization_refused" }, 403);
        // Closed refusal codes only; no request body, provider text or exception enters logs.
        if (error instanceof PreviewCredentialDenied)
          return jsonResponse({ error: error.code }, 403);
        const refusal = safeMcpNetworkRefusal(error);
        return jsonResponse(
          { error: refusal?.code ?? "mcp_operation_failed" },
          refusal ? 400 : 503,
        );
      }
    }
    if (request.method === "POST" && url.pathname === CONNECTION_TICKET_ROUTE)
      return this.answer("scene_observation_answered", (note) =>
        this.connectionTicket(request, note),
      );
    if (request.method === "GET" && url.pathname === "/v1/projection")
      return this.joinScene(request);
    if (request.method === "POST" && url.pathname === IDENTITY_LINK_ROUTE)
      return this.answer("runtime_action_answered", async (note) => {
        try {
          return await identityLink(
            request,
            this.authenticator,
            this.bindings.identityLinking,
            note,
            (max) => readBoundedText(request, max),
          );
        } catch (error) {
          if (!(error instanceof AuthenticationRefusedError)) throw error;
          note.authorization = "unauthenticated";
          note.code = "authentication_refused";
          return jsonResponse(authenticationRefusalBody(error), 401, {
            "cache-control": "no-store",
          });
        }
      });
    if (request.method === "POST" && url.pathname === GUEST_JOIN_ROUTE)
      return this.answer("runtime_action_answered", async (note) => {
        try {
          return await guestJoin(
            request,
            this.authenticator,
            this.bindings.identityLinking,
            note,
            (max) => readBoundedText(request, max),
          );
        } catch (error) {
          if (!(error instanceof AuthenticationRefusedError)) throw error;
          note.authorization = "unauthenticated";
          note.code = "authentication_refused";
          return jsonResponse(authenticationRefusalBody(error), 401, {
            "cache-control": "no-store",
          });
        }
      });
    const privateWorld = privateWorldAction(url.pathname);
    if (request.method === "POST" && privateWorld !== undefined)
      return this.answer("runtime_action_answered", (note) =>
        this.privateWorld(request, note, privateWorld),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/previews/experiments")
      return this.answer("world_command_answered", (note) =>
        this.previewCommand(request, note, "experiment"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/previews/fork-pair")
      return this.answer("world_command_answered", (note) =>
        this.previewCommand(request, note, "fork"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/previews/fast-forward")
      return this.answer("world_command_answered", (note) =>
        this.previewCommand(request, note, "advance"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/previews/compare")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.audited(request, note, {
          decode: decodePreviewDecisionComparison,
          invalid: "invalid_inspection_request",
          port: this.bindings.previewComparison,
          grant: INSPECT_GRANT,
          // Ten 1 KiB IDs can occupy six bytes per byte when JSON-escaped.
          maxBodyBytes: 64 * 1024,
          seed: () => crypto.randomUUID(),
          ids: (input) => ({ ...input.scope }),
          answer: (view) => {
            note.outcome = "read";
            return jsonResponse(view);
          },
          refuse: (error) =>
            error instanceof BranchRefusedError
              ? refusal(note, error.code, 409)
              : entryRefusal(note, error),
          unavailable: "inspector_unavailable",
          failed: ["inspection_failed", "causal_chain_inspection_failed"],
        }),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/why")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.recordedWhy(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/flashback")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.flashback(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/flashback/marks")
      return this.answer("scene_observation_answered", (note) =>
        this.flashbackMarks(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/view-trace")
      return this.answer("scene_observation_answered", (note) => this.viewTrace(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/entity")
      return this.answer("scene_observation_answered", (note) =>
        this.observeScene(request, note, "entity"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/scene")
      return this.answer("scene_observation_answered", (note) => this.observeScene(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/viewed-space")
      return this.answer("scene_observation_answered", (note) =>
        this.changeViewedSpace(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/structural-relationships")
      return this.answer("scene_observation_answered", (note) =>
        this.observeScene(request, note, "relationships"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/authoring-workflow/start")
      return this.answer("scene_observation_answered", (note) =>
        this.startAuthoringWorkflow(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/authoring-workflow")
      return this.answer("scene_observation_answered", (note) =>
        this.authoringWorkflow(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/residents/history")
      return this.answer("scene_observation_answered", (note) =>
        this.residentHistory(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/ecology")
      return this.answer("scene_observation_answered", (note) =>
        this.observeScene(request, note, "ecology"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/world-status")
      return this.answer("scene_observation_answered", (note) =>
        this.observeScene(request, note, "status"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/world-day-feed")
      return this.answer("scene_observation_answered", (note) =>
        this.observeScene(request, note, "day-feed"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/away-summary")
      return this.answer("scene_observation_answered", (note) =>
        this.observeScene(request, note, "summary"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/away-summary/read")
      return this.answer("scene_observation_answered", (note) =>
        this.observeScene(request, note, "summary-read"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/world-directory")
      return this.answer("scene_observation_answered", (note) =>
        this.worldDirectory(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/world-readiness")
      return this.answer("scene_observation_answered", (note) =>
        this.worldReadiness(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/visitors/look")
      return this.answer("scene_observation_answered", (note) =>
        this.visitorRead(request, note, "look"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/visitors/context")
      return this.answer("scene_observation_answered", (note) =>
        this.visitorRead(request, note, "visitorContext"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/visitors/events")
      return this.answer("scene_observation_answered", (note) =>
        this.visitorRead(request, note, "visitorEvents"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/visitors/plot")
      return this.answer("scene_observation_answered", (note) =>
        this.visitorRead(request, note, "visitorPlot"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/visitors/left")
      return this.answer("scene_observation_answered", (note) =>
        this.visitorRead(request, note, "visitorLeft"),
      );
    if (request.method === "POST" && url.pathname === GUEST_PERCEPTIONS_ROUTE)
      return this.answer("scene_observation_answered", (note) =>
        this.visitorRead(request, note, "guestPerceptions"),
      );
    if (request.method === "POST" && url.pathname === GUEST_TALK_ROUTE)
      return this.answer("world_command_answered", (note) => this.guestTalk(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/visitors/map")
      return this.answer("scene_observation_answered", (note) =>
        this.visitorRead(request, note, "visitorMap"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/commands")
      return this.answer("world_command_answered", (note) => this.worldCommand(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/influence")
      return this.answer("world_command_answered", (note) =>
        this.resourceIntent(request, note, "influence"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/gift")
      return this.answer("world_command_answered", (note) =>
        this.resourceIntent(request, note, "gift"),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/purchases")
      return this.answer("world_command_answered", (note) => this.purchase(request, note));
    if (
      request.method === "POST" &&
      (ACTIVATION_ROUTES as readonly string[]).includes(url.pathname)
    )
      return this.answer("scene_observation_answered", (note) =>
        this.activation(request, note, url.pathname as ActivationRoute),
      );
    if (
      request.method === "POST" &&
      (url.pathname === "/v1/runtime/deliveries/consent" ||
        url.pathname === "/v1/runtime/deliveries/preview-inbox" ||
        url.pathname === "/v1/runtime/deliveries/fake-inbox")
    )
      return this.answer("scene_observation_answered", (note) =>
        this.delivery(
          request,
          note,
          url.pathname === "/v1/runtime/deliveries/consent"
            ? null
            : url.pathname === "/v1/runtime/deliveries/fake-inbox"
              ? "fake"
              : "preview",
        ),
      );
    if (
      request.method === "POST" &&
      [
        "/v1/runtime/settings",
        "/v1/runtime/settings/consent",
        "/v1/runtime/settings/mute",
      ].includes(url.pathname)
    )
      return this.answer("scene_observation_answered", (note) =>
        this.settings(request, note, url.pathname),
      );
    if (request.method === "POST" && Object.hasOwn(MEDIA_ROUTES, url.pathname))
      return this.answer("scene_observation_answered", (note) =>
        this.media(request, note, MEDIA_ROUTES[url.pathname] as MediaPath),
      );
    if (request.method === "POST" && isConversationRoute(url.pathname))
      return this.answer("scene_observation_answered", (note) =>
        this.conversation(request, note, url.pathname as ConversationRoute),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/say")
      return this.answer("scene_observation_answered", (note) => this.say(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/causal-chain")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.causalChain(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/runtime-state")
      return this.answer("runtime_state_inspection_answered", (note) =>
        this.runtimeState(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/why/counterfactual")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(
          request,
          note,
          decodeDecisionCounterfactualRequest,
          this.bindings.runs?.counterfactual,
          false,
          64 * 1024, // Seven scoped IDs of up to 1024 UTF-8 bytes, including JSON escaping.
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/runs/inspect")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeRunInspectRequest, this.bindings.runs?.walk, true),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/model-costs/query")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeModelCostQuery, this.bindings.runs?.modelCosts, true),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/model-calls/rerun")
      return this.answer("causal_chain_inspection_answered", (note) =>
        // Bound decoded JSON memory while allowing a manifest and inline provisioning byte arrays.
        this.runRead(
          request,
          note,
          decodeModelRerun,
          this.bindings.runs?.rerun,
          true,
          8 * 1024 * 1024,
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/model-calls/rerun-budget")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(
          request,
          note,
          decodeRerunBudget,
          this.bindings.runs?.rerunBudget,
          false,
          64 * 1024,
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/model-calls/search")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeModelCallSearch, this.bindings.runs?.modelCalls, true),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/runs/search")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeRunSearchRequest, this.bindings.runs?.search, true),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/journal")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.journalPage(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/rule-firings/read")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeRuleFiringInput, this.bindings.ruleFirings, true),
      );
    if (request.method === "POST" && (GRAPH_ROUTES as readonly string[]).includes(url.pathname))
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.graphTraversal(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/usage/query")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeUsageQueryRequest, this.bindings.usage),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/usage/webhook")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(
          request,
          note,
          decodeUsageWebhookRequest,
          this.bindings.usageWebhooks,
          "usage-callback",
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/usage/referee")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeRefereeBudget, this.bindings.refereeBudgets),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/usage/budget")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeUsageBudgetRequest, this.bindings.usageBudgets),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/usage/admission-hook")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(
          request,
          note,
          decodeUsageAdmissionHookRequest,
          this.bindings.usageAdmissionHooks,
          "usage-callback",
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/previews/activity")
      return this.answer("scene_observation_answered", (note) =>
        this.runRead(request, note, decodePreviewActivityRequest, this.bindings.previewActivity),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/world-mode")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeWorldModeRequest, this.bindings.worldModes),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/offers")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.runRead(request, note, decodeWorldOfferRequest, this.bindings.worldOffers),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/context/inspect")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.cognitionRead(
          request,
          note,
          decodeContextInspectRequest,
          this.bindings.cognition?.context,
          "recorded-read",
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/actor-documents/read")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.cognitionRead(
          request,
          note,
          decodeDocumentReadRequest,
          this.bindings.cognition?.read,
          "recorded-read",
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/decision-cognition")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.cognitionRead(
          request,
          note,
          decodeDecisionCognitionRequest,
          this.bindings.decisionCognition,
          "recorded-read",
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/actors/household")
      return this.answer("causal_chain_inspection_answered", (note) =>
        this.cognitionRead(
          request,
          note,
          decodeActorHouseholdInput,
          this.bindings.actorHousehold,
          "recorded-read",
        ),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/actor-documents/change")
      return this.answer("runtime_action_answered", (note) => this.documentChange(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/policy-bindings")
      return this.answer("runtime_action_answered", (note) => this.policyBindings(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/policy-binding-retire")
      return this.answer("runtime_action_answered", (note) =>
        this.policyBindingRetire(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/actor-mute")
      return this.answer("runtime_action_answered", (note) => this.actorMute(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/ingestion/requests")
      return this.answer("runtime_action_answered", (note) => this.ingestionRequest(request, note));
    if (request.method === "POST" && url.pathname === "/v1/runtime/ingestion/deletions")
      return this.answer("runtime_action_answered", (note) =>
        this.ingestionDeletion(request, note),
      );
    if (request.method === "POST" && url.pathname === "/v1/runtime/actions")
      return this.answer("runtime_action_answered", (note) => this.runtimeAction(request, note));
    if (request.method !== "POST" || url.pathname !== "/v1/runtime/no-op") {
      return jsonResponse({ error: "not_found" }, 404);
    }
    return this.answer("noop_command_answered", (note) => this.noOpCommand(request, note));
  }

  private async joinScene(request: Request): Promise<Response> {
    try {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
        return jsonResponse({ error: "websocket_upgrade_required" }, 426);
      const url = new URL(request.url);
      const params = new URLSearchParams(url.searchParams);
      // Optional requested interest beyond the camera's space; the server decides what it allows.
      const flag = (key: string) => {
        const value = params.get(key);
        params.delete(key);
        if (value !== null && value !== "true")
          throw new ContractDecodeError(`interest.${key}`, "expected true");
        return value === "true";
      };
      const selection = params.get("selection");
      params.delete("selection");
      const interest = decodeSceneInterest({
        selection,
        conversation: flag("conversation"),
        operator: flag("operator"),
      });
      const scope = decodeBrowserScope(Object.fromEntries(params));
      if (
        Array.from(params.keys()).length !== Object.keys(scope).length ||
        url.searchParams.getAll("selection").length > 1 ||
        url.searchParams.getAll("conversation").length > 1 ||
        url.searchParams.getAll("operator").length > 1
      )
        return jsonResponse({ error: "invalid_scene_scope" }, 400);
      const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
        .split(",")
        .map((value) => value.trim());
      const carriers = protocols.filter((value) => value.startsWith(SCENE_TICKET_PREFIX));
      const carrier = carriers.length === 1 ? carriers[0] : undefined;
      if (carrier === undefined || carrier === SCENE_TICKET_PREFIX)
        throw new TokenRefusedError("invalid-ticket");
      if (protocols.length !== 2 || !protocols.includes(SCENE_PROTOCOL))
        return jsonResponse({ error: "unsupported_protocol" }, 426);
      const tickets = this.bindings.connectionTickets;
      if (tickets === undefined) return jsonResponse({ error: "scene_unavailable" }, 503);
      const identity = await verifyConnectionTicket(
        tickets.secret,
        carrier.slice(SCENE_TICKET_PREFIX.length),
        scope,
      );
      const identified = await this.authenticator.identifyVerified(request, identity, scope);
      const context = await this.authenticator.authorize(
        identified,
        {
          requestId: crypto.randomUUID(),
          correlationId: decodeOpaqueId(crypto.randomUUID(), "CorrelationId"),
        },
        OBSERVE_GRANT,
        "read",
      );
      if (!context.privacyCeiling.allowedCategories.includes("public_scene"))
        throw new AuthorizationRefusedError("public scene required");
      // Requested interest is authorized here and again on every read; each refusal is stable.
      if (
        interest.conversation &&
        !context.privacyCeiling.allowedCategories.includes("conversation")
      )
        return jsonResponse({ error: "conversation_interest_refused" }, 403);
      if (interest.operator)
        try {
          await this.authenticator.authorize(
            identified,
            { requestId: context.requestId, correlationId: context.correlationId },
            INSPECT_GRANT,
            "read",
          );
        } catch (error) {
          if (error instanceof AuthorizationRefusedError)
            return jsonResponse({ error: "operator_interest_refused" }, 403);
          throw error;
        }
      if (this.bindings.sceneConnection === undefined)
        return jsonResponse({ error: "scene_unavailable" }, 503);
      return await this.bindings.sceneConnection(scope, context, interest);
    } catch (error) {
      if (error instanceof AuthenticationRefusedError)
        return jsonResponse(authenticationRefusalBody(error), 401);
      if (error instanceof AuthorizationRefusedError)
        return jsonResponse({ error: "authorization_refused" }, 403);
      if (error instanceof ContractDecodeError)
        return jsonResponse({ error: "invalid_scene_scope" }, 400);
      if (error instanceof RuntimeRouteNotFoundError)
        return jsonResponse({ error: "space_not_found" }, 404);
      return jsonResponse({ error: "scene_admission_failed" }, 500);
    }
  }

  /**
   * Exchanges a bearer token for a connection ticket to one scope's scene stream, under the observe
   * grant. Only the scope and closed codes reach the log; never the token or the ticket.
   */
  private async connectionTicket(request: Request, note: RequestNote): Promise<Response> {
    try {
      const identified = await this.authenticator.identifyWith(request, async () =>
        decodeConnectionTicketRequest(await request.json()),
      );
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...identified.scope, ...metadata };
      await this.authenticator.authorize(identified, metadata, OBSERVE_GRANT, "read");
      note.authorization = "authorized";
      const tickets = this.bindings.connectionTickets;
      if (tickets === undefined) {
        note.outcome = "unavailable";
        return jsonResponse({ error: "scene_unavailable" }, 503);
      }
      const ticket = await signConnectionTicket(tickets.secret, {
        identity: identified.identity,
        scope: identified.scope,
      });
      note.outcome = "read";
      return jsonResponse(ticket, 200, { "cache-control": "no-store" });
    } catch (error) {
      if (error instanceof ContractDecodeError || error instanceof SyntaxError) {
        note.outcome = "refused";
        return jsonResponse({ error: "invalid_scene_scope" }, 400);
      }
      return this.observationRefusal(note, error);
    }
  }

  /**
   * Answers one request and writes its one record, whatever the outcome: on the success path that
   * is the request's only record and its only cost, one `console` call with no other I/O.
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
        code: note.code,
        status: response.status,
        routingEpoch: note.routingEpoch === undefined ? undefined : Number(note.routingEpoch),
        revision: note.revision === undefined ? undefined : Number(note.revision),
        failureClass: note.failureClass,
      }),
    );
    return response;
  }

  private async noOpCommand(request: Request, note: RequestNote): Promise<Response> {
    let input: DecodedNoOpRequest | undefined;
    let metadata: NoOpRequestMetadata | undefined;
    try {
      // Authentication refusals (401) happen here and are never recorded.
      const identified = await this.authenticator.identify(request.clone());
      let undecodable: unknown;
      try {
        input = decodeNoOpRequest(await request.json());
      } catch (error) {
        undecodable = error;
      }
      if (input === undefined) {
        // Not a runtime command: authorization keeps its status and nothing is recorded.
        await this.authenticator.authorize(identified);
        throw undecodable;
      }
      metadata = this.authenticator.metadata(identified);
      note.ids = { ...input.scope, ...metadata, commandId: input.command.commandId };
      note.routingEpoch = input.command.epochs.routingEpoch;
      const journal = this.bindings.journal;
      // An exact retry of a decided command returns its stored outcome without deciding again.
      const stored =
        journal === undefined
          ? undefined
          : await storedNoOpOutcome(
              journal,
              input.scope,
              identified.principalId,
              metadata,
              input.command,
            );
      if (stored !== undefined) {
        note.outcome = "replayed";
        return stored.status === "rejected"
          ? jsonResponse(stored.result.value, 403)
          : jsonResponse(encodeNoOpResponse(stored.result.value as NoOpResponse));
      }
      let context: TrustedContext;
      try {
        context = await this.authenticator.authorize(identified, metadata);
      } catch (error) {
        if (
          error instanceof AuthorizationRefusedError &&
          error.denial !== undefined &&
          journal !== undefined
        ) {
          // A recorded denial is a new rejected receipt, as for world commands; else a refusal.
          const recorded = await recordNoOpDenial(
            journal,
            input.scope,
            identified.principalId,
            metadata,
            input.command,
            error.denial,
          );
          if (recorded) note.outcome = "rejected";
        }
        throw error;
      }
      note.authorization = "authorized";
      assertContextScope(context, input.scope);
      const routeName = await runtimeRouteName("space", input.scope);
      const owner = this.bindings.getSpace(routeName, input.scope);
      const initialized = await owner.initialize(context);
      const result = await owner.submitNoOp(context, input.command, initialized.disposition);
      note.outcome = "committed";
      return jsonResponse(encodeNoOpResponse(result));
    } catch (error) {
      if (error instanceof StoredRejectionError) {
        note.outcome = "replayed";
        return jsonResponse(error.value, 403);
      }
      if (error instanceof AuthenticationRefusedError) {
        note.authorization = "unauthenticated";
        return authenticationRefusal(note, error);
      }
      if (error instanceof AuthorizationRefusedError) {
        note.authorization = "denied";
        note.code = "authorization_refused";
        return jsonResponse(AUTHORIZATION_REFUSED_RESULT, 403);
      }
      if (
        input === undefined &&
        (error instanceof ContractDecodeError ||
          error instanceof CanonicalNodeError ||
          error instanceof SyntaxError)
      )
        return refusal(note, "invalid_noop_command", 400);
      if (error instanceof RuntimeEpochConflictError)
        return failure(note, error, "stale_epoch", 409, { kind: error.kind });
      if (error instanceof JournalRevisionConflictError)
        return failure(note, error, "noop_command_conflict", 409, { kind: error.kind });
      if (error instanceof CommandIdempotencyInvariantError)
        return failure(note, error, "command_id_reused", 409);
      if (error instanceof RuntimeRouteNotFoundError || error instanceof JournalRouteNotFoundError)
        return refusal(note, "space_not_found", 404);
      if (error instanceof PartitionStateIntegrityError)
        return failure(note, error, "durable_state_corrupt", 500);
      if (error instanceof WorldOwnerUnavailableError)
        return failure(note, error, "owner_unavailable", 503);
      // The cause stays in the server log; the response names only the stable code. A relayed
      // owner failure was logged by the owner that caught it.
      const response = failure(note, error, "noop_command_failed", 500);
      if (!(error instanceof WorldOwnerFailedError))
        this.logger.log(
          runtimeLogRecord(
            "error",
            "noop_command_failed",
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

  private async privateWorld(
    request: Request,
    note: RequestNote,
    action: PrivateWorldAction,
  ): Promise<Response> {
    try {
      let body!: ReturnType<typeof decodePrivateWorldBody>;
      const identified = await this.authenticator.identifyWith(request, async () => {
        body = decodePrivateWorldBody(
          action,
          JSON.parse((await readBoundedText(request, 4096)) ?? ""),
        );
        return body.scope;
      });
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...body.scope, ...metadata };
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        "runtime:world-command",
        "command",
      );
      note.authorization = "authorized";
      const port = this.bindings.privateWorlds;
      if (port === undefined) throw new WorldOwnerUnavailableError();
      return await privateWorldAnswer(action, body, context, port, note);
    } catch (error) {
      return this.worldCommandFailure(note, error, true, true);
    }
  }

  private async visitorRead(
    request: Request,
    note: RequestNote,
    kind:
      | "look"
      | "visitorMap"
      | "visitorContext"
      | "guestPerceptions"
      | "visitorEvents"
      | "visitorPlot"
      | "visitorLeft",
  ): Promise<Response> {
    // These reads carry their scope apart from their query.
    const scoped = kind === "visitorEvents" || kind === "visitorPlot" || kind === "visitorLeft";
    try {
      let input!: import("./guest-perceptions.js").VisitorEventQuery &
        import("./visitor-plot.js").VisitorPlotQuery & {
          scope: unknown;
          target?: unknown;
          before?: unknown;
        };
      const identified = await this.authenticator.identifyWith(request, async () => {
        input = (await request.json()) as typeof input;
        return scoped ? input?.scope : input;
      });
      let body: unknown = scoped ? input.scope : input;
      let eventIds: string[] | undefined;
      if (
        kind === "guestPerceptions" &&
        typeof body === "object" &&
        body !== null &&
        "eventIds" in body
      ) {
        const { eventIds: ids, ...rest } = body;
        if (!Array.isArray(ids) || !ids.length)
          throw new ContractDecodeError("eventIds", "expected citations");
        eventIds = ids.map((id) => decodeOpaqueId(id, "EventId", "eventIds"));
        body = rest;
      }
      const { version: _version, ...scope } = decodeObservationRequest(body);
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...scope, ...metadata };
      const context = await this.authenticator
        .authorize(identified, metadata, "runtime:world-command", "command")
        .catch(async (error: unknown) => {
          const read = kind === "look" || kind === "guestPerceptions";
          if (!read || !(error instanceof AuthorizationRefusedError)) throw error;
          const observer = await this.authenticator.authorize(identified, metadata, OBSERVE_GRANT);
          if (!isWorldWatcher(observer)) throw error;
          return observer;
        });
      note.authorization = "authorized";
      if (kind === "visitorEvents") {
        const read = this.bindings.worldCommands?.visitorEvents;
        if (!read) throw new WorldOwnerUnavailableError();
        const result = await read(scope, context, input);
        note.outcome = "read";
        return jsonResponse(result, 200);
      }
      if (kind === "visitorPlot") {
        const read = this.bindings.worldCommands?.visitorPlot;
        if (!read) throw new WorldOwnerUnavailableError();
        const result = await read(scope, context, { plotId: input.plotId, since: input.since });
        note.outcome = result.ok ? "read" : "refused";
        return jsonResponse(result, result.ok ? 200 : 409);
      }
      if (kind === "visitorLeft") {
        const read = this.bindings.worldCommands?.visitorLeft;
        if (!read) throw new WorldOwnerUnavailableError();
        if (typeof input.target !== "string" || !input.target || input.target.length > 256)
          throw new ContractDecodeError("target", "expected a thing's id or name");
        const { before } = input;
        // As the last answer's `earlier` gave it: a place in the journal, within a bigint.
        if (before !== undefined && (typeof before !== "string" || !/^\d{1,18}$/u.test(before)))
          throw new ContractDecodeError("before", "expected the `earlier` of the last answer");
        const result = await read(scope, context, input.target, before);
        note.outcome = result.ok ? "read" : "refused";
        return jsonResponse(result, result.ok ? 200 : 409);
      }
      if (kind !== "look") {
        const read = this.bindings.worldCommands?.[kind];
        if (!read) throw new WorldOwnerUnavailableError();
        const result = await read(scope, context, eventIds);
        note.outcome = "read";
        return jsonResponse(result, 200);
      }
      const look = this.bindings.worldCommands?.look;
      if (!look) throw new WorldOwnerUnavailableError();
      const result = await look(scope, context);
      note.outcome = result.ok ? "read" : "refused";
      return jsonResponse(result, result.ok ? 200 : 409);
    } catch (error) {
      return this.worldCommandFailure(note, error, true, true);
    }
  }

  private async worldCommand(
    request: Request,
    note: RequestNote,
    mcpClientId?: string,
  ): Promise<Response> {
    let visitor: WorldCommandInput["command"] | undefined;
    let scope: RuntimeScope | undefined;
    let chosen: ChosenAct | undefined;
    let said: string | undefined;
    const answer = await this.submitWorldCommand(
      request,
      note,
      async () => {
        // Read from a copy: an act the player's words become is asked for with the same request.
        let input = decodeWorldCommandInput(await request.clone().json());
        scope = input.scope;
        let writing: HeldWords | undefined;
        let attempt: HeldWords | undefined;
        let sensitive: readonly string[] | undefined;
        let heard: readonly string[] | undefined;
        let seen: readonly string[] | undefined;
        if (isVisitorCommand(input.command.type)) {
          visitor = input.command;
          // The caller's own metadata is screened too: it reaches the request log and receipts,
          // and the command ID names the events others are delivered.
          // The attribution's causal IDs are the caller's own too, and the journal keeps them.
          const { causalRootActionId, immediateCauseId } = input.command.attribution;
          const causes = [causalRootActionId, ...(immediateCauseId ? [immediateCauseId] : [])];
          // A bring or a withdrawal names its item by a random id, which is no text of the caller's.
          const leaves =
            input.command.type === VISITOR_BRING || input.command.type === VISITOR_WITHDRAW
              ? []
              : stringLeaves(input.command.payload);
          const texts = [
            ...leaves,
            ...stringLeaves(input.command.context),
            input.command.commandId,
            ...causes,
          ];
          // The caller's IDs are kept out of the request log unless they are generated ones.
          note.callerIds = true;
          // A referee attempt and a sense are answered to their sender alone; other text is heard.
          // Metadata is judged unless it is a generated ID, and is always heard: the command ID
          // names the events, and the cause of a sound, that others are delivered.
          const metadata = [
            ...stringLeaves(input.command.context).filter((leaf) => !CONTEXT_KEYS.has(leaf)),
            input.command.commandId,
            ...causes,
          ].filter((id) => !generatedId(id));
          if (senderOnlyVisitorCommand(input.command.type)) {
            seen = leaves;
            if (metadata.length > 0) heard = metadata;
          } else heard = [...leaves, ...metadata];
          if (texts.some((text) => findSensitiveText(text).length > 0)) sensitive = texts;
          // The words can be erased, so from here on the command carries only their id. An attempt in
          // words alone may become a writing, so it holds its own the same way.
          let payload: object | undefined;
          const { commandId } = input.command;
          if (input.command.type === VISITOR_WRITE) {
            writing = await this.holdWords("writing", commandId, writingOf(input.command));
            const { target } = input.command.payload as { target?: unknown };
            payload = { schemaVersion: 1, target, writing: writing.id };
          } else if (input.command.type === VISITOR_REFEREE && this.bindings.writings) {
            const words = attemptOf(input.command);
            if (words !== undefined) attempt = await this.holdWords("attempt", commandId, words);
            if (attempt) payload = { schemaVersion: 1, held: attempt.id };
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
          input: { ...input, ...(mcpClientId === undefined ? {} : { mcpClientId }) },
          ...(sensitive === undefined ? {} : { sensitive }),
          ...(heard === undefined ? {} : { heard }),
          ...(seen === undefined ? {} : { seen }),
          ...(writing === undefined ? {} : { writing }),
          ...(attempt === undefined ? {} : { attempt }),
        };
      },
      (result, replayed, _personaId, context) => {
        const { value } = result;
        if (value.status === "committed" && value.chosen && value.visitorSpaceId && context)
          chosen = {
            attemptId: result.commandId,
            offer: value.chosen,
            spaceId: value.visitorSpaceId,
            context,
            ...(said !== undefined && { said }),
            ...(mcpClientId !== undefined && { mcpClientId }),
          };
        return worldResult(note, result, replayed, visitor);
      },
      { physicalCommand: mcpClientId === undefined },
    );
    return chosen && scope ? this.playChosen(request, note, scope, chosen) : answer;
  }

  /**
   * Plays the act a player's own words became, as that player's own named command: it is authorized,
   * screened, judged and refused as if they had named it. Its id comes from the attempt's, so asking
   * again answers from both receipts, and no model is asked twice.
   */
  private async playChosen(
    request: Request,
    note: RequestNote,
    scope: RuntimeScope,
    { attemptId, offer, spaceId, context, said, mcpClientId }: ChosenAct,
  ): Promise<Response> {
    const { act, says, type, resident, heard: composed, invited, writes } = offer;
    const id = `${attemptId}:act`;
    // The choice says where in the player's words the writing stands: they themselves are in no record.
    const writing =
      writes && said !== undefined
        ? await this.holdWords("writing", id, said.slice(writes.from, writes.to))
        : undefined;
    const payload = writing ? { ...offer.payload, writing: writing.id } : offer.payload;
    const { personaId, worldMembershipId } = context;
    if (personaId === undefined || worldMembershipId === undefined)
      throw new AuthorizationRefusedError(VISITOR_DENIED);
    const ruling = { changed: true, act, reason: says, disclosure: AI_DECISION };
    const told = (result: WorldCommandResult, extra: object = {}) =>
      jsonResponse(
        encodeCanonicalNode({ ...result, value: { ...result.value, ruling, ...extra } }),
        worldResultStatus(result),
      );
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
          text: payload.text,
        }),
      });
      const answered = await this.guestTalk(talk, note, spaceId);
      if (!answered.ok) return answered;
      const value = { status: "committed", visitorSpaceId: spaceId, ruling };
      const talked = { resident, answer: await answered.json() };
      return jsonResponse(
        encodeCanonicalNode({
          commandId: attemptId,
          outcome: "committed",
          value: { ...value, talked },
          events: [],
        }),
        200,
      );
    }
    const speech = typeof payload.text === "string" ? [payload.text] : undefined;
    const heard = writing ? [writing.words] : (speech ?? composed);
    const { correlationId } = context;
    const who = { ...context, personaId, worldMembershipId };
    const command = {
      ...{ scope, who, correlationId, id, type, payload, mcpClientId, spaceId, invited },
      writing,
    };
    for (let attempt = 1; ; attempt++) {
      let result: WorldCommandResult | undefined;
      const response = await this.visitorCommand(
        request,
        // Speech stands on nothing that moves; any other act names the state it is judged on.
        { ...command, revision: speech === undefined },
        note,
        (settled) => {
          result = settled;
        },
        heard,
      );
      if (result) {
        // The receipt as the named command's sender reads it, with what the words became.
        return told(decodeCanonicalNode(await response.json()) as WorldCommandResult);
      }
      if (note.code !== "world_command_conflict" || attempt === CHOSEN_ATTEMPTS) return response;
      delete note.code;
      delete note.failureClass;
    }
  }

  private resourceIntent(
    request: Request,
    note: RequestNote,
    kind: ResourceIntent["kind"],
  ): Promise<Response> {
    let intent: ResourceIntent;
    let principalId: PrincipalId;
    return this.submitWorldCommand(
      request,
      note,
      async (identified) => {
        const body: unknown = await request.json();
        intent =
          kind === "gift"
            ? { kind, request: decodeGiftRequest(body) }
            : { kind, request: decodeInfluenceRequest(body) };
        principalId = identified.principalId;
        const prepareBuilt = this.bindings.worldCommands?.prepareBuilt;
        if (prepareBuilt === undefined) throw new WorldOwnerUnavailableError();
        const metadata = readMetadata(identified.correlationHeader);
        const issuedAt = nowDate().toISOString();
        const commandId = resourceCommandId(intent, identified.principalId);
        let prepared: PreparedBuiltCommand;
        try {
          prepared = await prepareBuilt(
            intent.request.scope,
            identified.principalId,
            commandId,
            (fields) =>
              resourceCommand(intent, identified.principalId, {
                epochs: fields.epochs,
                context: fields.context ?? metadata,
                issuedAt: fields.issuedAt ?? issuedAt,
              }),
            {
              correlationId: metadata.correlationId,
              externalIdentityId: identified.identity.externalIdentityId,
            },
          );
        } catch (error) {
          if (
            !(error instanceof JournalRouteNotFoundError) &&
            !(error instanceof CommandIdempotencyInvariantError)
          )
            throw error;
          return { resourceError: error, commandId, metadata };
        }
        if (prepared.input === undefined)
          throw new AuthorizationRefusedError("tenant membership required");
        if (!prepared.ready && prepared.stored === undefined)
          return { resourceError: "world_not_ready" as const, commandId, metadata };
        return { input: prepared.input, prepared };
      },
      (result, replayed, personaId) => {
        note.outcome = replayed ?? result.outcome;
        if (result.value.status === "committed") note.revision = result.value.revision;
        const receipt = resourceReceipt(intent, result, {
          principalId,
          personaId:
            personaId ??
            (result.events[0]?.attribution as { personaId?: WorldPersonaId } | undefined)
              ?.personaId ??
            null,
        });
        return jsonResponse(receipt, worldResultStatus(result));
      },
    );
  }

  /**
   * A purchase grant or refund from the developer's server (issue 329): the server builds the
   * `purchase.grant` / `purchase.refund` command under `runtime:world-purchase` (the world's owner's
   * by default, delegable; never an actor's or a system identity's), its command ID the
   * purchase id's, so the journal grants a purchase once and a retry replays its receipt. A prior
   * attempt is matched by its scope and fields, not by who sent it, so a second holder's same
   * request replays it and an owner refunds what a delegate granted. The caller is authorized
   * before any answer, and a refused caller writes no receipt. A refund needs the purchase's
   * committed grant with the same fields. No world mode refuses either: they record the
   * developer's outside bookkeeping, as clock controls are exempt.
   */
  private purchase(request: Request, note: RequestNote): Promise<Response> {
    let purchase: PurchaseRequest | undefined;
    return this.submitWorldCommand(
      request,
      note,
      async (identified) => {
        const decoded = decodePurchaseRequest(await request.json());
        purchase = decoded;
        const prepareBuilt = this.bindings.worldCommands?.prepareBuilt;
        if (prepareBuilt === undefined) throw new WorldOwnerUnavailableError();
        const metadata = readMetadata(identified.correlationHeader);
        const issuedAt = nowDate().toISOString();
        const prepare = (action: PurchaseRequest["action"]) =>
          prepareBuilt(
            decoded.scope,
            identified.principalId,
            decodeOpaqueId(purchaseRequestCommandId(action, decoded.purchaseId), "CommandId"),
            (fields) =>
              purchaseCommand(decoded, action, fields.principalId ?? identified.principalId, {
                epochs: fields.epochs,
                expectedRevision: fields.expectedRevision ?? 0n,
                context: fields.context ?? metadata,
                issuedAt: fields.issuedAt ?? issuedAt,
              }),
            {
              revision: true,
              priorPrincipal: true,
              correlationId: metadata.correlationId,
              externalIdentityId: identified.identity.externalIdentityId,
            },
          );
        let notGranted = false;
        if (decoded.action === "refund") {
          let granted: PreparedBuiltCommand | undefined;
          try {
            granted = await prepare("grant");
          } catch (error) {
            if (!(error instanceof CommandIdempotencyInvariantError)) throw error;
          }
          if (granted?.input === undefined && granted !== undefined)
            throw new AuthorizationRefusedError("tenant membership required");
          notGranted = granted?.stored?.outcome !== "committed";
        }
        const prepared = await prepare(decoded.action);
        if (prepared.input === undefined)
          throw new AuthorizationRefusedError("tenant membership required");
        return {
          input: prepared.input,
          prepared,
          ...(notGranted ? { refused: "purchase_not_granted" as const } : {}),
        };
      },
      (result, replayed) => {
        note.outcome = replayed ?? result.outcome;
        if (result.value.status === "committed") note.revision = result.value.revision;
        return jsonResponse(
          purchaseReceipt(purchase as PurchaseRequest, result),
          worldResultStatus(result),
        );
      },
      { grant: PURCHASE_GRANT, recordDenial: false, modeExempt: true, authorizeFirst: true },
    );
  }

  private async submitWorldCommand(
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
      readonly physicalCommand?: boolean;
    } = {},
  ): Promise<Response> {
    let input: WorldCommandInput | undefined;
    try {
      const identified = await this.authenticator.identifyAct(request.clone());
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
      if (isGuestPrincipal(identified.principalId) && !isVisitorCommand(input.command.type)) {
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
      const prepared =
        decoded.prepared ??
        (await bindings.prepare(
          input,
          identified.principalId,
          identified.identity.externalIdentityId,
        ));
      if (!prepared.tenantMember) throw new AuthorizationRefusedError("tenant membership required");
      const physicalBranch =
        options.physicalCommand === true && input.scope.timelineId.startsWith("branch:");
      const privateRetry = prepared.stored !== undefined && privateVisitorReceipt(prepared.stored);
      if (prepared.stored !== undefined && !privateRetry && options.authorizeFirst !== true)
        return answer(prepared.stored, "replayed", decoded.prepared?.storedPersonaId);
      if (!prepared.ready) return refusal(note, "world_not_ready", 409);
      let context: TrustedContext;
      const grant = options.grant ?? worldCommandGrant(input);
      try {
        context = await this.authenticator.authorize(
          { ...identified, commandId: input.command.commandId },
          {
            requestId: input.command.context.requestId,
            correlationId: input.command.context.correlationId,
          },
          grant,
          // A branch gives observing and commanding as separate rights.
          physicalBranch && isBranchPhysicalCommand(input.command.type)
            ? grant === OBSERVE_GRANT
              ? "read"
              : "command"
            : undefined,
          prepared.standing,
        );
      } catch (error) {
        if (
          error instanceof AuthorizationRefusedError &&
          error.denial !== undefined &&
          !privateRetry &&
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
      note.authorization = "authorized";
      if (decoded.sensitive !== undefined) {
        const refused = await this.sensitiveText(decoded.sensitive, input.scope, context, note);
        if (refused !== undefined) return refused;
      }
      if (decoded.refused !== undefined) return refusal(note, decoded.refused, 409);
      if (prepared.stored !== undefined) {
        authorizeVisitorReceipt(prepared.stored, context);
        return answer(prepared.stored, "replayed", decoded.prepared?.storedPersonaId, context);
      }
      // Operators can control the clock and rule execution in any world mode.
      if (
        prepared.mode !== undefined &&
        (prepared.mode.mode === "read_only" || prepared.mode.mode === "paused") &&
        input.clockCommand === undefined &&
        !isRuleControlCommand(input.command.type) &&
        options.modeExempt !== true
      ) {
        note.code = "world_mode_refused";
        return jsonResponse({ error: "world_mode_refused", ...prepared.mode }, 409);
      }
      if (decoded.writing !== undefined) {
        const unsafe = this.freeTextSafety(context, note);
        if (unsafe !== undefined) return unsafe;
      }
      // A stored command was judged when it was first sent; its replay answers without a new call.
      if (decoded.heard !== undefined) {
        const held = await this.personalDetails(decoded.heard, input.scope, context, note, request);
        if (held !== undefined) return held;
      }
      if (decoded.seen !== undefined)
        personalDetailsSeen({
          port: this.bindings.personalDetails,
          texts: decoded.seen,
          scope: input.scope,
          context,
        });
      const submission = input;
      const submit = () =>
        withTrace(
          {
            ...(currentTrace() ?? { traceId: freshTraceId() }),
            commandId: submission.command.commandId,
          },
          () => bindings.submit(submission, context),
        );
      const held = decoded.writing ?? decoded.attempt;
      const result =
        held === undefined
          ? await submit()
          : await this.submitHeld(submission, context, held, submit);
      if (submission.command.type === VISITOR_TEAR && result.outcome === "committed")
        await this.eraseTorn(result);
      return answer(result, undefined, context.personaId, context);
    } catch (error) {
      return this.worldCommandFailure(
        note,
        error,
        input === undefined,
        input !== undefined && isVisitorCommand(input.command.type),
      );
    }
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

  /** Holds a command's words while it is decided; only a writing on a thing keeps them. */
  private async submitHeld(
    { scope, command }: WorldCommandInput,
    context: TrustedContext,
    { id, words }: HeldWords,
    submit: () => Promise<WorldCommandResult>,
  ): Promise<WorldCommandResult> {
    const { writings } = this.bindings;
    if (writings === undefined) throw new WorldOwnerUnavailableError();
    if (!(await writings.hold(scope, context, id, words)))
      throw new CommandIdempotencyInvariantError(command.commandId);
    let placed = false;
    try {
      const result = await submit();
      placed = command.type === VISITOR_WRITE && result.outcome === "committed";
      return result;
    } finally {
      // An act that commits after this finds its words gone and fails; words already placed stay.
      if (!placed) await writings.drop(scope, context, id).catch(() => undefined);
    }
  }

  /** The torn thing is closed to everyone already; the desk and the world now erase what it held. */
  private async eraseTorn({ events }: WorldCommandResult): Promise<void> {
    const torn = events.find(({ type }) => type === VISITOR_USE);
    if (torn)
      await this.bindings
        .eraseTorn?.((torn.payload as VisitorUsePayload).targetId)
        .catch(() => undefined);
  }

  private worldCommandFailure(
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

  private async startAuthoringWorkflow(request: Request, note: RequestNote): Promise<Response> {
    try {
      let body: unknown;
      const identified = await this.authenticator.identifyWith(
        request,
        async () => (body = await request.json()),
      );
      const input = decodeStartAuthoringWorkflowRequest(body);
      const common = { ...identified, commandId: input.applicationRunId };
      const metadata = this.authenticator.metadata(common);
      note.ids = {
        tenantId: input.tenantId,
        worldId: input.worldId,
        timelineId: input.timelineId,
        spaceId: input.spaceId,
        ...metadata,
      };
      const context = await this.authenticator.authorize(common, metadata, "runtime:world-author");
      note.authorization = "authorized";
      const start = this.bindings.startAuthoringWorkflow;
      if (!start) return refusal(note, "owner_unavailable", 503);
      const mode = request.headers.get("x-clockgrove-authoring");
      if (mode !== null && mode !== "start" && mode !== "resume" && mode !== "archive")
        throw new ContractDecodeError("x-clockgrove-authoring", "invalid delivery mode");
      const { providerStatus, ...view } = await start(input, context, mode);
      note.outcome = "committed";
      return jsonResponse(
        encodeAuthoringWorkflowView(view),
        200,
        providerStatus ? { "x-clockgrove-authoring-status": providerStatus } : {},
      );
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  private async authoringWorkflow(request: Request, note: RequestNote): Promise<Response> {
    try {
      const identified = await this.authenticator.identify(request.clone());
      const input = decodeAuthoringWorkflowRequest(await request.json());
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...input, ...metadata };
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        "runtime:world-author",
        "read",
      );
      note.authorization = "authorized";
      const read = this.bindings.authoringWorkflow;
      if (!read) return refusal(note, "inspector_unavailable", 503);
      const view = await read(input, context);
      note.outcome = "read";
      return jsonResponse(encodeAuthoringWorkflowView(view));
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  private async residentHistory(request: Request, note: RequestNote): Promise<Response> {
    try {
      const identified = await this.authenticator.identify(request.clone());
      const input = decodeResidentHistoryRequest(await request.json());
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...input, ...metadata };
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        OBSERVE_GRANT,
        "read",
      );
      note.authorization = "authorized";
      const read = this.bindings.observation?.residentHistory;
      if (read === undefined) return refusal(note, "inspector_unavailable", 503);
      const history = await read(input, context);
      let archives: ResidentHistory["archives"] = "withheld";
      // A branch's physical read admits no conversation category, so its archives are authorized
      // under the branch's conversation membership, as the conversation routes authorize them.
      const conversation = input.timelineId.startsWith("branch:")
        ? await this.authenticator
            .authorize(identified, metadata, OBSERVE_GRANT, "conversation")
            .catch((error: unknown) => {
              if (error instanceof AuthorizationRefusedError) return undefined;
              throw error;
            })
        : context;
      if (
        conversation?.personaId !== undefined &&
        conversation.privacyCeiling.allowedCategories.includes("conversation")
      ) {
        const stores = this.bindings.conversations;
        if (stores === undefined) return refusal(note, "inspector_unavailable", 503);
        const participant = {
          ...conversation,
          personaId: conversation.personaId,
          sourceIdentityAssertion: {
            kind: "authenticated_session" as const,
            subject: identified.identity.externalIdentityId,
          },
        };
        const sessions = await stores((store) => store.list(participant, input, input.actorId));
        archives = sessions.flatMap((session) =>
          session.scope.spaceId === input.spaceId &&
          (session.state === "archived" || session.state === "locked")
            ? [
                {
                  sessionId: session.sessionId,
                  title: session.title,
                  state: session.state,
                  createdAt: session.createdAt,
                  updatedAt: session.updatedAt,
                },
              ]
            : [],
        );
      }
      note.outcome = "read";
      return jsonResponse({ ...history, archives });
    } catch (error) {
      return entryRefusal(note, error) ?? this.observationRefusal(note, error);
    }
  }

  /**
   * A scene, entity or clock-and-feed read under the observe grant. A read has request
   * correlation, never a synthetic canonical command identity.
   */
  private async observeScene(
    request: Request,
    note: RequestNote,
    kind:
      | "scene"
      | "entity"
      | "status"
      | "day-feed"
      | "ecology"
      | "relationships"
      | "summary"
      | "summary-read" = "scene",
  ): Promise<Response> {
    try {
      const identified = await this.authenticator.identify(request.clone());
      const value: unknown = await request.json();
      const selected = kind === "entity" ? decodeEntitySelectionRequest(value) : undefined;
      let day: bigint | undefined;
      let readThroughEventId: import("@clockgrove/contracts").EventId | undefined;
      let afterEventId: import("@clockgrove/contracts").EventId | undefined;
      let observationValue = value;
      if (
        (kind === "summary" || kind === "summary-read") &&
        typeof value === "object" &&
        value !== null &&
        "afterEventId" in value
      ) {
        const { afterEventId: continuation, ...rest } = value;
        afterEventId = decodeOpaqueId(continuation, "EventId", "summary.afterEventId");
        observationValue = rest;
      }
      if (kind === "summary-read") {
        if (
          typeof observationValue !== "object" ||
          observationValue === null ||
          !("readThroughEventId" in observationValue)
        )
          throw new ContractDecodeError("summary.readThroughEventId", "required");
        const { readThroughEventId: receipt, ...rest } = observationValue;
        readThroughEventId = decodeOpaqueId(receipt, "EventId", "summary.readThroughEventId");
        observationValue = rest;
      }
      if (kind === "day-feed") {
        const { day: requested, version: _version, ...rest } = decodeWorldDayFeedRequest(value);
        day = BigInt(requested);
        observationValue = { version: 1, ...rest };
      }
      const scope = selected ?? decodeObservationRequest(observationValue);
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...scope, ...metadata };
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        OBSERVE_GRANT,
        "read",
      );
      note.authorization = "authorized";
      const reader = this.bindings.observation;
      if (reader === undefined) return refusal(note, "inspector_unavailable", 503);
      const scene =
        kind === "summary" || kind === "summary-read"
          ? await reader
              .summary?.(scope, context, readThroughEventId, afterEventId)
              .then(encodeWorldAwaySummary)
          : selected !== undefined
            ? await reader.select?.(selected, context)
            : kind === "relationships"
              ? await reader.structuralRelationships?.(scope, context)
              : kind === "ecology"
                ? await reader.ecology?.(scope, context)
                : kind === "status"
                  ? await reader.status?.(scope, context).then(encodeWorldStatus)
                  : kind === "day-feed" && day !== undefined
                    ? await reader.dayFeed?.(scope, day, context).then(encodeWorldDayFeed)
                    : await reader.observe(scope, context);
      if (scene === undefined) return refusal(note, "inspector_unavailable", 503);
      note.outcome = "read";
      return jsonResponse(scene);
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  /** The moments that changed a surface's zones, under the observe grant. */
  private async flashbackMarks(request: Request, note: RequestNote): Promise<Response> {
    try {
      const identified = await this.authenticator.identify(request.clone());
      const call = decodeFlashbackMarksRequest(await request.json());
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = {
        tenantId: call.tenantId,
        worldId: call.worldId,
        timelineId: call.timelineId,
        spaceId: call.spaceId,
        ...metadata,
      };
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        OBSERVE_GRANT,
        "read",
      );
      note.authorization = "authorized";
      const marks = this.bindings.observation?.marks;
      if (marks === undefined) return refusal(note, "inspector_unavailable", 503);
      const read = await marks(call, context);
      note.outcome = "read";
      return jsonResponse(read);
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  /**
   * Each media kind gated by the installed pack, the caller's grant, what the caller's app presents
   * and the desk's budget, computed on every read; with the desk on and some kind allowed, the
   * world's signed pass for the desk to check before it makes anything.
   */
  private async mediaRead(
    scope: SettingsRequest,
    presents: ClientPresents,
    context: TrustedContext,
  ): Promise<{ media: MediaEntitlements; mediaPass?: string }> {
    const { allowed, granted } = await this.mediaGrant(scope, context);
    const before = mediaEntitlements(allowed, granted, { presents, budgetSpent: false });
    const open = MEDIA_KINDS.filter((kind) => before[kind].allowed);
    const desk = this.bindings.mediaDesk;
    if (open.length === 0 || desk === undefined || desk === "invalid") return { media: before };
    if (await deskBudgetSpent(desk, scope, context.principalId))
      return { media: mediaEntitlements(allowed, granted, { presents, budgetSpent: true }) };
    return { media: before, mediaPass: await desk.signer.pass(scope, context.principalId, open) };
  }

  /** The media kinds the installed pack allows, and those the caller was granted. */
  private async mediaGrant(scope: RuntimeScope, context: TrustedContext) {
    const allowed = (await this.bindings.allowedMedia?.(scope, context)) ?? [];
    // No issuer grants a guest anything: the world's owner does, in the pack.
    const granted = isGuestPrincipal(context.principalId)
      ? await this.bindings.guestMedia?.(scope, context)
      : context.facts.media;
    return { allowed, granted };
  }

  private async settings(request: Request, note: RequestNote, path: string): Promise<Response> {
    try {
      const identified = await this.authenticator.identify(request.clone());
      const body = await request.json();
      const input =
        path === "/v1/runtime/settings"
          ? decodeSettingsRequest(body)
          : decodeSettingsTargetRequest(body);
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...input, ...metadata };
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        path.endsWith("/mute") ? GOVERN_GRANT : OBSERVE_GRANT,
        "recorded-read",
      );
      assertContextScope(context, input);
      note.authorization = "authorized";
      let result: object;
      if (path === "/v1/runtime/settings") {
        const rules = this.bindings.safetyRules ?? [];
        const refusal = freeTextRefusal(context, rules);
        const bringing = await this.bindings.bringing?.(input, context);
        const cap = this.bindings.bringingCap;
        const bringingCap = cap === "invalid" ? { level: "off" as const } : cap;
        const { presents, forms, ...scope } = input as SettingsReadRequest;
        result = {
          ...scope,
          privacyCeiling: context.privacyCeiling,
          safety: {
            rules,
            freeText:
              refusal === "invalid"
                ? { status: "invalid" }
                : refusal
                  ? { status: "refused", rule: refusal.rule, claim: refusal.claim }
                  : { status: "allowed" },
          },
          ...(await this.mediaRead(scope, presents ?? "text", context)),
          ...(forms?.length ? { forms } : {}),
          ...(bringing ? { bringing: capBringing(bringing, bringingCap) } : {}),
        };
      } else {
        const target = input as SettingsTargetRequest;
        if (path.endsWith("/consent")) {
          if (
            !context.privacyCeiling.allowedCategories.includes("conversation") ||
            context.personaId === undefined
          )
            throw new AuthorizationRefusedError("delivery access refused");
          if (target.sessionId === null)
            throw new ContractDecodeError("settings.sessionId", "expected session");
          const stores = this.bindings.deliveries;
          if (!stores) {
            note.outcome = "unavailable";
            return jsonResponse({ error: "delivery_unavailable" }, 503);
          }
          result = {
            ...target,
            consent: await stores((store) =>
              store.readConsent(context, {
                scope: target,
                actorId: target.actorId,
                sessionId: target.sessionId!,
              }),
            ),
          };
        } else {
          if (!context.privacyCeiling.allowedCategories.includes("private_cognition"))
            throw new AuthorizationRefusedError("actor-mute ceiling refused");
          const read = this.bindings.readActorMute;
          if (!read) {
            note.outcome = "unavailable";
            return jsonResponse({ error: "inspector_unavailable" }, 503);
          }
          result = { ...target, muted: await read(target, context) };
        }
      }
      note.outcome = "read";
      return jsonResponse(result);
    } catch (error) {
      if (error instanceof DeliveryRefusedError) {
        note.outcome = "refused";
        return jsonResponse({ error: error.code }, 404);
      }
      if (error instanceof ActorMuteTargetNotFoundError)
        return refusal(note, "conversation_not_found", 404);
      // The database holds the caller to a live actor-govern membership of the space too.
      if (error instanceof ActorMuteRefusedError)
        return this.observationRefusal(note, new AuthorizationRefusedError("actor mute refused"));
      return this.observationRefusal(note, error);
    }
  }

  private async delivery(
    request: Request,
    note: RequestNote,
    sink: "fake" | "preview" | null,
  ): Promise<Response> {
    const inbox = sink !== null;
    try {
      const identified = await this.authenticator.identify(request.clone());
      const body = await request.json();
      const call = inbox ? previewInboxCall(body) : deliveryConsentCall(body);
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...call.target.scope, ...metadata };
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        OBSERVE_GRANT,
        inbox ? "recorded-read" : undefined,
      );
      if (
        !context.privacyCeiling.allowedCategories.includes("conversation") ||
        context.personaId === undefined
      )
        throw new AuthorizationRefusedError("delivery access refused");
      assertContextScope(context, call.target.scope);
      if (!inbox) refuseOnlooker(context);
      note.authorization = "authorized";
      const stores = this.bindings.deliveries;
      if (stores === undefined) {
        note.outcome = "unavailable";
        return jsonResponse({ error: "delivery_unavailable" }, 503);
      }
      const answer =
        "consent" in call
          ? await stores((store) => store.configureConsent(context, call.target, call.consent))
          : await stores((store) =>
              sink === "fake"
                ? store.fakeInbox(context, call.target, call.after)
                : store.previewInbox(context, call.target, call.after),
            );
      note.outcome = "read";
      return jsonResponse(answer);
    } catch (error) {
      if (error instanceof DeliveryRefusedError) {
        note.outcome = "refused";
        return jsonResponse(
          { error: error.code },
          error.code === "delivery_target_invalid" ? 404 : 400,
        );
      }
      if (
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "23514"
      ) {
        note.outcome = "refused";
        return jsonResponse({ error: "delivery_policy_invalid" }, 400);
      }
      return this.observationRefusal(note, error);
    }
  }

  private async activation(
    request: Request,
    note: RequestNote,
    route: ActivationRoute,
  ): Promise<Response> {
    try {
      const principal = await this.authenticator.authenticatePrincipal(request.clone());
      const call = activationCall(route, await request.json());
      const identified = { ...principal, scope: call.scope, commandId: undefined };
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...call.scope, ...metadata };
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        route === "/v1/runtime/activations/inspect" ? OBSERVE_GRANT : "runtime:world-command",
      );
      if (
        context.tenantId !== call.scope.tenantId ||
        context.worldId !== call.scope.worldId ||
        context.timelineId !== call.scope.timelineId ||
        context.spaceId !== call.scope.spaceId ||
        !context.privacyCeiling.allowedCategories.includes("conversation") ||
        context.personaId === undefined
      )
        throw new AuthorizationRefusedError("activation refused");
      if (
        route === "/v1/runtime/activations/triage-report" &&
        !context.privacyCeiling.allowedCategories.includes("operator_evidence")
      )
        throw new AuthorizationRefusedError("triage report refused");
      note.authorization = "authorized";
      const owners = this.bindings.activations;
      if (owners === undefined) {
        note.outcome = "unavailable";
        return jsonResponse({ error: "conversation_unavailable" }, 503);
      }
      const addressed = await this.addressed(
        call.scope,
        call.actorId,
        context,
        note,
        route === "/v1/runtime/activations/inspect" ||
          route === "/v1/runtime/activations/triage-report" ||
          route === "/v1/runtime/activations/moderation-report",
      );
      if (addressed instanceof Response) return addressed;
      const result = await call.run(owners, context, { ...context, personaId: context.personaId });
      note.outcome = "read";
      return jsonResponse(result);
    } catch (error) {
      const refused = activationRefusal(error);
      if (refused !== undefined) {
        note.outcome = "refused";
        return jsonResponse({ error: refused.error }, refused.status);
      }
      if (error instanceof ConversationRefusedError)
        return jsonResponse({ error: error.code }, CONVERSATION_REFUSAL_STATUS[error.code]);
      return this.observationRefusal(note, error);
    }
  }

  /**
   * Private Caretaker Talk and its sessions, under the observe grant, a `conversation` ceiling and
   * a resolved persona, the policy the interaction card's Talk action reports. A new session
   * addresses only an entity projected in the request's space that declares a Conversation mode,
   * and opens in that voice. Rows are the participant's own (migration 0034); nothing here reaches
   * the scene.
   */
  private async conversation(
    request: Request,
    note: RequestNote,
    route: ConversationRoute,
  ): Promise<Response> {
    try {
      const identified = await this.authenticator.identify(request.clone());
      const body: unknown = await request.json();
      const call = conversationCall(route, body);
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...call.scope, ...metadata };
      const branchSession =
        call.scope.timelineId.startsWith("branch:") && BRANCH_SESSION_ROUTES.has(route);
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        OBSERVE_GRANT,
        branchSession ? "conversation" : undefined,
      );
      const personaId = context.personaId;
      if (
        !context.privacyCeiling.allowedCategories.includes("conversation") ||
        personaId === undefined
      )
        throw new AuthorizationRefusedError("conversation refused");
      if (!READ_CONVERSATION_ROUTES.has(route)) refuseOnlooker(context);
      note.authorization = "authorized";
      // Only the routes that send or open free text; a player's own reads, cancel and delete stay.
      if (FREE_TEXT_CONVERSATION_ROUTES.has(route)) {
        const unsafe = this.freeTextSafety(context, note);
        if (unsafe !== undefined) return unsafe;
      }
      const sensitive = await this.sensitiveText(
        conversationTexts(route, body),
        call.scope,
        context,
        note,
      );
      if (sensitive !== undefined) return sensitive;
      const participant = {
        ...context,
        personaId,
        sourceIdentityAssertion: {
          kind: "authenticated_session" as const,
          subject: identified.identity.externalIdentityId,
        },
      };
      // A retry of a Talk message already accepted joins or resumes its turn: it was judged when
      // first sent, so it is not judged again (docs/protocols/conversations.md).
      const held = (await this.acceptedTalk(route, body, call.scope, participant))
        ? undefined
        : await this.personalDetails(
            conversationHeard(route, body),
            call.scope,
            context,
            note,
            request,
          );
      if (held !== undefined) return held;
      personalDetailsSeen({
        port: this.bindings.personalDetails,
        texts: conversationTitle(route, body),
        scope: call.scope,
        context,
      });
      const stores = this.bindings.conversations;
      if (stores === undefined) {
        note.outcome = "unavailable";
        return jsonResponse({ error: "conversation_unavailable" }, 503);
      }
      let voice: VoiceMode | undefined;
      if (call.actorId !== undefined) {
        const addressed = await this.addressed(
          call.scope,
          call.actorId,
          context,
          note,
          route !== "/v1/runtime/conversations/create",
        );
        if (addressed instanceof Response) return addressed;
        voice = addressed;
        if (branchSession && this.bindings.prepareConversationPartition) {
          // A conversation needs a real partition for its messages and runs. Hydrate the pinned
          // physical cut using the observer's separate authority to view the addressed actor.
          const observer = await this.authenticator.authorize(
            identified,
            metadata,
            OBSERVE_GRANT,
            "read",
          );
          await this.bindings.prepareConversationPartition(observer, call.scope);
        }
      }
      resolveInboundSourceIdentity(participant, call.ingress);
      if (call.owner !== undefined)
        return await this.turn(request, note, call.scope, call.owner, participant, context);
      if (call.run === undefined) throw new Error("conversation call has no store operation");
      const run = call.run;
      const answer = await stores((store) => run(store, participant, voice));
      note.outcome = "read";
      return jsonResponse(answer);
    } catch (error) {
      if (error instanceof ConversationRefusedError) {
        note.outcome = error.code === "conversation_not_found" ? "refused" : "conflict";
        return jsonResponse({ error: error.code }, CONVERSATION_REFUSAL_STATUS[error.code]);
      }
      return this.observationRefusal(note, error);
    }
  }

  /**
   * A call its session's actor owner answers. Talk streams NDJSON when the client asks for it with
   * `Accept: application/x-ndjson`; otherwise it answers the stream's last frame as JSON. An owner
   * lost before the outcome (its stream ends early, or the platform reports the object reset or
   * disconnected) answers `503 turn_interrupted`: the turn is durable, so the same message ID
   * resumes it. Every other owner error falls through to the route's error mapping.
   */
  private async turn(
    request: Request,
    note: RequestNote,
    scope: BrowserScope,
    owner: NonNullable<ConversationCall["owner"]>,
    participant: Parameters<NonNullable<ConversationCall["run"]>>[1],
    context: TrustedContext,
  ): Promise<Response> {
    const owners = this.bindings.turns;
    const stores = this.bindings.conversations;
    if (owners === undefined || stores === undefined) {
      note.outcome = "unavailable";
      return jsonResponse({ error: "conversation_unavailable" }, 503);
    }
    const actorId = await stores((store) => store.actorOf(participant, scope, owner.sessionId));
    let answer: Awaited<ReturnType<typeof owner.run>>;
    try {
      answer = await owner.run(owners, actorId, participant, context);
    } catch (error) {
      // Only a lost owner (reset, evicted or disconnected) interrupts the turn; any other failure
      // keeps the route's own error mapping.
      if (!ownerInterrupted(error)) throw error;
      note.outcome = "unavailable";
      return jsonResponse({ error: "turn_interrupted" }, 503);
    }
    if (answer instanceof ReadableStream) {
      note.outcome = "read";
      if (request.headers.get("accept")?.includes("application/x-ndjson"))
        return new Response(answer, { headers: { "content-type": "application/x-ndjson" } });
      const last = await lastTalkFrame(answer);
      if (last === undefined || last.type === "delta" || last.type === "tool") {
        note.outcome = "unavailable";
        return jsonResponse({ error: "turn_interrupted" }, 503);
      }
      if (last.type === "receipt") return jsonResponse(last.receipt);
      note.outcome = "conflict";
      return jsonResponse({ error: last.error }, last.status);
    }
    if (answer.refused !== undefined) {
      note.outcome = answer.refused.endsWith("not_found") ? "refused" : "conflict";
      return jsonResponse({ error: answer.refused }, CONVERSATION_REFUSAL_STATUS[answer.refused]);
    }
    note.outcome = "read";
    return jsonResponse(answer.value);
  }

  /**
   * Public Say: the addressed actor speaks a scripted line aloud, attributed to the caller whose
   * explicit action made it speak. Distinct from Talk: it needs no `conversation` category and is
   * never stored in a session.
   */
  /** The media desk's world routes (docs/protocols/media-desk.md); the world keeps no file. */
  private async media(request: Request, note: RequestNote, route: MediaPath): Promise<Response> {
    const desk = this.bindings.mediaDesk === "invalid" ? undefined : this.bindings.mediaDesk;
    // What the pack's author put there opens without a desk.
    if (desk === undefined && route !== "open") {
      note.outcome = "unavailable";
      return jsonResponse(
        {
          error: "media_desk_off",
          reason: "This world has no media desk, so it can't take files.",
        },
        503,
      );
    }
    const original = request.clone();
    try {
      const identified = await this.authenticator.identify(request.clone());
      const input = decodeMediaRequest(route, await request.json());
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...input.scope, ...metadata };
      // What was brought on a branch is deleted there, as it was brought: by its members' own right.
      const context = await this.authenticator.authorize(
        identified,
        metadata,
        OBSERVE_GRANT,
        route === "erase" ? "read" : undefined,
      );
      assertContextScope(context, input.scope);
      refuseWatcher(context);
      if (context.personaId === undefined) throw new AuthorizationRefusedError("media refused");
      note.authorization = "authorized";
      if (desk === undefined || route === "open" || route === "file") {
        const { scope, event, item, presents = "text" } = input;
        // Asked anew each time: the play or the item, whose it is, and whether it may be opened.
        const opened = event
          ? await this.bindings.openedMedia?.(scope, context, event)
          : desk && item && (await ownMedia(desk, worldAuthorization(context), scope, item));
        note.outcome = opened ? "read" : "refused";
        if (!opened) return jsonResponse(NOT_OPENED, 404);
        const { allowed, granted } = await this.mediaGrant(scope, context);
        const gates = mediaEntitlements(allowed, granted, { presents, budgetSpent: false });
        if (desk === undefined || route === "open")
          return jsonResponse(mediaOpening(opened, gates, desk), 200);
        const file = await mediaFile(opened, gates, desk, scope, context.principalId);
        if (!file.ok) note.outcome = "refused";
        return file;
      }
      const answer = await answerMedia(desk, route, input, context, worldAuthorization(context));
      note.outcome = answer.status < 400 ? "read" : "refused";
      if (answer.withdraw !== undefined) {
        const gone = await this.withdrawMedia(original, input.scope, context, answer.withdraw);
        const body = gone ? answer.body : { ...answer.body, thing: "standing" };
        return jsonResponse(body, answer.status);
      }
      return jsonResponse(answer.body, answer.status);
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  /**
   * Takes an erased thing out of the world as the deleting caller's own command, so its event names
   * its cause. Each attempt is a command of its own, so one refused is not the answer for ever; a
   * thing already out is `absent`, so it is taken out once.
   * False when the world couldn't take it now: the file and the words are already gone.
   */
  private async withdrawMedia(
    request: Request,
    scope: RuntimeScope,
    context: TrustedContext,
    thing: string,
  ): Promise<boolean> {
    const { principalId, personaId, worldMembershipId } = context;
    const { tenantId, worldId, timelineId } = scope;
    const commandId = decodeOpaqueId(`media-withdraw:${crypto.randomUUID()}`, "CommandId");
    const note: RequestNote = { ids: {}, outcome: "refused", authorization: "not_evaluated" };
    let withdrawn = false;
    await this.submitWorldCommand(
      request,
      note,
      async (identified) => {
        const prepareBuilt = this.bindings.worldCommands?.prepareBuilt;
        if (prepareBuilt === undefined) throw new WorldOwnerUnavailableError();
        const metadata = readMetadata(identified.correlationHeader);
        const issuedAt = nowDate().toISOString();
        const prepared = await prepareBuilt(
          scope,
          identified.principalId,
          commandId,
          (fields) => ({
            scope,
            epochs: fields.epochs,
            command: {
              schemaVersion: 1,
              commandId,
              type: VISITOR_WITHDRAW,
              target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
              expected: {},
              issuedAt: fields.issuedAt ?? issuedAt,
              context: { version: 1, ...(fields.context ?? metadata) },
              attribution: {
                principalId,
                worldMembershipId,
                personaId,
                effectiveActorId: personaId,
                causalRootActionId: `action-${commandId}`,
              },
              payload: { schemaVersion: 1, thing },
            } as unknown as WorldCommandInput["command"],
          }),
          {
            correlationId: metadata.correlationId,
            externalIdentityId: identified.identity.externalIdentityId,
          },
        );
        if (prepared.input === undefined)
          throw new AuthorizationRefusedError("tenant membership required");
        return { input: prepared.input, prepared };
      },
      (result) => {
        // Refused as absent, it had already left, or never stood in this branch.
        const { value } = result;
        withdrawn =
          value.status === "committed" ||
          (value.status === "refused" && value.refusal.code === "absent");
        return jsonResponse({}, worldResultStatus(result));
      },
      // Deleting is taken in every world mode, as a clock control is.
      { physicalCommand: true, modeExempt: true, recordDenial: false },
    );
    return withdrawn;
  }

  /**
   * A shared guest talks with a resident aloud (issue 2192): the guest's line is its own `visitor.say`,
   * the resident answers through its ordinary Talk turn, and the answer is journaled as the resident's
   * speech, so whoever hears either line perceives it. A turn that gives no answer is answered with
   * the author's plain line and no cause, unless moderation refused it: then no one speaks, and the
   * guest is told. Words a spent budget left unjudged are not kept: they get the plain line alone.
   */
  private async guestTalk(
    request: Request,
    note: RequestNote,
    /** The room the guest's words were said in, when they were chosen as talk there. */
    spaceId?: SpaceId,
  ): Promise<Response> {
    try {
      const identified = await this.authenticator.identify(request.clone());
      const talk = decodeGuestTalkRequest(await request.clone().json());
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
        !isGuestPrincipal(context.principalId) ||
        personaId === undefined ||
        worldMembershipId === undefined
      )
        throw new AuthorizationRefusedError("guest talk refused");
      note.authorization = "authorized";
      const unsafe = this.freeTextSafety(context, note);
      if (unsafe !== undefined) return unsafe;
      const talkId = guestTalkId(context.principalId, talk);
      const who = { ...context, personaId, worldMembershipId };
      // A talk whose first line is recorded is answered as it was, though the resident died since.
      const begun = async () => {
        const said = await this.prepareVisitorCommand(
          {
            scope,
            who,
            correlationId: metadata.correlationId,
            id: `${talkId}:said`,
            type: "visitor.say",
            payload: { schemaVersion: 1, text: talk.text },
          },
          context.principalId,
          identified.identity.externalIdentityId,
        );
        return said.stored?.value.status === "committed";
      };
      const voice = await this.addressed(scope, actorId, context, note, begun);
      if (voice instanceof Response) return voice;
      const { conversations: stores, turns: owners } = this.bindings;
      const plainLine = this.bindings.worldCommands?.plainLine;
      if (stores === undefined || owners === undefined || plainLine === undefined) {
        note.outcome = "unavailable";
        return jsonResponse({ error: "conversation_unavailable" }, 503);
      }
      const line = (
        suffix: string,
        type: string,
        payload: object,
        heard?: readonly string[],
        lineNote?: RequestNote,
      ) =>
        this.guestLine(
          request,
          scope,
          context,
          metadata.correlationId,
          `${talkId}:${suffix}`,
          type,
          payload,
          heard,
          lineNote,
          // Only the first line stands on where the guest is: what follows answers it.
          suffix === "said" || suffix === "plain" ? spaceId : undefined,
        );
      const sayNote: RequestNote = { ids: {}, authorization: "not_evaluated" };
      const say = await line("said", "visitor.say", { text: talk.text }, [talk.text], sayNote);
      if (say instanceof Response && sayNote.spent !== true) return say;
      const said = say instanceof Response ? undefined : say;
      note.outcome = "committed";
      const answered = (body: object) =>
        jsonResponse({
          version: 1,
          said: said === undefined ? null : { commandId: said.commandId },
          ...body,
        });
      if (said !== undefined) {
        const heard = (said.events[0]?.payload as { witnesses?: unknown } | undefined)?.witnesses;
        if (!Array.isArray(heard) || !heard.includes(actorId))
          return answered({ reply: null, reason: "They did not hear you." });
      }

      const turnContext = guestTurnContext(context);
      const participant = { ...turnContext, personaId };
      let receipt: TalkReceipt | undefined;
      let refused: string | undefined;
      let session: ConversationSession | undefined;
      try {
        session = await stores((store) =>
          store.open(participant, {
            scope,
            actorId,
            threadId: guestThread(actorId),
            voiceMode: voice,
          }),
        );
        if (said !== undefined) {
          const last = await lastTalkFrame(
            await owners.talk(actorId, participant, turnContext, {
              scope,
              sessionId: session.sessionId,
              messageId: talkId,
              text: talk.text,
            }),
          );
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
      for (const [index, text] of lines.entries()) {
        // A retry whose words are heard later answers them under its own command.
        const suffix = said === undefined ? "plain" : `answer-${index}`;
        const spoken = await line(suffix, VISITOR_ANSWER, { actorId, text });
        if (!(spoken instanceof Response)) continue;
        // With no line of the guest's own, this is the first word of a guest the world refuses.
        if (spoken.status >= 500 || said === undefined) return spoken;
        // The resident left or died while it was answering.
        return answered({ reply: null, reason: "They did not answer." });
      }
      return answered({
        reply: { actorId, text: lines.join(" ") },
        ...(act && { act }),
        ...(said === undefined && { reason: UNHEARD_REASON }),
        ...(session && { disclosure: session.disclosure }),
      });
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  /**
   * One line of a guest's talk, journaled as the guest's own visitor command under the fixed `id`: a
   * retry replays it. The committed result, or the answer the command route gives a refusal.
   */
  private async guestLine(
    request: Request,
    scope: RuntimeScope,
    context: TrustedContext,
    correlationId: RuntimeRequestMetadata["correlationId"],
    id: string,
    type: string,
    fields: object,
    heard?: readonly string[],
    note: RequestNote = { ids: {}, authorization: "not_evaluated" },
    spaceId?: SpaceId,
  ): Promise<WorldCommandResult | Response> {
    const { personaId, worldMembershipId } = context;
    if (personaId === undefined || worldMembershipId === undefined)
      throw new AuthorizationRefusedError("guest talk refused");
    let committed: WorldCommandResult | undefined;
    const response = await this.visitorCommand(
      request,
      {
        scope,
        who: { ...context, personaId, worldMembershipId },
        correlationId,
        id,
        type,
        payload: { schemaVersion: 1, ...fields },
        spaceId,
      },
      note,
      (result) => {
        if (result.value.status === "committed") committed = result;
      },
      heard,
    );
    return committed ?? response;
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
      spaceId,
      invited,
    }: BuiltVisitorCommand,
    principalId: PrincipalId,
    externalIdentityId?: string,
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
        ...(revision && { revision }),
        correlationId,
        ...(externalIdentityId !== undefined && { externalIdentityId }),
      },
    );
  }

  /** Submits a server-built visitor command through every door; `settled` is given its receipt. */
  private visitorCommand(
    request: Request,
    built: BuiltVisitorCommand,
    note: RequestNote,
    settled: (result: WorldCommandResult) => void,
    heard?: readonly string[],
  ): Promise<Response> {
    return this.submitWorldCommand(
      request,
      note,
      async (identified) => {
        const prepared = await this.prepareVisitorCommand(
          built,
          identified.principalId,
          identified.identity.externalIdentityId,
        );
        if (prepared.input === undefined)
          throw new AuthorizationRefusedError("tenant membership required");
        return {
          input: prepared.input,
          prepared,
          ...(heard !== undefined && { heard }),
          ...(built.writing && { writing: built.writing }),
          ...(heard?.some((text) => findSensitiveText(text).length > 0) && { sensitive: heard }),
        };
      },
      (result, replayed) => {
        settled(result);
        return worldResult(
          { ids: {}, outcome: "refused", authorization: "not_evaluated" },
          result,
          replayed,
          { type: built.type, payload: built.payload } as WorldCommandInput["command"],
        );
      },
      { recordDenial: false },
    );
  }

  private async say(request: Request, note: RequestNote): Promise<Response> {
    try {
      const identified = await this.authenticator.identify(request.clone());
      const say = decodeSayRequest(await request.json());
      const metadata = readMetadata(identified.correlationHeader);
      note.ids = { ...say.scope, ...metadata };
      const context = await this.authenticator.authorize(identified, metadata, OBSERVE_GRANT);
      refuseOnlooker(context);
      const personaId = context.personaId;
      if (personaId === undefined) throw new AuthorizationRefusedError("say refused");
      note.authorization = "authorized";
      const unsafe = this.freeTextSafety(context, note);
      if (unsafe !== undefined) return unsafe;
      const sensitive = await this.sensitiveText([say.text], say.scope, context, note);
      if (sensitive !== undefined) return sensitive;
      const held = await this.personalDetails([say.text], say.scope, context, note, request);
      if (held !== undefined) return held;
      const addressed = await this.addressed(say.scope, say.actorId, context, note);
      if (addressed instanceof Response) return addressed;
      note.outcome = "read";
      const participant = {
        ...context,
        personaId,
        sourceIdentityAssertion: {
          kind: "authenticated_session" as const,
          subject: identified.identity.externalIdentityId,
        },
      };
      const envelope = normalizeInboundEnvelope(
        participant,
        {
          scope: say.scope,
          actorId: say.actorId,
          participants: [{ principalId: context.principalId, personaId }],
          channel: say.channel ?? DEFAULT_CHANNEL,
          threadId: say.threadId ?? say.actorId,
          action: "say",
          privacyPolicy: "public_scene",
          contentParts: [{ type: "text", text: say.text }],
          idempotencyKey: say.messageId,
        },
        say.ingress,
      );
      if (envelope.replyMetadata !== null)
        throw new ContractDecodeError(
          "say.ingress.replyMetadata",
          "Say has no private reply target",
        );
      const state = await this.bindings.observation?.state?.(say.scope, context);
      const audience =
        state === undefined
          ? undefined
          : sayAudience(state, say.scope.spaceId, say.actorId, say.messageId);
      return jsonResponse(
        scriptedSay(say, participant, nowDate().toISOString(), envelope, audience),
      );
    } catch (error) {
      if (error instanceof ConversationRefusedError)
        return jsonResponse({ error: error.code }, CONVERSATION_REFUSAL_STATUS[error.code]);
      return this.observationRefusal(note, error);
    }
  }

  /**
   * The refusal for a visitor's text holding a card number, IBAN, private key or API key the world's
   * pack did not write; none when clean. It names only the category, and reads the pack only on a hit.
   */
  private async sensitiveText(
    texts: readonly string[],
    scope: RuntimeScope,
    context: TrustedContext,
    note: RequestNote,
  ): Promise<Response | undefined> {
    const category = await screenSensitiveText(
      texts,
      () =>
        this.bindings.worldCommands?.authoredSensitiveValues?.(scope, context) ?? new Set<string>(),
    );
    if (category === undefined) return undefined;
    note.outcome = "refused";
    return jsonResponse(sensitiveTextRefusal(category), SENSITIVE_TEXT_STATUS);
  }

  /**
   * Whether a Talk names a message its session already accepted as a turn. The store refuses the
   * same message ID with other text (`message_id_reused`), so only an exact retry skips the judge.
   */
  private async acceptedTalk(
    route: ConversationRoute,
    body: unknown,
    scope: BrowserScope,
    participant: Parameters<NonNullable<ConversationCall["run"]>>[1],
  ): Promise<boolean> {
    const stores = this.bindings.conversations;
    if (route !== "/v1/runtime/talk" || stores === undefined) return false;
    const { sessionId, messageId } = (typeof body === "object" && body !== null ? body : {}) as {
      sessionId?: unknown;
      messageId?: unknown;
    };
    if (typeof sessionId !== "string" || typeof messageId !== "string") return false;
    try {
      await stores((store) => store.turnStatus(participant, { scope, sessionId, messageId }));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Holds text others will hear until the personal-details judge answers (issue 1889): the
   * refusal, the confirmation request or the unavailable answer; none when it goes ahead.
   */
  private async personalDetails(
    texts: readonly string[],
    scope: RuntimeScope,
    context: TrustedContext,
    note: RequestNote,
    request: Request,
  ): Promise<Response | undefined> {
    const answer = await personalDetailsDoor({
      port: this.bindings.personalDetails,
      texts,
      scope,
      context,
      ticket: request.headers.get(PERSONAL_DETAILS_HEADER),
    });
    if (answer === undefined) return undefined;
    note.outcome = answer.status === 503 ? "unavailable" : "refused";
    if (answer.status === 503 && answer.spent) note.spent = true;
    return jsonResponse(answer.body, answer.status);
  }

  /**
   * The enabled safety rules covering free text a player sends (Say, Talk, and opening a chat): the
   * refusal naming the rule and the missing claim, or none when the caller carries every fact they
   * need. The interaction card's Talk reports the same answer (`talkRefused` on the scene join).
   */
  private freeTextSafety(context: TrustedContext, note: RequestNote): Response | undefined {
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
  private async addressed(
    scope: BrowserScope,
    actorId: string,
    context: TrustedContext,
    note: RequestNote,
    allowDead: boolean | (() => Promise<boolean>) = false,
  ): Promise<Response | VoiceMode> {
    const select = this.bindings.observation?.select;
    if (select === undefined) return refusal(note, "inspector_unavailable", 503);
    const actor = await select(
      { version: 1, ...scope, objectId: actorId } as EntitySelectionRequest,
      context,
    );
    if (
      actor.physical.lifecycle === "dead" &&
      !(typeof allowDead === "function" ? await allowDead() : allowDead)
    ) {
      note.outcome = "refused";
      return jsonResponse({ error: "conversation_not_active" }, 409);
    }
    if (actor.physical.conversationMode !== undefined) return actor.physical.conversationMode;
    note.outcome = "refused";
    return jsonResponse({ error: "talk_unavailable" }, 409);
  }

  /** Navigation decides what the observer sees next and changes no world fact. */
  private async changeViewedSpace(request: Request, note: RequestNote): Promise<Response> {
    try {
      const value: unknown = await request.clone().json();
      const change = decodeChangeViewedSpace(value);
      const decide = this.bindings.changeViewedSpace;
      const metadata = readMetadata(request.headers.get("x-correlation-id"));
      note.ids = { ...change.scope, ...metadata };
      const scopeHeaders = new Headers(request.headers);
      scopeHeaders.delete("content-length");
      const authorize = async (scope: BrowserScope) => {
        const identified = await this.authenticator.identify(
          new Request(request.url, {
            method: "POST",
            headers: scopeHeaders,
            body: JSON.stringify(scope),
          }),
        );
        const context = await this.authenticator.authorize(
          identified,
          metadata,
          OBSERVE_GRANT,
          "read",
        );
        if (!context.privacyCeiling.allowedCategories.includes("public_scene"))
          throw new AuthorizationRefusedError("public scene required");
        return context;
      };
      if (decide === undefined) return refusal(note, "inspector_unavailable", 503);
      const answer = await decide(change, authorize);
      // A refused navigation is answered as a disposition, and logged as the refusal it is.
      const refused = answer?.disposition === "permission_denied";
      note.authorization = refused ? "denied" : "authorized";
      note.outcome = refused || answer?.disposition === "unavailable" ? "refused" : "read";
      return answer === null ? new Response(null, { status: 204 }) : jsonResponse(answer);
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  /**
   * The observer world directory: authentication only, then the principal's observable scopes.
   * The body names no scope; the observe grant is applied per membership by the directory read.
   */
  private async worldDirectory(request: Request, note: RequestNote): Promise<Response> {
    try {
      const authenticated = await this.authenticator.authenticatePrincipal(request);
      decodeWorldDirectoryRequest(await request.json());
      note.ids = readMetadata(authenticated.correlationHeader);
      const read = this.bindings.worldDirectory;
      if (read === undefined) return refusal(note, "inspector_unavailable", 503);
      const directory = await read(authenticated.principalId);
      note.authorization = "authorized";
      note.outcome = "read";
      return jsonResponse(directory);
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  /** Whether the observer's world is ready: authentication, then the observe grant, then readiness. */
  private async worldReadiness(request: Request, note: RequestNote): Promise<Response> {
    try {
      const authenticated = await this.authenticator.authenticatePrincipal(request);
      const { version: _version, ...scope } = decodeObservationRequest(await request.json());
      note.ids = { ...scope, ...readMetadata(authenticated.correlationHeader) };
      const read = this.bindings.worldReadiness;
      if (read === undefined) return refusal(note, "inspector_unavailable", 503);
      const readiness = await read(authenticated.principalId, scope);
      if (readiness === undefined) {
        note.authorization = "denied";
        return refusal(note, "authorization_refused", 403);
      }
      note.authorization = "authorized";
      if (readiness === "ready") {
        note.outcome = "read";
        return jsonResponse({ version: 1, readiness });
      }
      note.outcome = "refused";
      return jsonResponse({ error: "world_not_ready", readiness }, 409);
    } catch (error) {
      return this.observationRefusal(note, error);
    }
  }

  /** An observation read's refusal or failure, answered with its stable code. */
  private observationRefusal(note: RequestNote, error: unknown): Response {
    if (error instanceof BranchRefusedError) return refusal(note, error.code, 409);
    if (error instanceof AuthenticationRefusedError) {
      note.authorization = "unauthenticated";
      return authenticationRefusal(note, error);
    }
    if (error instanceof AuthorizationRefusedError) {
      note.authorization = "denied";
      return refusal(note, "authorization_refused", 403);
    }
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

  private async previewCommand(
    request: Request,
    note: RequestNote,
    operation: "fork" | "advance" | "experiment",
  ): Promise<Response> {
    try {
      let body: unknown;
      const identified = await this.authenticator.identifyWith(request, async () => {
        const text = await readBoundedText(request, 64 * 1024);
        if (text === undefined) throw new BodyTooLargeError();
        body = JSON.parse(text);
        return body;
      });
      const input =
        operation === "experiment"
          ? decodePreviewRuleExperiment(body)
          : operation === "fork"
            ? decodeCreatePreviewPair(body)
            : decodePairedPreviewAdvance(body);
      const common = {
        ...identified,
        commandId:
          "pairId" in input
            ? input.pairId
            : "originalRunId" in input
              ? input.originalRunId
              : input.runId,
      };
      const metadata = this.authenticator.metadata(common);
      const parent = await this.authenticator.authorize(common, metadata, "runtime:world-author");
      note.authorization = "authorized";
      note.operator = holdsOperateGrant(parent);
      note.ids = {
        ...input.scope,
        requestId: metadata.requestId,
        correlationId: metadata.correlationId,
      };
      if ("pairId" in input) {
        if (!this.bindings.forkPreviewPair) return refusal(note, "owner_unavailable", 503);
        const handles = await this.bindings.forkPreviewPair(input, parent);
        note.outcome = "committed";
        return jsonResponse(handles);
      }
      const participant = (timelineId: BrowserScope["timelineId"]) =>
        this.authenticator.authorize(
          { ...common, scope: { ...input.scope, timelineId } },
          metadata,
          "runtime:world-command",
          "command",
        );
      if (!this.bindings.fastForwardPreview) return refusal(note, "owner_unavailable", 503);
      let advance: PairedPreviewAdvanceRequest;
      let experiment:
        | Awaited<ReturnType<NonNullable<RuntimeOwnerBindings["preparePreviewExperiment"]>>>
        | undefined;
      if ("originalRunId" in input) {
        if (!this.bindings.preparePreviewExperiment) return refusal(note, "owner_unavailable", 503);
        experiment = await this.bindings.preparePreviewExperiment(input, parent);
        advance = experiment.advance;
      } else advance = input;
      const control = await participant(advance.controlTimelineId);
      const preview = await participant(advance.previewTimelineId);
      let runFixture: import("./preview-fast-forward.js").RunPairedFixture | undefined;
      const fixture = advance.fixtureTurn;
      if (fixture) {
        const stores = this.bindings.conversations;
        const owners = this.bindings.turns;
        if (!stores || !owners) return refusal(note, "owner_unavailable", 503);
        const side = async (role: "control" | "preview") => {
          const timelineId =
            role === "control" ? advance.controlTimelineId : advance.previewTimelineId;
          const sessionId =
            role === "control" ? fixture.controlSessionId : fixture.previewSessionId;
          const scope = { ...advance.scope, timelineId };
          const context = await this.authenticator.authorize(
            { ...common, scope },
            metadata,
            OBSERVE_GRANT,
            "conversation",
          );
          if (
            !context.personaId ||
            !context.privacyCeiling.allowedCategories.includes("conversation")
          )
            throw new AuthorizationRefusedError("scoped conversation required");
          const safety = this.freeTextSafety(context, note);
          if (safety) return safety;
          const participant = {
            ...context,
            personaId: context.personaId,
            sourceIdentityAssertion: {
              kind: "authenticated_session" as const,
              subject: identified.identity.externalIdentityId,
            },
          };
          if (
            (await stores((store) => store.actorOf(participant, scope, sessionId))) !==
            fixture.actorId
          )
            throw new AuthorizationRefusedError("scoped conversation required");
          return async (runKey: string) => {
            const last = await lastTalkFrame(
              await owners.talk(fixture.actorId, participant, context, {
                scope,
                sessionId,
                messageId: "preview-fixture:" + runKey,
                text: PAIRED_FIXTURE_INPUT,
                previewFixtureRunKey: runKey,
              }),
            );
            if (!last || last.type === "delta" || last.type === "tool")
              throw new PairedTurnInterruptedError();
            if (last.type === "refused") throw new BranchRefusedError("branch_run_conflict");
            const admission = await stores(
              (store) =>
                store.fixtureAdmission?.(participant, scope, sessionId, runKey) ??
                Promise.resolve(undefined),
            );
            if (!admission) throw new BranchRefusedError("branch_run_conflict");
            return admission;
          };
        };
        const unchanged = await side("control");
        if (unchanged instanceof Response) return unchanged;
        const changed = await side("preview");
        if (changed instanceof Response) return changed;
        runFixture = (role, key) => (role === "control" ? unchanged : changed)(key);
      }
      const result = await this.bindings.fastForwardPreview(
        advance,
        parent,
        [control, preview],
        runFixture,
      );
      if (experiment) {
        note.outcome = "committed";
        return jsonResponse({ ...experiment.evidence, result });
      }
      note.outcome = "committed";
      return jsonResponse(result);
    } catch (error) {
      if (error instanceof PairedTurnInterruptedError || ownerInterrupted(error)) {
        note.outcome = "unavailable";
        return jsonResponse({ error: "turn_interrupted" }, 503);
      }
      if (error instanceof ConversationRefusedError)
        return refusal(note, "authorization_refused", 403);
      if (error instanceof ForkRefusedError) {
        note.outcome = "refused";
        return jsonResponse({ error: error.code }, 409);
      }
      if (error instanceof BodyTooLargeError) return refusal(note, "invalid_world_command", 413);
      return this.worldCommandFailure(note, error, true);
    }
  }

  /** Shared-browser Why: the audited inspector narrows its ceiling and output to the public Why. */
  private recordedWhy(request: Request, note: RequestNote): Promise<Response> {
    const inspector = this.bindings.inspector;
    return this.audited(request, note, {
      decode: (value): FlashbackInput => {
        const {
          version: _version,
          tenantId,
          worldId,
          timelineId,
          spaceId,
          ...entry
        } = decodeRecordedWhyRequest(value);
        return { scope: { tenantId, worldId, timelineId, spaceId }, ...entry };
      },
      invalid: "invalid_inspection_request",
      port:
        inspector === undefined
          ? undefined
          : {
              deny: (input, principalId, denial, correlationId) =>
                inspector.deny(input, principalId, denial, correlationId),
              inspect: (input, context) =>
                producerDefectsFail(() => inspector.recordedWhy(input, context)),
            },
      // Reuse the audited preview route's 64 KiB transport budget; reject before audit storage.
      maxBodyBytes: 64 * 1024,
      physicalRead: true,
      grant: OBSERVE_GRANT,
      seed: entryIdentity,
      ids: entryLogIds,
      answer: (view) => {
        note.outcome = "read";
        return jsonResponse(view);
      },
      refuse: (error) => entryRefusal(note, error),
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "causal_chain_inspection_failed"],
    });
  }

  /** A flashback: the entry's moment replayed from the journal, its context and recorded causes. */
  private flashback(request: Request, note: RequestNote): Promise<Response> {
    const flashback = this.bindings.flashback;
    return this.audited(request, note, {
      decode: (value): FlashbackInput => {
        const {
          version: _version,
          tenantId,
          worldId,
          timelineId,
          spaceId,
          ...entry
        } = decodeFlashbackRequest(value);
        return { scope: { tenantId, worldId, timelineId, spaceId }, ...entry };
      },
      invalid: "invalid_inspection_request",
      port:
        flashback === undefined
          ? undefined
          : {
              deny: (input, principalId, denial, correlationId) =>
                flashback.deny(input, principalId, denial, correlationId),
              inspect: (input, context) =>
                // Encoded inside the port, so an encoder defect is a server failure too.
                producerDefectsFail(async () =>
                  encodeFlashback(await flashback.inspect(input, context)),
                ),
            },
      // Reuse the audited preview route's 64 KiB transport budget; reject before audit storage.
      maxBodyBytes: 64 * 1024,
      physicalRead: true,
      grant: OBSERVE_GRANT,
      seed: entryIdentity,
      ids: entryLogIds,
      answer: (body) => {
        note.outcome = "read";
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      refuse: (error) =>
        error instanceof JournalRouteNotFoundError
          ? refusal(note, "world_not_ready", 409)
          : entryRefusal(note, error),
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "causal_chain_inspection_failed"],
    });
  }

  /** Client view → audience decision → projection revision, for the caller's own view. */
  private viewTrace(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: (value): ClientViewInput => {
        const decoded = decodeClientViewTraceRequest(value);
        const { tenantId, worldId, timelineId, spaceId } = decoded;
        return { scope: { tenantId, worldId, timelineId, spaceId }, request: decoded };
      },
      invalid: "invalid_inspection_request",
      port: this.bindings.viewTrace,
      physicalRead: true,
      grant: OBSERVE_GRANT,
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (trace) => {
        note.outcome = "read";
        return jsonResponse(trace);
      },
      refuse: (error) =>
        error instanceof JournalRouteNotFoundError
          ? refusal(note, "world_not_ready", 409)
          : error instanceof InspectorRateLimitedError
            ? refusal(note, "inspection_rate_limited", 429)
            : undefined,
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "scene_observation_failed"],
    });
  }

  /** Responses carry stable codes only: no exception class names, no other tenant's facts. */
  private causalChain(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeCausalChainInput,
      invalid: "invalid_inspection_request",
      port: this.bindings.inspector,
      physicalRead: true,
      grant: INSPECT_GRANT,
      seed: entryIdentity,
      ids: entryLogIds,
      answer: (view) => {
        note.outcome = "read";
        return jsonResponse(encodeCanonicalNode(view));
      },
      // An unknown ID, another tenant's and another world's entry are one answer.
      refuse: (error) => entryRefusal(note, error),
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "causal_chain_inspection_failed"],
    });
  }

  /**
   * Scoped reads under the causal chain's grant and audit. Missing run and firing IDs get
   * the same reply as IDs from another scope.
   */
  private runRead<I extends { readonly scope: RuntimeScope }, O>(
    request: Request,
    note: RequestNote,
    decode: (value: unknown) => I,
    port: AuditedPort<I, O> | undefined,
    physicalRead: boolean | "usage-callback" = false,
    maxBodyBytes?: number,
  ): Promise<Response> {
    return this.audited(request, note, {
      ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
      decode,
      invalid: "invalid_inspection_request",
      port,
      physicalRead: physicalRead === true,
      branchRead: physicalRead === "usage-callback" ? physicalRead : undefined,
      grant: INSPECT_GRANT,
      // No command names this read: its request ID is its own.
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (output) => {
        note.outcome = "read";
        return jsonResponse(output);
      },
      refuse: (error) => {
        if (error instanceof BranchRefusedError)
          return refusal(note, error.code, error.code === "timeline_missing" ? 404 : 409);
        if (error instanceof RunNotFoundError) return refusal(note, "run_not_found", 404);
        if (error instanceof RuleFiringNotFoundError)
          return refusal(note, "rule_firing_not_found", 404);
        if (
          error instanceof UsageSigningUnavailableError ||
          error instanceof RuleFiringReadDeadlineError
        )
          return failure(note, error, "inspector_unavailable", 503);
        if (error instanceof InspectorRateLimitedError)
          return refusal(note, "inspection_rate_limited", 429);
        return undefined;
      },
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "causal_chain_inspection_failed"],
    });
  }

  /** An actor cognition read under the inspector's grant and audit. */
  private cognitionRead<I extends { readonly scope: RuntimeScope }, O>(
    request: Request,
    note: RequestNote,
    decode: (value: unknown) => I,
    port: AuditedPort<I, O> | undefined,
    branchRead?: "recorded-read",
  ): Promise<Response> {
    return this.audited(request, note, {
      branchRead,
      decode,
      invalid: "invalid_inspection_request",
      port,
      grant: INSPECT_GRANT,
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (output) => {
        note.outcome = "read";
        return jsonResponse(output);
      },
      refuse: (error) =>
        error instanceof ManifestNotFoundError
          ? refusal(note, "manifest_not_found", 404)
          : error instanceof DocumentNotFoundError
            ? refusal(note, "document_not_found", 404)
            : error instanceof DecisionNotFoundError
              ? refusal(note, "decision_not_found", 404)
              : graphRefusal(note, error),
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "causal_chain_inspection_failed"],
    });
  }

  /**
   * An operator change set under `runtime:actor-govern`. A refused change set answers 409 with its
   * code and the operation that caused it; nothing of it was written but its refusal evidence.
   */
  private documentChange(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeDocumentChangeRequest,
      invalid: "invalid_inspection_request",
      port: this.bindings.cognition?.change,
      grant: GOVERN_GRANT,
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (outcome) => {
        if (outcome.status === "refused") {
          note.outcome = "conflict";
          return jsonResponse(
            { error: outcome.code, changeSetId: outcome.changeSetId, operation: outcome.operation },
            409,
          );
        }
        note.outcome = "committed";
        return jsonResponse(outcome);
      },
      refuse: (error) =>
        error instanceof InspectorRateLimitedError
          ? refusal(note, "inspection_rate_limited", 429)
          : undefined,
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "runtime_action_failed"],
    });
  }

  private policyBindings(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodePolicyBindingsRequest,
      branchRead: "recorded-read",
      invalid: "invalid_inspection_request",
      port: this.bindings.policyBindings,
      grant: INSPECT_GRANT,
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (view) => {
        note.outcome = "committed";
        return jsonResponse(view);
      },
      refuse: (error) =>
        error instanceof PolicyBindingNotFoundError
          ? refusal(note, "policy_binding_not_found", 404)
          : undefined,
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "runtime_action_failed"],
    });
  }

  private policyBindingRetire(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodePolicyBindingRetireRequest,
      invalid: "invalid_inspection_request",
      port: this.bindings.policyBindingRetire,
      grant: GOVERN_GRANT,
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (view) => {
        note.outcome = "committed";
        return jsonResponse(view);
      },
      refuse: (error) =>
        error instanceof PolicyBindingNotFoundError
          ? refusal(note, "policy_binding_not_found", 404)
          : undefined,
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "runtime_action_failed"],
    });
  }

  /**
   * An operator's mute of an actor or one conversation of it under `runtime:actor-govern` (issue
   * 374, G8): answers the mute as it now stands. A session that is not the actor's answers 404.
   */
  private actorMute(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeActorMuteRequest,
      invalid: "invalid_inspection_request",
      port: this.bindings.cognition?.mute,
      grant: GOVERN_GRANT,
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (view) => {
        note.outcome = "committed";
        return jsonResponse(view);
      },
      refuse: (error) =>
        error instanceof ActorMuteTargetNotFoundError
          ? refusal(note, "conversation_not_found", 404)
          : error instanceof InspectorRateLimitedError
            ? refusal(note, "inspection_rate_limited", 429)
            : undefined,
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "runtime_action_failed"],
    });
  }

  /** A journal window and replay: the runtime-state view's grant, codes and audit. */
  private journalPage(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeJournalInput,
      invalid: "invalid_inspection_request",
      port: this.bindings.journalPages,
      physicalRead: true,
      grant: INSPECT_GRANT,
      // No command names this read: its request ID is its own.
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (page) => {
        note.outcome = "read";
        return jsonResponse(page);
      },
      refuse: (error) =>
        error instanceof JournalRouteNotFoundError
          ? refusal(note, "space_not_found", 404)
          : error instanceof InspectorRateLimitedError
            ? refusal(note, "inspection_rate_limited", 429)
            : undefined,
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "causal_chain_inspection_failed"],
    });
  }

  /**
   * A world graph traversal: the journal window's grant and audit. A bound over the decided ones is a
   * typed 422 before anything is read; the statement deadline a typed 503; never a partial answer.
   */
  private graphTraversal(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeGraphTraversalInput,
      invalid: "invalid_inspection_request",
      port: this.bindings.graphTraversal,
      grant: INSPECT_GRANT,
      // No command names this read: its request ID is its own.
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (walk) => {
        note.outcome = "read";
        return jsonResponse(walk);
      },
      refuse: (error) => graphRefusal(note, error),
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "causal_chain_inspection_failed"],
    });
  }

  /** The runtime-state view: the causal chain's grant, codes and audit, and 404 for no partition. */
  private runtimeState(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeRuntimeStateInput,
      invalid: "invalid_inspection_request",
      port: this.bindings.runtimeState,
      physicalRead: true,
      grant: INSPECT_GRANT,
      // No command names this read: its request ID is its own.
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (view) => {
        note.outcome = "read";
        return jsonResponse(encodeCanonicalNode(view));
      },
      refuse: (error) =>
        error instanceof JournalRouteNotFoundError
          ? refusal(note, "space_not_found", 404)
          : error instanceof InspectorRateLimitedError
            ? refusal(note, "inspection_rate_limited", 429)
            : undefined,
      unavailable: "inspector_unavailable",
      failed: ["inspection_failed", "runtime_state_inspection_failed"],
    });
  }

  /** Publication repair and message replay under `runtime:world-operate`. */
  private runtimeAction(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeRuntimeActionInput,
      invalid: "invalid_runtime_action",
      port: this.bindings.operator,
      grant: OPERATE_GRANT,
      seed: (input) => input.messageId,
      ids: (input) => ({ ...input.scope, messageId: input.messageId }),
      answer: (outcome, input) => {
        const refused = ACTION_REFUSALS[outcome];
        if (refused !== undefined) return refusal(note, refused[0], refused[1]);
        note.outcome = "committed";
        return jsonResponse({ action: input.action, messageId: input.messageId, outcome });
      },
      refuse: (error) =>
        error instanceof RuntimeActionRateLimitedError
          ? refusal(note, "runtime_action_rate_limited", 429)
          : undefined,
      unavailable: "runtime_action_unavailable",
      failed: ["runtime_action_failed", "runtime_action_failed"],
    });
  }

  /**
   * A source ingestion request under `runtime:world-ingest`: 202 with the request's ID and state. A
   * refused media type or oversized source is answered by its own code and writes nothing.
   */
  private ingestionRequest(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeIngestionRequest,
      invalid: "invalid_ingestion_request",
      decodeRefusal: (error) =>
        error instanceof IngestionMediaTypeError
          ? refusal(note, "unsupported_media_type", 415)
          : error instanceof IngestionSourceTooLargeError
            ? refusal(note, "source_too_large", 413)
            : undefined,
      // Read once, within the bound, after the session is verified and before it is parsed or the grant checked.
      maxBodyBytes: INGESTION_MAX_REQUEST_BYTES,
      tooLarge: () => refusal(note, "source_too_large", 413),
      port: this.bindings.ingestion,
      grant: WORLD_INGEST_GRANT,
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (accepted) => {
        note.outcome = "committed";
        return jsonResponse(accepted, 202);
      },
      refuse: (error) => {
        if (error instanceof IngestionAudioTooLongError)
          return refusal(note, "audio_too_long", 413);
        if (error instanceof IngestionMediaTypeError)
          return refusal(note, "unsupported_media_type", 415);
        if (error instanceof IngestionRequestConflictError)
          return refusal(note, "ingestion_request_conflict", 409);
        if (error instanceof IngestionRequestRefusedError) {
          note.authorization = "denied";
          return refusal(note, "authorization_refused", 403);
        }
        if (error instanceof IngestionSourceLimitError)
          return refusal(note, "world_source_limit_reached", 429);
        if (error instanceof InspectorRateLimitedError)
          return refusal(note, "inspection_rate_limited", 429);
        return undefined;
      },
      unavailable: "inspector_unavailable",
      failed: ["runtime_action_failed", "runtime_action_failed"],
    });
  }

  /**
   * The requester's order to delete one of its sources, under `runtime:world-ingest`: 202 with the
   * request's ID and state; its Workflow then moves it to `deleted` and tombstones its artifact.
   */
  private ingestionDeletion(request: Request, note: RequestNote): Promise<Response> {
    return this.audited(request, note, {
      decode: decodeIngestionDeletion,
      invalid: "invalid_ingestion_deletion",
      port: this.bindings.ingestionDeletion,
      grant: WORLD_INGEST_GRANT,
      seed: () => crypto.randomUUID(),
      ids: (input) => ({ ...input.scope }),
      answer: (accepted) => {
        note.outcome = "committed";
        return jsonResponse(accepted, 202);
      },
      refuse: (error) => {
        if (error instanceof IngestionRequestNotFoundError)
          return refusal(note, "ingestion_request_not_found", 404);
        if (error instanceof IngestionRequestNotDeletableError)
          return refusal(note, "ingestion_request_not_deletable", 409);
        if (error instanceof IngestionRequestRefusedError) {
          note.authorization = "denied";
          return refusal(note, "authorization_refused", 403);
        }
        if (error instanceof InspectorRateLimitedError)
          return refusal(note, "inspection_rate_limited", 429);
        return undefined;
      },
      unavailable: "inspector_unavailable",
      failed: ["runtime_action_failed", "runtime_action_failed"],
    });
  }

  /**
   * One audited inspector read or operator action. Authentication and malformed requests are refused
   * before anything is recorded; an authorization refusal is recorded by the port, then answered 403.
   */
  private async audited<I extends { readonly scope: RuntimeScope }, O>(
    request: Request,
    note: RequestNote,
    route: {
      readonly branchRead?: "recorded-read" | "usage-callback" | undefined;
      readonly decode: (value: unknown) => I;
      readonly invalid: RuntimeResponseCode;
      /** A decode error answered by its own code instead of `invalid`. */
      readonly decodeRefusal?: (error: unknown) => Response | undefined;
      /** The most body bytes read; a larger body is answered by `tooLarge` unparsed. */
      readonly maxBodyBytes?: number;
      readonly tooLarge?: () => Response;
      readonly port: AuditedPort<I, O> | undefined;
      readonly physicalRead?: boolean;
      readonly grant: string;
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
    let bounded: Promise<unknown> | undefined;
    const readBounded = (max: number) => {
      bounded ??= readBoundedText(request, max).then((text) => {
        if (text === undefined) throw new BodyTooLargeError();
        return JSON.parse(text) as unknown;
      });
      return bounded;
    };
    try {
      const identified =
        maxBodyBytes === undefined
          ? await this.authenticator.identify(request.clone())
          : await this.authenticator.identifyWith(request, () => readBounded(maxBodyBytes));
      let input: I;
      try {
        input = route.decode(
          maxBodyBytes === undefined ? await request.json() : await readBounded(maxBodyBytes),
        );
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
          route.grant,
          route.physicalRead ? "read" : route.branchRead,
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
      return route.answer(await port.inspect(input, context), input);
    } catch (error) {
      if (route.physicalRead && error instanceof BranchRefusedError)
        return refusal(note, error.code, 409);
      if (error instanceof BodyTooLargeError)
        return route.tooLarge?.() ?? refusal(note, route.invalid, 413);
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

interface DecodedNoOpRequest {
  readonly scope: RuntimeScope;
  readonly command: Parameters<SpaceDO["submitNoOp"]>[1];
}

function decodeNoOpRequest(value: unknown): DecodedNoOpRequest {
  const input = decodeRuntimeNoOpRequest(value);
  // Trusted IDs are minted only by application code; a client may not choose one, so it can never
  // take a trusted command's receipt or event ID. Such a request is not a runtime command.
  if (isTrustedId(input.commandId)) {
    throw new ContractDecodeError("request.commandId", "reserved for trusted commands");
  }
  if (isTrustedId(input.eventId)) {
    throw new ContractDecodeError("request.eventId", "reserved for trusted events");
  }
  return {
    scope: {
      tenantId: input.tenantId,
      worldId: input.worldId,
      timelineId: input.timelineId,
      spaceId: input.spaceId,
    },
    command: {
      commandId: input.commandId,
      actionId: input.actionId,
      eventId: input.eventId,
      authorityDecisionId: input.authorityDecisionId,
      epochs: {
        routingEpoch: BigInt(input.routingEpoch),
        authorityEpoch: BigInt(input.authorityEpoch),
      },
      expectedProjectionRevision: BigInt(input.expectedProjectionRevision),
      issuedAt: input.issuedAt,
    },
  };
}

function assertContextScope(context: TrustedContext, scope: RuntimeScope): void {
  if (
    context.tenantId !== scope.tenantId ||
    context.worldId !== scope.worldId ||
    context.timelineId !== scope.timelineId ||
    context.spaceId !== scope.spaceId
  ) {
    throw new Error("authenticated context scope does not match the requested route");
  }
}

function encodeNoOpResponse(result: NoOpResponse): Record<string, unknown> {
  return { ...result };
}

/** An observation read's own request ID and its caller's correlation, never a command identity. */
function readMetadata(correlationHeader: string | null) {
  return {
    requestId: crypto.randomUUID(),
    correlationId: decodeOpaqueId(correlationHeader ?? crypto.randomUUID(), "CorrelationId"),
  };
}

function isConversationRoute(path: string): path is ConversationRoute {
  return (CONVERSATION_ROUTES as readonly string[]).includes(path);
}

function jsonResponse(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(wireValue(value)), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function authenticationRefusal(note: RequestNote, error: unknown): Response {
  note.code = "authentication_refused";
  return jsonResponse(authenticationRefusalBody(error), 401);
}

function holdsOperateGrant(context: TrustedContext): boolean {
  return context.grants.some((grant) => grant === OPERATE_GRANT);
}

/** Words kept apart from the journal, and the id a command and its event carry in their place. */
interface HeldWords {
  readonly id: string;
  readonly words: string;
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

/** The words of an attempt that is nothing else; one that names a thing or confirms is a strike. */
function attemptOf({ payload }: WorldCommandInput["command"]): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const { action, held } = payload as { action?: unknown; held?: unknown };
  // Only this worker names held words.
  if (held !== undefined) throw new ContractDecodeError("payload", "expected an action");
  return validSpeechText(action) && Object.keys(payload).length === 2 ? action : undefined;
}

/** The free text a conversation call sends: Talk's text and a session's title. */
function conversationTexts(route: ConversationRoute, body: unknown): string[] {
  if (
    route !== "/v1/runtime/conversations/create" &&
    route !== "/v1/runtime/conversations/title" &&
    route !== "/v1/runtime/talk"
  )
    return [];
  if (typeof body !== "object" || body === null) return [];
  const { text, title } = body as { text?: unknown; title?: unknown };
  return [text, title].filter((value): value is string => typeof value === "string");
}

/** A command context's own field names, which its string leaves include. */
const CONTEXT_KEYS: ReadonlySet<string> = new Set(["version", "correlationId", "requestId"]);

/** A visitor command whose answer only its sender sees: a referee attempt or a sense. */
function senderOnlyVisitorCommand(type: string): boolean {
  return type === VISITOR_REFEREE || type === VISITOR_SENSE;
}

/** The conversation text the actor will hear: Talk's message, or the one a new chat opens with. */
function conversationHeard(route: ConversationRoute, body: unknown): string[] {
  if (route !== "/v1/runtime/conversations/create" && route !== "/v1/runtime/talk") return [];
  const { text } = (typeof body === "object" && body !== null ? body : {}) as { text?: unknown };
  return typeof text === "string" ? [text] : [];
}

/** A conversation's title, which only its sender sees. */
function conversationTitle(route: ConversationRoute, body: unknown): string[] {
  if (route !== "/v1/runtime/conversations/create" && route !== "/v1/runtime/conversations/title")
    return [];
  const { title } = (typeof body === "object" && body !== null ? body : {}) as { title?: unknown };
  return typeof title === "string" ? [title] : [];
}

/** A refusal answered with its stable code. */
function refusal(note: RequestNote, code: RuntimeResponseCode, status: number): Response {
  note.code = code;
  return jsonResponse({ error: code }, status);
}

/**
 * When to retry a world command PostgreSQL or its owner could not take (issue 1968). Decision: the
 * 1 s hint `world_catching_up` and the owner mailbox already give; a retry during an outage is
 * refused again without a durable effect, so a short hint costs a refused request, not work.
 */
const UNAVAILABLE_RETRY = { "retry-after": "1" } as const;

/** A conflict, unavailability or server failure answered with its stable code and its class. */
function failure(
  note: RequestNote,
  error: unknown,
  code: RuntimeResponseCode,
  status: number,
  detail: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  note.code = code;
  note.failureClass = runtimeFailureClass(error) ?? "internal";
  return jsonResponse({ error: code, ...detail }, status, headers);
}

/** How often a chosen act is judged again when the world moved between its reading and its lock. */
const CHOSEN_ATTEMPTS = 3;
const AI_DECISION = { voiceMode: "interpreted", text: "AI decision" } as const;

/** What a player's own words became, and where they stood when they said them. */
interface ChosenAct {
  readonly attemptId: CommandId;
  readonly offer: VisitorOffer;
  readonly spaceId: SpaceId;
  readonly context: TrustedContext;
  /** The player's words, when the record of the choice leaves them out. */
  readonly said?: string;
  readonly mcpClientId?: string;
}

interface BuiltVisitorCommand {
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
}

/** A world command's committed or rejected receipt, new or (`replayed`) stored. */
function worldResult(
  note: RequestNote,
  result: WorldCommandResult,
  replayed?: "replayed",
  visitor?: WorldCommandInput["command"],
): Response {
  note.outcome = replayed ?? result.outcome;
  if (result.value.status === "committed") note.revision = result.value.revision;
  const visible = {
    ...result,
    events: result.events
      .filter(({ type }) => type !== VISITOR_HEARING && type !== VISITOR_SENSE)
      .map(withoutActBelief),
  };
  const receipt = visitor ? visitorReceipt(visible, visitor) : visible;
  return jsonResponse(encodeCanonicalNode(receipt), worldResultStatus(result));
}

function decodeRefereeBudget(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError("referee", "expected settings");
  const { version, enabled, limitMicrousd, ...scope } = value as Record<string, unknown>;
  if (
    version !== 1 ||
    typeof enabled !== "boolean" ||
    typeof limitMicrousd !== "number" ||
    !Number.isSafeInteger(limitMicrousd) ||
    limitMicrousd < 0
  )
    throw new ContractDecodeError(
      "referee",
      "expected version 1, enabled and a nonnegative integer limitMicrousd",
    );
  return { scope: decodeBrowserScope(scope), enabled, limitMicrousd };
}

function visitorReceipt(result: WorldCommandResult, command: WorldCommandInput["command"]) {
  if (result.value.status === "denied")
    return { ...result, value: { ...result.value, reason: VISITOR_DENIED } };
  const events = result.events.map((event) => {
    // Secondary drafts carry canonical actor IDs even when the visitor used a protected handle.
    if (command.type === VISITOR_REFEREE && event.type !== VISITOR_REFEREE) {
      const payload = {};
      return { ...event, policyVersions: {}, payload, payloadHash: computePayloadHash(payload) };
    }
    if (event.type === VISITOR_SPEECH) return speechReceipt(event);
    if (event.type === VISITOR_MEDIA) return mediaReceipt(event);
    if (event.type === VISITOR_MOBILITY) {
      // Witnesses, nested contents and policy scopes belong to the journal.
      const payload = { kind: (event.payload as { kind: string }).kind };
      return { ...event, policyVersions: {}, payload, payloadHash: computePayloadHash(payload) };
    }
    // A successful use records resolved object IDs. Return the visitor's public operands.
    if (event.type === VISITOR_USE || event.type === VISITOR_REFEREE) {
      if (event.type === VISITOR_USE) {
        if (command.type === VISITOR_TEAR) return event;
        const { toolId, targetId } = command.payload as VisitorUsePayload;
        const payload = { ...(event.payload as VisitorUsePayload), toolId, targetId };
        return { ...event, payload, payloadHash: computePayloadHash(payload) };
      }
      const { effect, outcome } = event.payload as VisitorRefereePayload;
      if (!effect.transition) return event;
      const targetId =
        (command.payload as { targetId?: string }).targetId ??
        (result.value.status === "committed" ? result.value.refereeTargetId : undefined);
      if (!targetId) throw new TypeError("Missing visitor referee target handle.");
      const payload = {
        outcome,
        effect: { ...effect, transition: { ...effect.transition, targetId } },
      };
      return { ...event, payload, payloadHash: computePayloadHash(payload) };
    }
    if (event.type !== VISITOR_TRANSITION) return event;
    const {
      arrivals: _arrivals,
      departures: _departures,
      ...payload
    } = decodeVisitorTransition(event);
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  });
  if (result.value.status === "committed" && result.value.refereeTargetId) {
    const { refereeTargetId: _target, ...value } = result.value;
    return { ...result, value, events };
  }
  return { ...result, events };
}

function worldResultStatus(result: WorldCommandResult): number {
  return result.outcome === "committed" ? 200 : result.value.status === "denied" ? 403 : 409;
}

/**
 * Whether a Durable Object call failed because its object was lost, not because it refused: the
 * platform marks such errors `retryable` (disconnected) or `durableObjectReset` (reset or aborted).
 */
function ownerInterrupted(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const marks = error as { readonly retryable?: unknown; readonly durableObjectReset?: unknown };
  return marks.retryable === true || marks.durableObjectReset === true;
}
