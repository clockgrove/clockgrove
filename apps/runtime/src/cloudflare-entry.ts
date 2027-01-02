import {
  DurableObject,
  waitUntil as platformWaitUntil,
  WorkerEntrypoint,
  WorkflowEntrypoint,
  env as workerEnv,
} from "cloudflare:workers";
import type {
  BeliefCheckSubject,
  IngestionWorkflowEnvelope,
  Journal,
  JournalExecuteResult,
  JournalOutcomeReader,
  JournalPostCommitNotifier,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationDenial,
  RuntimeMetrics,
  SalienceScoringCandidate,
  WorldAuthorizationPort,
} from "@clockgrove/application";
import {
  type AdmittedMcpExecution,
  AuthenticationRefusedError,
  AuthorizationRefusedError,
  type CatchUpWorkflowEnvelope,
  ConversationRefusedError,
  crisisReferralPolicy,
  DispatchHintNotifier,
  decodeCatchUpWorkflowEnvelope,
  decodeLifecycleWorkflowEnvelope,
  freeTextRefusal,
  type IdentityLinkPort,
  ingestionSystemAuthorization,
  isVisitorCommand,
  JournalRouteNotFoundError,
  judgeCrisisReferral,
  type LifecycleWorkflowEnvelope,
  type McpReadEvidence,
  McpReadFailure,
  McpRefusal,
  maintainPartitionSnapshot,
  NO_METRICS,
  NO_PRIVACY_CEILING,
  PreviewCredentialDenied,
  type ProvisionWorldRequest,
  parseSafetyRules,
  type RuntimeLogger,
  releaseRuntimeLogger,
  remoteMcpUrl,
  runtimeLogRecord,
  type SafetyRuleName,
  SELF_CAPABILITIES,
  SHADOW_NO_CALL,
  safeMcpNetworkRefusal,
  searchVisitorMedia,
  sweepDispatches,
  WorldMcpAdmission,
  WorldMcpAdmissionRefusedError,
  worldMcpBodyWork,
} from "@clockgrove/application";
import {
  type ActorMuteRequest,
  type AuthoringWorkflowRequest,
  type BringingView,
  type BrowserScope,
  type ContextInspectRequest,
  type ConversationSessionParticipant,
  capBringing,
  type DocumentChangeRequest,
  type DocumentReadRequest,
  decodeBrowserScope,
  decodeOpaqueId,
  decodeQueueEnvelope,
  type PrincipalId,
  type QueueEnvelope,
  type SpaceId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { isBuiltInKind } from "@clockgrove/domain";
import { sha256Hex, visitorsOf } from "@clockgrove/kernel";
import type { DecisionAdapter } from "@clockgrove/model-gateway";
import {
  AiSdkEmbeddingAdapter,
  AiSdkTranscriptionAdapter,
  offlineEmbeddings,
} from "@clockgrove/model-gateway";
import {
  activationEventPage,
  activationEventSubscribers,
  activationPerceptionSubscribers,
  beginMediaDeletion,
  type CallerTarget,
  type CognitiveEmbeddingRoute,
  checkCaller,
  claimGuestOpening,
  controlPreviewRun,
  conversationMessageLimit,
  currentMediaPolicies,
  currentTrace,
  deletableMedia,
  deleteExpiredObjects,
  type EffectIntentMetadata,
  erasedObjectsDeleted,
  expireIdleWorlds,
  forgetBroughtMedia,
  forgetGoneMedia,
  freshTraceId,
  hintHistory,
  ingestionArtifactStore,
  openedMedia,
  type PlacedOwnerKind,
  PostgreSqlActivations,
  PostgreSqlActorMutes,
  PostgreSqlActorProcesses,
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlCatchUpWorkflowStore,
  type PostgreSqlClient,
  PostgreSqlCognitiveEmbeddings,
  PostgreSqlConversationStore,
  PostgreSqlDispatchStore,
  PostgreSqlGovernedDelivery,
  PostgreSqlGuestAdmission,
  PostgreSqlIngestionStore,
  PostgreSqlInspectorAudit,
  PostgreSqlJournal,
  PostgreSqlKeptWorldStore,
  PostgreSqlLifecycleWorkflowStore,
  PostgreSqlManagementReaders,
  PostgreSqlMcpReadAdmission,
  PostgreSqlMcpWriteAdmission,
  PostgreSqlModerationRetention,
  PostgreSqlOwnerPlacements,
  PostgreSqlRuntimeStateReader,
  PostgreSqlSnapshotStore,
  PostgreSqlTimelineForks,
  PostgreSqlVisitorModeration,
  PostgreSqlWorldAuthorizationReader,
  PostgreSqlWorldMcpAdmission,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
  playerMentions,
  playerMutes,
  previewMaterialTarget,
  type R2BucketLike,
  type R2ObjectEraser,
  residentLinesBefore,
  type SelfCapabilityResult,
  sessionSelfResults,
  settlePreviewRun,
  sweepForgottenMedia,
  visitorWitnessed,
  WebCryptoKeyring,
  WORLD_COMMAND_TIMEOUTS,
  type WordContext,
  type WordHistory,
  withClientTransaction,
  withHistorySnapshot,
  withTrace,
  withVisitorSnapshot,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { ActivationOwners } from "./activation-routes.js";
import { PostgreSqlActorHouseholdInspector } from "./actor-household.js";
import {
  type ActorScene,
  actorContextSettings,
  actorGateway,
  actorModelConfiguration,
  describeReferredScene,
  type PerceptionFocus,
  rankedEntities,
  type SceneReferrer,
} from "./actor-model.js";
import { appTurn } from "./app-turn.js";
import { readAuthoringWorkflow } from "./authoring-observation.js";
import { startAuthoringWorkflow } from "./authoring-workflow-admission.js";
import { type BeliefCheckRoute, recordBeliefChecks } from "./belief-check-shadow.js";
import {
  type CanonicalRuntimeStateSource,
  PostgreSqlCanonicalRuntimeStateSource,
} from "./canonical-state.js";
import { now, nowDate } from "./clock.js";
import {
  type ActorAgentDO,
  type DurableObjectState,
  PLAYED_TIME_WAIT_MS,
  type SpaceDO,
  type WorldDO,
} from "./cloudflare-adapters.js";
import {
  consoleRuntimeLogger,
  logActivationHintFailure,
  logPartitionSnapshotFailure,
  logPublicationFailure,
  logQueueDeadLetter,
  logQueueDeliveryFailure,
  logWorkflowReconcileFailure,
  logWorldReactionSweepFailure,
} from "./cloudflare-logs.js";
import { type AnalyticsEngineDataset, analyticsEngineMetrics } from "./cloudflare-metrics.js";
import { PostgreSqlCognitionInspector } from "./cognition.js";
import { connectionTicketCaller } from "./connection-tickets.js";
import type { ConsolidationConnection, ConsolidationWorkflowBinding } from "./consolidation.js";
import type { ConversationStores, TurnOwners } from "./conversations.js";
import { clientOrigins, withCors } from "./cors.js";
import { compareDatabaseFlights } from "./database-distance.js";
import { PostgreSqlDecisionCognitionInspector } from "./decision-cognition.js";
import type { UtilityDriver } from "./decision-shadow.js";
import { handleEffectEndpoint, isEffectRoute } from "./effect-endpoint.js";
import { installEngineTelemetry, observeAdapter } from "./engine-telemetry.js";
import { erasureHooks, sweepErasureWebhooks } from "./erasure-webhooks.js";
import { deleteObjects, sweepPlayerMedia } from "./expired-media.js";
import { capturedObservationPorts } from "./external-observations.js";
import { PostgreSqlFlashbackReader } from "./flashback.js";
import { PostgreSqlFlashbackMarksReader } from "./flashback-marks.js";
import { readCitations, readEdition } from "./gazette.js";
import {
  type RuntimeIngestionPorts,
  recordSourceGraphRefusal,
  runSourceGraphExtraction,
} from "./graph-extraction.js";
import { PostgreSqlGraphInspector } from "./graph-inspector.js";
import type { VisitorSql } from "./guest-actions.js";
import { runWithGuestCitations } from "./guest-citations.js";
import { handleGuestMcpRequest, PROGRAM_HEADER } from "./guest-mcp.js";
import { readGuestPerceptions, readVisitorPage } from "./guest-perceptions.js";
import {
  type GuestEnvironment,
  guestIssuerPort,
  verifiedGuestScope,
  verifiedPrivateWorld,
} from "./guest-shared.js";
import { readPlainLine } from "./guest-talk.js";
import { accepted } from "./guest-tools/accepted.js";
import { tell } from "./guest-tools/play.js";
import {
  answerPlay,
  atPlace,
  type GuestToolContext,
  joinsCurrentWorld,
  type PlayVisit,
} from "./guest-tools/registry.js";
import { join as joinGuest } from "./guest-tools/shared-join.js";
import { type SharedGuest, SharedRefusal, sharedPlay } from "./guest-tools/shared-play.js";
import { visitorTurn } from "./guest-tools/turn-content.js";
import { wordWarning } from "./guest-tools/word-sequence.js";
import { heldWordsId } from "./held-words.js";
import { hostedGuests, isVisitorRoute, serveVisitors } from "./hosted-guests.js";
import { createHostedMcpNetwork, isHostedMcpNetwork } from "./hosted-mcp.js";
import {
  HyperdrivePostgreSqlClient,
  inPlaceSession,
  outsidePlaySession,
  PostgreSqlStatementRefused,
  releaseMediaAdmission,
  withHyperdrivePostgreSqlClient,
  withPlaceSession,
  withPlayConnection,
} from "./hyperdrive-postgres.js";
import { ingestionDeletionPort, ingestionPort } from "./ingestion.js";
import { scriptedVoiceMemo, validateIngestionAudio } from "./ingestion-audio.js";
import { unpdfExtractor } from "./ingestion-pdf.js";
import {
  PostgreSqlCausalInspector,
  PostgreSqlRuntimeOperator,
  PostgreSqlRuntimeStateInspector,
  type RuntimeStatePorts,
} from "./inspector.js";
import { journalReplayPorts, PostgreSqlJournalInspector } from "./journal-inspector.js";
import { KeptLooks } from "./kept-looks.js";
import type { GuestBucket } from "./living-guests.js";
import { storeLivingReport } from "./living-reports.js";
import {
  handleLocalClockAdvance,
  LOCAL_CLOCK_ADVANCE_ROUTE,
  LOCAL_WALL_ADVANCE_ROUTE,
} from "./local-clock.js";
import { mcpApps } from "./mcp-apps.js";
import { composeMcpOperator } from "./mcp-composition.js";
import { admissionCall, readMcpPrefix } from "./mcp-file.js";
import { checkSlot, containerFactory, type FactoryState, mediaSlot } from "./media-container.js";
import { finishDue, type MediaGonePorts, resumeWithdrawals } from "./media-gone.js";
import { mediaSearchIndex } from "./media-search-index.js";
import { memberPlay, playDestinationToken } from "./member-play.js";
import { hasMemberPlay } from "./member-play-bindings.js";
import { type MemorySelectionAdmission, memorySelector } from "./memory-selection.js";
import { type FeatureCallEntry, recordModelCost, settleHeardCall } from "./model-accounting.js";
import { worldModelGateway } from "./model-gateway-choice.js";
import { modelPlayers, privateDecision } from "./model-players.js";
import { principalSafetyIdentifier, principalTranscription } from "./model-safety-identifier.js";
import { moderate } from "./moderation.js";
import { moderationShadowPolicy } from "./moderation-shadow.js";
import { sweepNewsSignals } from "./news-signals.js";
import { readNotebook } from "./notebook.js";
import {
  addressedResident,
  embeddingSentence,
  PostgreSqlAwaySummaryReader,
  PostgreSqlEntitySelectionReader,
  PostgreSqlLivingSceneReader,
  PostgreSqlViewedSpaceReader,
  PostgreSqlWorldStatusReader,
  readWorldDirectory,
  readWorldReadiness,
  scenePolicy,
} from "./observation.js";
import type { OwnerActivation } from "./owner-activation.js";
import {
  type OwnerCreationEnvironment,
  ownerLocationHint,
  runsBesideDatabase,
} from "./owner-creation.js";
import { movableOwner } from "./owner-object.js";
import { planOwnerReplacement, type ReplaceableOwner } from "./owner-replacement.js";
import type { SpaceDO as PortableSpaceDO } from "./owners.js";
import {
  hintPassDeadline,
  physicalRecoveryReader,
  recordCommittedPerceptions,
  recoverDeathPages,
} from "./perceptions.js";
import type { PersonalDetailsPort } from "./personal-details.js";
import { personalDetailsDecider } from "./personal-details-decider.js";
import { deliverPlaceMessages, readPlaceMessages } from "./place-messages.js";
import {
  APP_TURN,
  admissionChecks,
  withPlayCalls as bindPlayCalls,
  deferPlayHint,
  historyClient,
  playAdmission,
  playDestination,
  playRoute,
  visitorQuestion,
  withPlayAdmission,
} from "./play-caller.js";
import {
  actorModelProgress,
  capturePlayMetrics,
  collectingPlayMetrics,
  countPlay,
  includeOwnerMetrics,
  measuredOwner,
  measuringPlay,
  playStep,
  playWorld,
  recordDoor,
} from "./play-metrics.js";
import {
  carriesAsset,
  findersNotice,
  OPEN_WITHIN_S,
  type PlayerMediaPort,
  PostgreSqlMediaItems,
  PostgreSqlMediaUploads,
} from "./player-media.js";
import {
  bringingCap,
  type PlayerMediaEnvironment,
  playerBucket,
  playerMediaAccess,
} from "./player-media-intake.js";
import { answerMediaOwner, MEDIA_OWNER_ROUTE } from "./player-media-owner.js";
import { playerMediaStore } from "./player-media-store.js";
import {
  type PolicyBindingRetireRequest,
  type PolicyBindingsRequest,
  PostgreSqlPolicyBindingInspector,
} from "./policy-bindings.js";
import { PostgreSqlPreviewComparison } from "./preview-comparison.js";
import { preparePreviewExperiment } from "./preview-experiment.js";
import { fastForwardPreviewPair } from "./preview-fast-forward.js";
import { hasTownPack, privateWorldsPort } from "./private-worlds.js";
import {
  type ProbeBinding,
  qualificationFailure,
  qualificationOwner,
  qualifyArtifactSpill,
  qualifyDeployment,
  qualifyOwnerPlacement,
  qualifyPlacement,
  qualifyRoutes,
} from "./qualification.js";
import { liveDemoScope, qualifyDemo } from "./qualification-demo.js";
import { qualifyHyperdrive } from "./qualification-hyperdrive.js";
import { LOAD_PROBE } from "./qualification-load.js";
import { qualifyScenario } from "./qualification-scenarios.js";
import {
  deliverServiceProbe,
  isServiceMessage,
  RETRY_SECONDS,
  runServiceProbe,
  SERVICE_PROBE,
  serviceVersion,
} from "./qualification-services.js";
import {
  cognitiveEmbeddingConsumer,
  ingestionIndexConsumer,
  QueueMessageRefusedError,
  type RuntimeQueueConsumers,
  refusingRuntimeQueueConsumers,
  TypedQueueConsumer,
} from "./queues.js";
import { reportEvidence } from "./report-evidence.js";
import {
  ADMITTED_HEADER,
  admitGuestRequest,
  admitRequest,
  type CallerVerifier,
  guestMcpAdmission,
  type RequestAdmissionEnvironment,
  refusePlainHttp,
} from "./request-admission.js";
import { withRequestTrace } from "./request-trace.js";
import type { RerunEnvironment } from "./rerun-model.js";
import {
  composeResearch,
  type ResearchConfiguration,
  type ResearchResumeTarget,
  researchArtifactStore,
  runResearchSweeps,
  worldApprover,
} from "./research.js";
import { PostgreSqlResidentBeliefsInspector } from "./resident-beliefs.js";
import { PostgreSqlResidentHistoryReader } from "./resident-history.js";
import { readMetadata } from "./routes/requests.js";
import { authorizeVisitor } from "./routes/visitor-read.js";
import {
  ingestionWorkflowInstanceId,
  ownerObjectName,
  runtimeRouteName,
  stableRuntimeRouteName,
  stableWorkflowInstanceId,
} from "./routing.js";
import {
  type RulePassOwner,
  type RulePassTarget,
  recordCommittedRuleFirings,
} from "./rule-firings.js";
import { PostgreSqlRuleFiringInspector } from "./rule-inspector.js";
import { PostgreSqlRunInspector } from "./runs.js";
import { recordSalienceScores, type SalienceScoringRoute } from "./salience-scoring.js";
import { SCENE_JOIN_HEADER, signSceneJoin } from "./scene-connections.js";
import { countedCall, type SpaceCaller, UsageRefused } from "./space-spend.js";
import { stanceReader } from "./stance-hearing.js";
import {
  authenticationRefusalBody,
  authenticationRefusalStatus,
  type RuntimeAuthenticationDependencies,
  TrustedRuntimeRequestAuthenticator,
} from "./trusted-composition.js";
import {
  checkedCaller,
  composeTrustedIssuers,
  type IdentityLinkResolver,
  oidcIssuers,
  refusingAuthenticationProvider,
  type TrustedIssuerPort,
} from "./trusted-issuers.js";
import { rememberLook, turnChoices } from "./turn-choices.js";
import type { RuntimeScope } from "./types.js";
import { PostgreSqlUsageInspector } from "./usage.js";
import { admitSpaceSpend } from "./usage-admission.js";
import { sweepUsageWebhooks } from "./usage-webhooks.js";
import { PostgreSqlClientViewInspector } from "./view-trace.js";
import { refereeModel } from "./visitor-referee.js";
import { clientSender } from "./visitor-webhooks.js";
import { allowedMediaOf, bringingOf, guestMediaOf, visitorPolicyOf } from "./visitors.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "./worker.js";
import type { WorkflowShellInput } from "./workflows.js";
import {
  assertWorldCommandContext,
  callWorldOwner,
  clockDue,
  HINT_PASS_DEADLINE_MS,
  isBranchPhysicalCommand,
  isWorldOnlooker,
  ownerLogIds,
  PostgreSqlCommandOwner,
  unwrapWorldCommandRpc,
  WorldCatchingUpError,
  type WorldCommandInput,
  WorldOwnerUnavailableError,
  worldAuthorization,
  worldCommandGrant,
  worldCommandRpc,
} from "./world-commands.js";
import { handleWorldMcpEndpoint, isWorldMcpRoute } from "./world-mcp-endpoint.js";
import { worldMcpEvents } from "./world-mcp-events.js";
import {
  answerStatelessMcp,
  boundedWorldMcpBody,
  WORLD_MCP_MAX_REQUEST_BYTES,
  worldWebhookSender,
} from "./world-mcp-server.js";
import { webhookCredential, webhookCredentials } from "./world-mcp-subscriptions.js";
import { worldMediaStore } from "./world-media-store.js";
import { worldNews } from "./world-news.js";
import { claimGuest, playerStay } from "./world-passes.js";

installEngineTelemetry(workerEnv, waitUntil);

export function statementRefused(error: unknown): boolean {
  return error instanceof PostgreSqlStatementRefused;
}

/**
 * One invocation owns the connection for its reads and journal work, then closes it. Inside an owner
 * activation, the connection's statements count toward it.
 */
export function withCommandOwner<T>(
  connection: string | Pick<RuntimeEnvironment, "HYPERDRIVE" | "ARTIFACT_KEYRING">,
  operation: (owner: PostgreSqlCommandOwner) => Promise<T>,
  metrics: RuntimeMetrics = NO_METRICS,
  notifier?: JournalPostCommitNotifier,
  activation?: OwnerActivation,
  model?: ReturnType<typeof refereeModel>,
  utility?: UtilityDriver,
  historyArtifacts?: (client: PostgreSqlClient) => PostgreSqlArtifactStore,
): Promise<T> {
  const connectionString =
    typeof connection === "string" ? connection : (connection.HYPERDRIVE?.connectionString ?? "");
  const playerKeys = typeof connection === "string" ? undefined : artifactKeys(connection);
  return withHyperdrivePostgreSqlClient(connectionString, (client) => {
    const scoped = activation?.counted(client) ?? client;
    return operation(
      new PostgreSqlCommandOwner(
        scoped,
        metrics,
        notifier,
        new PostgreSqlWorldOwnerReader(scoped, undefined, historyArtifacts?.(scoped), playerKeys),
        model,
        utility,
        historyArtifacts,
      ),
    );
  });
}

/** The trusted world owner resolves a lazy route before handing it to the space owner. */
export function physicalCommandRoute(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE" | "ARTIFACTS_BUCKET" | "METRICS">,
  context: TrustedContext,
  scope: RuntimeScope,
  grant: string,
  allowBranch: boolean,
) {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", async (client) => {
    try {
      return await new PostgreSqlWorldOwnerReader(client).route(
        worldAuthorization(context),
        scope,
        scope.timelineId.startsWith("branch:"),
      );
    } catch (error) {
      if (!(error instanceof JournalRouteNotFoundError) || !scope.timelineId.startsWith("branch:"))
        throw error;
      if (!allowBranch || context.callerKind !== "person")
        throw new AuthorizationRefusedError(
          "physical branch command requires a participating person",
        );
      return composeBranchTimelines(env, client).materialize(context, scope, grant);
    }
  });
}

/**
 * Keeps work alive past the answer. It can overlap the answer's own statements, so it never
 * borrows their connection.
 */
function afterAnswer<T>(start: () => Promise<T>): Promise<T> {
  const work = outsidePlaySession(start);
  waitUntil(work);
  return work;
}

/**
 * The personal-details door: the moderation judge's policy, through the world's model gateway. Its
 * space and the principal usage admission asks as are the caller's (`world`, `authorization`).
 */
function personalDetailsPort<
  Caller extends { readonly principalId: string; readonly personaId?: string },
>(
  env: RuntimeEnvironment,
  world: PersonalDetailsPort<Caller>["world"],
  authorization: (scope: RuntimeScope, context: Caller) => RuntimeAuthorizationContext,
): PersonalDetailsPort<Caller> {
  const policy = moderationShadowPolicy(env.MODERATION_SHADOW_CONFIG);
  // The accounting row is written beside the call, so a slow insert never holds a player's text;
  // the Worker keeps the write past the response, and a write that fails after its retry is logged.
  // In a place session the two writes share one statement after submission, before the look.
  let beside = Promise.resolve();
  const account = runtimeConnection(env);
  let heard: { entry?: FeatureCallEntry; settlement?: () => Promise<void> } | undefined;
  const settle = (
    asker: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    call: string,
    usage: Parameters<PostgreSqlCommandOwner["settlePersonalDetailsUsage"]>[3],
    costMicrousd: number | null,
  ) => {
    const entry = heard?.entry;
    if (heard && entry?.callId === call) {
      heard.settlement = () =>
        recordModelCost("personal-details", call, "settlement", costMicrousd, usage, () =>
          account((client) => settleHeardCall(client, asker, scope, call, usage, entry)),
        );
      return;
    }
    afterAnswer(() =>
      beside.then(() =>
        recordModelCost("personal-details", call, "settlement", costMicrousd, usage, () =>
          withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
            owner.settlePersonalDetailsUsage(asker, scope, call, usage),
          ),
        ),
      ),
    );
  };
  return {
    policy,
    optOut: env.PERSONAL_DETAILS === "opt-out",
    secret: env.RUNTIME_SIGNING_SECRET ?? "",
    deferObservation: deferPlayHint,
    retain: afterAnswer,
    // Models are off for this check without a configured judge or the gateway's key. A branch
    // timeline, whose live provider bindings are withheld, is known by its stored kind (`world`).
    judges: () => policy !== undefined && !!worldModelGateway(env).key,
    decider: (scope, context, players) => {
      if (policy === undefined) return undefined;
      const { principalId, personaId } = context;
      const decider = personalDetailsDecider(
        env,
        policy,
        scope,
        { principalId, ...(personaId && { personaId }) },
        account,
        undefined,
        (write, entry) => {
          if (heard) heard.entry = entry;
          else afterAnswer(() => beside.then(write));
        },
      );
      return personaId
        ? privateDecision(decider, account, scope, { principalId, personaId }, players)
        : decider;
    },
    world,
    admit: async (scope, context, call, granted) =>
      admitSpaceSpend(
        granted ??
          (await withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
            owner.personalDetailsAdmission(authorization(scope, context), scope, call),
          )),
        globalThis.fetch,
        () => env.USAGE_WEBHOOK_SECRET,
      ),
    // An unsettled hold expires with its reservation; the budget then misses this call's usage.
    settle: (scope, context, call, usage, costMicrousd) =>
      settle(authorization(scope, context), scope, call, usage, costMicrousd),
    release: (scope, principalId, call) =>
      settle(
        { tenantId: scope.tenantId, principalId, privacyCeiling: NO_PRIVACY_CEILING },
        scope,
        call,
        SHADOW_NO_CALL,
        0,
      ),
    defer: () => {
      const joining = admissionChecks()?.joined;
      if (joining || inPlaceSession()) {
        heard = {};
        return () => {
          const settlement = heard?.settlement;
          heard = undefined;
          const answered = admissionChecks()?.joinAnswered;
          if (answered && settlement) {
            afterAnswer(() => answered.then(settlement));
            return;
          }
          return settlement?.();
        };
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      beside = promise;
      return resolve;
    },
    count: (scope, label) =>
      waitUntil(
        Promise.resolve().then(() =>
          analyticsEngineMetrics(env.METRICS).record({
            name: "personal_details_unadmitted",
            tenantId: scope.tenantId,
            worldId: scope.worldId,
            label,
            value: 1,
          }),
        ),
      ),
  };
}

function mediaStore(
  { HYPERDRIVE, USAGE_WEBHOOK_SECRET }: RuntimeEnvironment,
  settings: import("./world-media.js").WorldMediaSettings,
): import("./world-media.js").WorldMedia["store"] {
  const soundCache: import("./sound-shelf.js").SoundCache = new Map();
  return (scope) =>
    worldMediaStore(
      (run) => withHyperdrivePostgreSqlClient(HYPERDRIVE?.connectionString ?? "", run),
      scope,
      settings.paid?.allowanceMicrousd ?? 0,
      soundCache,
      { scope, usageSecret: USAGE_WEBHOOK_SECRET },
    );
}

export class MediaCheckDO extends DurableObject<RuntimeEnvironment> {
  private readonly handle;
  constructor(state: Pick<FactoryState, "container" | "storage">, env: RuntimeEnvironment) {
    super(state, env);
    const credentials: Record<string, string> = {};
    for (const name of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_REGION",
      "AWS_SESSION_TOKEN",
    ] as const) {
      const value = env[name];
      if (value) credentials[name] = value;
    }
    if (env.VERCEL_AI_GATEWAY_API_KEY)
      credentials.AI_GATEWAY_API_KEY = env.VERCEL_AI_GATEWAY_API_KEY;
    this.handle = checkSlot(state.container, credentials, {
      storage: state.storage,
      deployment: env.QUALIFICATION_VERSION?.id,
    });
  }
  fetch(request: Request) {
    return this.handle(request);
  }
}

export class MediaFactoryDO extends DurableObject<RuntimeEnvironment> {
  private readonly handle;
  constructor(
    state: Pick<FactoryState, "container" | "storage"> & {
      waitUntil(work: Promise<unknown>): void;
    },
    env: RuntimeEnvironment,
  ) {
    super(state, env);
    const settings = JSON.parse(env.WORLD_MEDIA || "{}");
    this.handle = mediaSlot(
      {
        container: state.container,
        storage: state.storage,
        deployment: env.QUALIFICATION_VERSION?.id,
        retain: (work) => state.waitUntil(retainWork(work)),
      },
      settings.paid ? env.VERCEL_AI_GATEWAY_API_KEY : undefined,
      mediaStore(env, settings),
      env.ASSETS_BUCKET,
    );
  }
  fetch(request: Request): Promise<Response> {
    return this.handle(request);
  }
}

function worldFactory(env: RuntimeEnvironment): import("./world-media.js").WorldMedia | undefined {
  if (!env.WORLD_MEDIA) return;
  const settings = JSON.parse(env.WORLD_MEDIA) as import("./world-media.js").WorldMediaSettings & {
    maxInstances: number;
  };
  const store = mediaStore(env, settings);
  const common = {
    settings,
    store,
    retain: afterAnswer,
    ...(env.ASSETS_BUCKET && { assets: env.ASSETS_BUCKET }),
  };
  if (settings.shippedOnly)
    return { ...common, service: { fetch: async () => new Response(null, { status: 404 }) } };
  if (env.MEDIA_FACTORY) return { service: env.MEDIA_FACTORY, ...common };
  const slots = env.MEDIA_CONTAINERS;
  if (!slots) return;
  return {
    ...common,
    ...containerFactory((key) =>
      durableObject(
        env,
        slots,
        String(
          key
            ? Number.parseInt(key.slice(0, 8), 16) % settings.maxInstances
            : Math.floor(Math.random() * settings.maxInstances),
        ),
      ),
    ),
  };
}

function playerCheckSlot(env: RuntimeEnvironment) {
  const slots = env.MEDIA_CHECK_CONTAINERS;
  return slots && (() => durableObject(env, slots, "check"));
}

function playerMediaPort(
  env: RuntimeEnvironment,
  connection: string,
  policies: (scope: RuntimeScope, context: TrustedContext) => Promise<readonly unknown[]>,
  view: (policies: readonly unknown[]) => BringingView | undefined,
): PlayerMediaPort | "invalid" | undefined {
  const access = playerMediaAccess(env, runtimeConnection(env), playerCheckSlot(env));
  if (!access) return;
  return {
    ...access,
    intake: { ...access.intake, releaseAdmission: releaseMediaAdmission },
    expiresWithWorld: (scope, context) =>
      withHyperdrivePostgreSqlClient(connection, (client) =>
        withClientTransaction(
          client,
          { begin: "BEGIN READ ONLY", authorization: worldAuthorization(context) },
          async () => {
            const { rows } = await client.query(
              "SELECT clockgrove.media_expires_with_world($1,$2) AS expires",
              [scope.tenantId, scope.worldId],
            );
            return (rows[0] as { expires: boolean }).expires;
          },
        ),
      ),
    searchable: async (scope, context) => !!(await searchIndexFor(env, scope, context)),
    bringing: async (scope, context) => view(await policies(scope, context)),
    mode: async (scope, context) =>
      visitorPolicyOf(await policies(scope, context))?.sharedGuests ? "open" : "invited",
    prepareSend(scope, facts) {
      const index = mediaSearchIndex(env);
      const installed = facts.policies ?? [];
      return {
        view: view(installed),
        agreed: facts.notice,
        searchable:
          index?.tenant === scope.tenantId &&
          (index.world === scope.worldId || index.world === facts.town),
        mode: visitorPolicyOf(installed)?.sharedGuests ? "open" : "invited",
      };
    },
    items: (operation) =>
      withHyperdrivePostgreSqlClient(connection, (client) =>
        operation(new PostgreSqlMediaItems(client)),
      ),
    uploads: (operation) =>
      withHyperdrivePostgreSqlClient(connection, (client) =>
        operation(new PostgreSqlMediaUploads(client)),
      ),
    brought: {
      find: (authorization, asked, key) =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          deletableMedia(client, authorization, asked, key),
        ),
      begin: (authorization, asked, item) =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          beginMediaDeletion(client, authorization, asked, item),
        ),
      forget: (authorization, asked, item, own) =>
        withHyperdrivePostgreSqlClient(connection, async (client) => {
          const { brought, stored } = await withClientTransaction(
            client,
            { authorization },
            async () => {
              const forgotten = await forgetBroughtMedia(client, authorization, asked, item);
              if (own !== undefined)
                await new PostgreSqlMediaItems(client).settleHere(
                  authorization,
                  asked as RuntimeScope,
                  own,
                  "erased",
                );
              return forgotten;
            },
          );
          await deleteErasedObjects(env, client, stored, authorization);
          return brought;
        }),
    },
  };
}

/** Queued withdrawals continue even when new uploads are disabled. */
function mediaGonePorts(env: RuntimeEnvironment): MediaGonePorts | undefined {
  const connection = env.HYPERDRIVE?.connectionString;
  if (!connection) return undefined;
  const sql: MediaGonePorts["sql"] = (operation) =>
    withHyperdrivePostgreSqlClient(connection, operation);
  return {
    attached: (world, items) => playerMediaStore(sql, world, 0).attached(items),
    sql,
    forget: (world, items) =>
      sql(async (client) => {
        await deleteErasedObjects(env, client, await forgetGoneMedia(client, world, items));
      }),
    async withdraw({ tenantId, worldId }, { thing, timelineId, spaceId }) {
      const scope = decodeBrowserScope({ tenantId, worldId, timelineId, spaceId });
      const owner = ownerObject(env, env.SPACE_DO, await runtimeRouteName("space", scope));
      if (owner.withdrawGoneMedia === undefined) throw new Error("media withdrawal unavailable");
      await owner.withdrawGoneMedia(scope, thing);
    },
  };
}

/** The index that holds the things of the caller's world: its own, or the one of the town it began in. */
async function searchIndexFor(
  env: RuntimeEnvironment,
  scope: RuntimeScope,
  context: TrustedContext,
) {
  const index = mediaSearchIndex(env);
  if (index?.tenant !== scope.tenantId) return;
  if (index.world === scope.worldId) return index;
  const town = await withHyperdrivePostgreSqlClient(
    env.HYPERDRIVE?.connectionString ?? "",
    (client) =>
      withClientTransaction(client, { authorization: worldAuthorization(context) }, async () => {
        const { rows } = await client.query("SELECT clockgrove.media_search_town($1,$2) AS town", [
          scope.tenantId,
          scope.worldId,
        ]);
        return (rows[0] as { town: string | null }).town;
      }),
  );
  return town === index.world ? index : undefined;
}

async function syncMediaSearch(env: RuntimeEnvironment) {
  if (!env.MEDIA_SEARCH) return;
  const ports = mediaGonePorts(env);
  if (ports) await mediaSearchIndex(env)?.reconcile(ports.sql);
}

/** Finish queued withdrawals even when uploads are disabled. */
export async function syncWithdrawals(env: RuntimeEnvironment) {
  const ports = mediaGonePorts(env);
  return ports && resumeWithdrawals(ports);
}

/** Deletes erased artifacts too large for a row from the bucket, then records that they are gone. */
async function deleteErasedObjects(
  env: Pick<RuntimeEnvironment, "ARTIFACTS_BUCKET">,
  client: PostgreSqlClient,
  keys: readonly string[],
  authorization?: RuntimeAuthorizationContext,
): Promise<number> {
  const bucket = env.ARTIFACTS_BUCKET && workersR2Eraser(env.ARTIFACTS_BUCKET);
  const deleted = await deleteObjects(bucket, keys);
  reportObjectFailures("forgotten-media", keys.length - deleted.length);
  if (deleted.length)
    await withClientTransaction(client, authorization ? { authorization } : {}, () =>
      erasedObjectsDeleted(client, deleted),
    );
  return deleted.length;
}

function reportObjectFailures(source: "forgotten-media" | "expired-world", failed: number) {
  if (failed) console.error(JSON.stringify({ event: "artifact-deletion-failed", source, failed }));
}

/** Recovery continues even after uploads are disabled or the originating world is gone. */
export async function recoverPlayerMedia(env: RuntimeEnvironment) {
  const connection = env.HYPERDRIVE?.connectionString;
  if (!connection) return;
  const storage = playerBucket(env);
  await withHyperdrivePostgreSqlClient(connection, (client) =>
    sweepPlayerMedia((run) => run(client), storage),
  );
}

/**
 * Finishes the deletion of photos and recordings (issue 1930) without anyone coming back: what a
 * turn stored after its memory was forgotten is erased, and erased artifacts leave the bucket.
 */
export async function sweepDeletedMedia(env: RuntimeEnvironment) {
  if (!env.HYPERDRIVE?.connectionString) return undefined;
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE.connectionString, async (client) => {
    const stored = await sweepForgottenMedia(client);
    return { objects: await deleteErasedObjects(env, client, stored) };
  });
}

/** Internal requests go to the same definition store as the players' MCP calls. */
function internalGuests(env: RuntimeEnvironment, member = false, definition?: string) {
  const games = env.GUEST_DO;
  const local = (env as { LIVING_GUESTS?: { fetch(request: Request): Promise<Response> } })
    .LIVING_GUESTS;
  return local && (!member || hasMemberPlay(env))
    ? (inner: Request) => local.fetch(inner)
    : games && (definition || (env as GuestEnvironment).GUEST_DEFINITION)
      ? (inner: Request) => {
          const headers = new Headers(inner.headers);
          headers.set(ADMITTED_HEADER, "1");
          return serveVisitors(
            new Request(inner, { headers }),
            definition ? { ...env, GUEST_DEFINITION: definition } : env,
            (digest) => {
              const owner = durableObject(env, games, digest);
              if (!measuringPlay() || !owner.play)
                return { fetch: (request) => playStep("guest store", () => owner.fetch(request)) };
              return {
                async fetch(request: Request) {
                  const answer = await playStep("guest store", () => owner.play!(request));
                  includeOwnerMetrics(answer);
                  return answer.response;
                },
              };
            },
          );
        }
      : undefined;
}

/** As for play, roll back the dequeue if a destination fails. A moved owner must
 * be reached by its own name, without following the redirect to its successor. */
async function drainExpiredOwners(env: RuntimeEnvironment, client: PostgreSqlClient) {
  if (!env.WORLD_DO && !env.SPACE_DO && !env.ACTOR_AGENT_DO) return;
  const namespaces = {
    world: env.WORLD_DO,
    space: env.SPACE_DO,
    "actor-agent": env.ACTOR_AGENT_DO,
  };
  await withClientTransaction(client, {}, async () => {
    const { rows } = await client.query("SELECT * FROM clockgrove.take_expired_owners(20)");
    const destinations = rows as {
      kind: keyof typeof namespaces;
      ids: string[];
      seat: string | null;
    }[];
    const results = await Promise.allSettled(
      destinations.map(async ({ kind, ids, seat }) => {
        const route = await stableRuntimeRouteName(kind, ids);
        const owner = durableObject<{ retireExpiredWorld?(): Promise<void> }>(
          env,
          namespaces[kind],
          ownerObjectName(route, seat),
        );
        if (!owner.retireExpiredWorld) throw new Error("World owner cleanup unavailable");
        await owner.retireExpiredWorld();
      }),
    );
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        // Agent.destroy() and the other owners abort their isolate only after deleting
        // storage. That reset can reach the caller before the successful RPC reply.
        const reason: unknown = result.reason;
        const completed =
          destinations[index]!.kind === "actor-agent" ? "destroyed" : "World expired";
        if (
          reason instanceof Error &&
          "durableObjectReset" in reason &&
          reason.durableObjectReset === true &&
          reason.message === completed
        )
          continue;
        throw reason;
      }
    }
  });
}

/** Clears guest receipts and passes for expired worlds. */
async function drainExpiredPlay(env: RuntimeEnvironment, client: PostgreSqlClient): Promise<void> {
  if (!env.GUEST_DO && !internalGuests(env)) return;
  await withClientTransaction(client, {}, async () => {
    const { rows } = await client.query("SELECT * FROM clockgrove.take_expired_play(20)");
    const batches = Map.groupBy(
      rows as { digest: string; definition: string }[],
      (row) => row.definition,
    );
    for (const [definition, batch] of batches) {
      const games = internalGuests(env, false, definition);
      if (!games) throw new Error("World play store unavailable");
      const response = await games(
        new Request("https://games/internal/retire-worlds", {
          method: "POST",
          body: JSON.stringify(batch.map((row) => row.digest)),
        }),
      );
      if (response.status !== 204) throw new Error("World play cleanup failed");
    }
  });
}

/**
 * Deletes kept worlds nobody has played for as long as their operator's rule allows (issue 2164),
 * then what expired worlds alone stored in the bucket. Decision: 20 worlds a pass, as the media sweep
 * takes, so one pass holds its locks for under a second, and 100 objects, as that sweep takes; the
 * next pass takes the next ones.
 */
export async function expireKeptWorlds(env: RuntimeEnvironment) {
  if (!env.HYPERDRIVE?.connectionString) return undefined;
  const result = await withHyperdrivePostgreSqlClient(
    env.HYPERDRIVE.connectionString,
    async (client) => {
      const worlds = await expireIdleWorlds(client, 20);
      const bucket = env.ARTIFACTS_BUCKET && workersR2Eraser(env.ARTIFACTS_BUCKET);
      const objects = await deleteExpiredObjects(
        client,
        runtimeConnection(env, "dedicated"),
        bucket,
        100,
        (failed) => reportObjectFailures("expired-world", failed),
      );
      await drainExpiredPlay(env, client);
      await drainExpiredOwners(env, client);
      return { worlds, objects };
    },
  );

  return result;
}

/** Include policy and player reads in the same deadline as the provider. */
function speechReferral(
  env: RuntimeEnvironment,
): NonNullable<RuntimeOwnerBindings["speechReferral"]> {
  const policy = crisisReferralPolicy(env.CRISIS_REFERRAL_CONFIG);
  return async (scope, context, commandId, message, prepared) => {
    const { principalId, personaId } = context;
    if (!policy || !personaId || !worldModelGateway(env).key) return;
    const account = runtimeConnection(env);
    const speaker = { principalId, personaId };
    const decider = privateDecision(
      personalDetailsDecider(
        env,
        policy,
        scope,
        speaker,
        account,
        undefined,
        (write) => afterAnswer(write),
        "speech-crisis-referral",
      ),
      account,
      scope,
      speaker,
      prepared?.players,
    );
    if (!decider) return;
    let referral: { text: string; resource: string } | undefined;
    let finished = false;
    const result = await judgeCrisisReferral({
      policy,
      message,
      sessionId: "visitor",
      messageId: commandId,
      decider: {
        pick: (request) =>
          outsidePlaySession(async () => {
            const world =
              prepared?.world() ??
              (await withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
                owner.personalDetailsWorld(worldAuthorization(context), scope),
              ));
            if (!world.crisis || world.branch || finished)
              throw new Error("speech judge unavailable");
            const { text, resource } = world.crisis;
            referral = { text, resource };
            return decider.pick(request);
          }),
      },
    });
    finished = true;
    waitUntil(
      Promise.resolve().then(() =>
        analyticsEngineMetrics(env.METRICS).record({
          name: "crisis_referrals",
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          label: result.outcome,
          value: 1,
        }),
      ),
    );
    return result.outcome === "referred" ? referral : undefined;
  };
}

/** A shared world's door: the space and admission are the calling member's. */
const sharedPersonalDetailsPort = (env: RuntimeEnvironment) =>
  personalDetailsPort<TrustedContext>(
    env,
    (scope, context) =>
      withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
        owner.personalDetailsWorld(worldAuthorization(context), scope),
      ),
    (_scope, context) => worldAuthorization(context),
  );

export { outsidePlaySession };

/** Open an independent Hyperdrive connection for each database operation. */
export function runtimeConnection(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  lifetime?: "dedicated",
): ConsolidationConnection {
  return (operation) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation, lifetime);
}

export {
  ActorAgentDO,
  AgentJobWorkflow,
  AuthoringWorkflow,
  ConsolidationWorkflow,
  IngestionWorkflow,
  SpaceDO,
  TransferRecoveryWorkflow,
  WorldCatchUpWorkflow,
  WorldDO,
  WorldPackUpgradeWorkflow,
  WorldProvisioningWorkflow,
  WorldReadinessWorkflow,
} from "./cloudflare-adapters.js";

export interface DurableObjectNamespace<T> {
  idFromName(name: string): { readonly name?: string; toString(): string };
  get(
    id: ReturnType<DurableObjectNamespace<T>["idFromName"]>,
    options?: { readonly locationHint: string | undefined },
  ): T;
}

/**
 * The named Durable Object. A new one is created as near the database as `OWNER_CREATION` can bring
 * it; an existing one stays where it was first created (`ownerObject` follows one that was replaced).
 * `creation` is for the qualification that compares both ways.
 */
export function durableObject<T>(
  env: OwnerCreationEnvironment,
  namespace: DurableObjectNamespace<T>,
  name: string,
  creation: string | undefined = env.OWNER_CREATION,
): T {
  const locationHint = ownerLocationHint({
    DURABLE_OBJECT_LOCATION_HINT: env.DURABLE_OBJECT_LOCATION_HINT,
    OWNER_CREATION: creation,
  });
  return countedStub(
    namespace.get(
      namespace.idFromName(name),
      locationHint === undefined ? undefined : { locationHint },
    ),
  );
}

/** One owner created `worker` or `hint`, or the `caller` itself: the Worker that creates them. */
const OWNER_PLACEMENT_PROBE =
  /^\/v1\/runtime\/qualification\/owner-placement\/(worker|hint|caller)$/u;

/** The owner of a world's route, whichever object that is now (`runtimeRouteName`). */
export function ownerObject<T extends object>(
  env: OwnerCreationEnvironment,
  namespace: DurableObjectNamespace<T>,
  route: string,
): T {
  if ("SPACE_DO" in env && env.SPACE_DO === namespace) countPlay("placeVisits");
  return movableOwner((name) => durableObject(env, namespace, name), route);
}

/** The owners this isolate has had created, or found there. */
const presentOwners = new Set<string>();
/** Decision: far more places than one isolate serves at once; the set is then started again. */
const MAX_PRESENT_OWNERS = 1000;

/**
 * Creates the owner of a scope's place from here, the Worker beside the database, before a call that
 * reaches it through another owner: an actor asks for its place's, and may run elsewhere or not know
 * yet how far it is. Once for each isolate and place, and only where `OWNER_CREATION` counts on the
 * caller. A failure is left to the call itself, which meets it again.
 */
async function createOwnersHere(
  env: OwnerCreationEnvironment & Pick<RuntimeEnvironment, "SPACE_DO">,
  scope: RuntimeScope,
): Promise<void> {
  if (env.DURABLE_OBJECT_LOCATION_HINT === undefined || ownerLocationHint(env) !== undefined)
    return;
  const route = await runtimeRouteName("space", scope);
  if (presentOwners.has(route)) return;
  try {
    await durableObject<Partial<Pick<SpaceDO, "present">>>(env, env.SPACE_DO, route).present?.();
  } catch {
    return;
  }
  if (presentOwners.size >= MAX_PRESENT_OWNERS) presentOwners.clear();
  presentOwners.add(route);
}
export interface QueueBinding {
  sendBatch?(messages: readonly { readonly body: unknown }[]): Promise<void>;
  send(body: unknown): Promise<void>;
}
interface BatchQueueBinding extends QueueBinding {
  sendBatch(messages: readonly { readonly body: unknown }[]): Promise<void>;
}
// Miniflare exposes the durable step output while an event waiter remains running.
function localWorkflowCheckpoint(status: object, expected: string) {
  if (!("__LOCAL_DEV_STEP_OUTPUTS" in status)) return false;
  const outputs = status.__LOCAL_DEV_STEP_OUTPUTS;
  return Array.isArray(outputs) && outputs.length === 1 && outputs[0] === expected;
}

export interface WorkflowBinding {
  create(input: { readonly id: string; readonly params: WorkflowShellInput }): Promise<unknown>;
}
export interface AuthoringWorkflowBinding {
  createBatch(
    inputs: readonly { id: string; params: AuthoringWorkflowRequest }[],
  ): Promise<readonly unknown[]>;
  get(id: string): Promise<{
    status(): Promise<{ status: string }>;
    sendEvent(event: { type: "resume"; payload: string }): Promise<void>;
  }>;
}

/** A resume can signal only the instance already created for this tenant and run. */
async function dispatchAuthoringWorkflow(
  binding: AuthoringWorkflowBinding | WorkflowBinding,
  request: AuthoringWorkflowRequest,
  mode: "start" | "resume" | "archive",
  release: boolean,
) {
  if (!("get" in binding)) throw new Error("authoring delivery unavailable");
  const id = await stableWorkflowInstanceId(
    "AuthoringWorkflow",
    decodeOpaqueId(JSON.stringify([request.tenantId, request.applicationRunId]), "RunId"),
  );
  if (mode === "start") await binding.createBatch([{ id, params: request }]);
  const instance = await binding.get(id);
  const { status } = await instance.status();
  if (mode === "resume" && release && (status === "waiting" || status === "running"))
    await instance.sendEvent({ type: "resume", payload: request.applicationRunId });
  return status;
}

export interface IngestionWorkflowParams extends IngestionWorkflowEnvelope {
  readonly traceId: string;
}

export interface IngestionWorkflowBinding {
  createBatch(
    inputs: readonly { readonly id: string; readonly params: IngestionWorkflowParams }[],
  ): Promise<readonly unknown[]>;
  get(id: string): Promise<LifecycleWorkflowInstance>;
}

/**
 * Starts the request's Workflow, or restarts it when its instance already ended: errored, terminated
 * or complete, whatever the request's state. Callers ask for open requests (the ingestion route, the
 * stalled-request sweep) and also for `available`, `failed` and ended ones (the deletion route on
 * every order and its repeats, the due-end sweep of `reconcileOpenIngestion`), whose run settles the
 * end that is due; so never restrict a restart to open requests. A run in progress is left alone.
 * `createBatch` skips an ID that already exists.
 */
export async function startIngestionWorkflow(
  binding: IngestionWorkflowBinding,
  envelope: IngestionWorkflowEnvelope,
): Promise<string> {
  const id = await ingestionWorkflowInstanceId(envelope.tenantId, envelope.requestId);
  const traceId = currentTrace()?.traceId ?? freshTraceId();
  await binding.createBatch([{ id, params: { ...envelope, traceId } }]);
  const instance = await binding.get(id);
  const execution = await instance.status();
  // One that only waits to try refused model work again must still answer a deletion now.
  if (["errored", "terminated", "complete", "waiting"].includes(execution.status))
    await instance.restart();
  return id;
}

/** The scheduled sweep: restarts the Workflow of each request no step has moved for 15 minutes. */
export async function reconcileOpenIngestion(env: RuntimeEnvironment) {
  const open = await withHyperdrivePostgreSqlClient(
    env.HYPERDRIVE?.connectionString ?? "",
    (client) => new PostgreSqlIngestionStore(client).openRequests(PROVISIONING_RECONCILE_LIMIT),
  );
  const counts = { reconciled: 0, caseFailures: 0 };
  const logger = runtimeLogger(env);
  for (const envelope of open) {
    try {
      await startIngestionWorkflow(env.INGESTION_WORKFLOW, envelope);
      counts.reconciled += 1;
    } catch (error) {
      counts.caseFailures += 1;
      logWorkflowReconcileFailure(
        logger,
        "ingestion_reconcile_failed",
        {
          tenantId: envelope.tenantId,
          worldId: envelope.worldId,
          timelineId: envelope.timelineId,
          spaceId: envelope.spaceId,
        },
        queueFailureClass(error),
      );
    }
  }
  return counts;
}
export interface LifecycleWorkflowInstance {
  status(): Promise<{
    readonly status: string;
    readonly output?: unknown;
    readonly error?: { readonly name: string; readonly message: string };
  }>;
  terminate(): Promise<void>;
  restart(): Promise<void>;
}
export interface LifecycleWorkflowBinding {
  create(input: {
    readonly id: string;
    readonly params: LifecycleWorkflowEnvelope;
  }): Promise<unknown>;
  createBatch(
    inputs: readonly { readonly id: string; readonly params: LifecycleWorkflowEnvelope }[],
  ): Promise<readonly unknown[]>;
  get(id: string): Promise<LifecycleWorkflowInstance>;
}
export interface CatchUpWorkflowBinding {
  createBatch(
    inputs: readonly { readonly id: string; readonly params: CatchUpWorkflowEnvelope }[],
  ): Promise<readonly unknown[]>;
  get(id: string): Promise<LifecycleWorkflowInstance>;
}

/** Recover accepted canonical work even when native execution history has disappeared or exhausted. */
export async function reconcileWorldCatchUp(
  env: RuntimeEnvironment,
  input: unknown,
  ownerGeneration?: bigint,
) {
  const envelope = decodeCatchUpWorkflowEnvelope(input);
  const canonical = await withLifecycleWorkflowClient(env, (client) =>
    new PostgreSqlCatchUpWorkflowStore(client).read(envelope),
  );
  if (canonical === undefined) return { disposition: "not-needed" } as const;
  const binding = env.WORLD_CATCH_UP_WORKFLOW;
  if (binding === undefined) throw new Error("world catch-up Workflow required");
  let replacement: boolean;
  if (ownerGeneration === undefined) {
    const name = await runtimeRouteName("space", envelope);
    const owner = ownerObject(env, env.SPACE_DO, name);
    if (owner.prepareCatchUp === undefined) throw new Error("physical catch-up owner required");
    const prepared = await owner.prepareCatchUp(envelope);
    if (prepared.disposition === "superseded") return { disposition: "not-needed" } as const;
    replacement = prepared.replacement;
  } else {
    replacement = canonical.ownerGeneration !== ownerGeneration;
  }
  const id = await stableWorkflowInstanceId("WorldCatchUpWorkflow", envelope.applicationRunId);
  await binding.createBatch([{ id, params: envelope }]);
  const instance = await binding.get(id);
  const execution = await instance.status();
  // A completed native run with an open canonical operation also needs reconstruction.
  if (replacement || ["errored", "terminated", "complete"].includes(execution.status))
    await instance.restart();
  return { disposition: "scheduled", instanceId: id } as const;
}

/** Same finite page as provisioning; a failing candidate cannot strand its neighbours. */
export async function reconcileOpenWorldCatchUp(env: RuntimeEnvironment) {
  const open = await withLifecycleWorkflowClient(env, (client) =>
    new PostgreSqlCatchUpWorkflowStore(client).openCases(PROVISIONING_RECONCILE_LIMIT),
  );
  const counts = { reconciled: 0, caseFailures: 0 };
  const logger = runtimeLogger(env);
  for (const envelope of open) {
    try {
      await reconcileWorldCatchUp(env, envelope);
      counts.reconciled += 1;
    } catch (error) {
      counts.caseFailures += 1;
      logWorkflowReconcileFailure(
        logger,
        "world_catch_up_reconcile_failed",
        {
          tenantId: envelope.tenantId,
          worldId: envelope.worldId,
          timelineId: envelope.timelineId,
          spaceId: envelope.spaceId,
          runId: envelope.applicationRunId,
        },
        queueFailureClass(error),
      );
    }
  }
  return counts;
}

export interface HyperdriveBinding {
  readonly connectionString: string;
}

/**
 * The Workers R2 binding methods the artifact store uses. R2 checks the `sha256` option against the
 * received bytes and refuses a mismatched put (https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#r2putoptions).
 */
export interface R2BucketBinding {
  put(
    key: string,
    value: Uint8Array,
    options: { readonly sha256: string; readonly httpMetadata: { readonly contentType: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(key: string): Promise<void>;
}

/**
 * Only `put` and `get` reach the store: it can neither list nor delete objects. Only the ingestion
 * Workflow's store also gets `workersR2Eraser`, to erase a tombstoned source (0103).
 */
export function workersR2Eraser(binding: R2BucketBinding): R2ObjectEraser {
  return { delete: (key) => binding.delete(key) };
}

export function workersR2Bucket(binding: R2BucketBinding): R2BucketLike {
  return {
    put: (key, value, options) => binding.put(key, value, options),
    get: (key) => binding.get(key),
  };
}

/**
 * The artifact store over this invocation's connection, spilling to the environment's artifacts
 * bucket. No keyring is bound, so every class but `public_scene` fails closed
 * (`ArtifactKeyUnavailableError`) instead of being stored unencrypted. Artifact sizes, integrity
 * failures and RLS refusals go to `METRICS`.
 */
export function composeArtifactStore(
  env: Pick<RuntimeEnvironment, "ARTIFACTS_BUCKET" | "METRICS">,
  client: PostgreSqlClient,
): PostgreSqlArtifactStore {
  const bucket = env.ARTIFACTS_BUCKET;
  return new PostgreSqlArtifactStore(client, {
    metrics: analyticsEngineMetrics(env.METRICS),
    ...(bucket === undefined ? {} : { bucket: workersR2Bucket(bucket) }),
  });
}

/** Preload public snapshot blobs before taking physical locks; locked reads still recheck metadata/RLS. */
export function previewArtifactStores(
  env: Pick<RuntimeEnvironment, "ARTIFACTS_BUCKET" | "METRICS">,
) {
  const source = env.ARTIFACTS_BUCKET ? workersR2Bucket(env.ARTIFACTS_BUCKET) : undefined;
  const blobs = new Map<string, ArrayBuffer | null>();
  return (client: PostgreSqlClient, locked = false) =>
    new PostgreSqlArtifactStore(client, {
      metrics: analyticsEngineMetrics(env.METRICS),
      ...(source
        ? {
            bucket: {
              put: async () => {
                throw new Error("preview rule replay cannot write artifacts");
              },
              get: async (key: string) => {
                if (!blobs.has(key)) {
                  if (locked) throw new Error("preview snapshot changed after preloading");
                  const object = await source.get(key);
                  blobs.set(key, object ? await object.arrayBuffer() : null);
                }
                const bytes = blobs.get(key);
                return bytes ? { arrayBuffer: async () => bytes.slice(0) } : null;
              },
            },
          }
        : {}),
    });
}

function composeBranchTimelines(
  env: Pick<RuntimeEnvironment, "ARTIFACTS_BUCKET" | "METRICS">,
  client: PostgreSqlClient,
) {
  return new PostgreSqlBranchTimelines(client, {
    artifacts: composeArtifactStore(env, client),
    decodeResource,
  });
}

export function composeWorldOwnerReader(
  env: Pick<RuntimeEnvironment, "ARTIFACTS_BUCKET" | "METRICS" | "ARTIFACT_KEYRING">,
  client: PostgreSqlClient,
) {
  return new PostgreSqlWorldOwnerReader(
    client,
    composeBranchTimelines(env, client),
    composeArtifactStore(env, client),
    artifactKeys(env),
  );
}

function composeCanonicalState(
  env: Pick<RuntimeEnvironment, "ARTIFACTS_BUCKET" | "METRICS">,
  client: PostgreSqlClient,
) {
  return new PostgreSqlCanonicalRuntimeStateSource(client, composeBranchTimelines(env, client));
}

const keyrings = new Map<string, Promise<WebCryptoKeyring>>();

/** The keyring of `ARTIFACT_KEYRING`, read once per isolate and secret value. */
function keyringOf(secret: string): Promise<WebCryptoKeyring> {
  let keyring = keyrings.get(secret);
  if (keyring === undefined) {
    keyring = WebCryptoKeyring.fromJson(secret);
    keyrings.set(secret, keyring);
  }
  return keyring;
}

const artifactKeys = ({ ARTIFACT_KEYRING }: Pick<RuntimeEnvironment, "ARTIFACT_KEYRING">) =>
  ARTIFACT_KEYRING === undefined ? undefined : () => keyringOf(ARTIFACT_KEYRING);

/** What seals the addresses storytellers register for news; without a keyring none can. */
export const newsKeys = artifactKeys;

function playerJournalAccess(env: RuntimeEnvironment, authorize?: () => Promise<TrustedContext>) {
  const secret = env.ARTIFACT_KEYRING;
  return secret && authorize
    ? async () => ({
        authorization: worldAuthorization(await authorize()),
        keys: await keyringOf(secret),
      })
    : undefined;
}

/** The same encrypted private store used by conversations and deterministic policy evidence. */
export async function composePrivateArtifactStore(
  env: Pick<RuntimeEnvironment, "ARTIFACT_KEYRING" | "ARTIFACTS_BUCKET" | "METRICS">,
  client: PostgreSqlClient,
): Promise<PostgreSqlArtifactStore> {
  const secret = env.ARTIFACT_KEYRING;
  if (secret === undefined) throw new Error("private artifact keyring unavailable");
  const bucket = env.ARTIFACTS_BUCKET;
  return new PostgreSqlArtifactStore(client, {
    keyring: await keyringOf(secret),
    metrics: analyticsEngineMetrics(env.METRICS),
    ...(bucket === undefined ? {} : { bucket: workersR2Bucket(bucket) }),
  });
}

/**
 * Private conversations over this invocation's connection. Their text is stored as `conversation`
 * artifacts sealed under the environment's keyring, imported once per isolate and secret value.
 */
export function composeConversations(
  env: Pick<
    RuntimeEnvironment,
    | "USAGE_WEBHOOK_SECRET"
    | "ARTIFACT_KEYRING"
    | "ARTIFACTS_BUCKET"
    | "METRICS"
    | "HYPERDRIVE"
    | "CONVERSATION_MESSAGE_LIMIT"
    | ModelGatewayBinding
    | "RUNTIME_SIGNING_SECRET"
  >,
  model?: string,
  contextTokenBudget?: number,
  historyWindow?: number,
  modelBindings: Pick<RuntimeEnvironment, ModelGatewayBinding | "RUNTIME_SIGNING_SECRET"> = env,
  pairedFixture?: { readonly providerBindingPresent: boolean },
  selectionAdmission?: MemorySelectionAdmission,
): ConversationStores | undefined {
  const secret = env.ARTIFACT_KEYRING;
  if (secret === undefined) return undefined;
  return async (operation) => {
    return withHyperdrivePostgreSqlClient(
      env.HYPERDRIVE?.connectionString ?? "",
      async (client) => {
        const artifacts = await composePrivateArtifactStore(env, client);
        return operation(
          new PostgreSqlConversationStore(
            client,
            artifacts,
            undefined,
            model,
            contextTokenBudget,
            historyWindow,
            conversationMessageLimit(env.CONVERSATION_MESSAGE_LIMIT),
            pairedFixture || !worldModelGateway(modelBindings).key
              ? undefined
              : async (text, signal, principal, players = [], scope) => {
                  // The turn's principal is the cause: the vendor sees its safety identifier.
                  const safetyIdentifier =
                    principal === undefined
                      ? undefined
                      : await principalSafetyIdentifier(
                          modelBindings.RUNTIME_SIGNING_SECRET,
                          principal.tenantId,
                          principal.principalId,
                        );
                  return memoryEmbeddingRoute(
                    { ...env, ...modelBindings },
                    undefined,
                    undefined,
                    scope,
                  ).embed({
                    text: modelPlayers(players).mask(text),
                    signal,
                    ...(safetyIdentifier === undefined ? {} : { safetyIdentifier }),
                  });
                },
            pairedFixture?.providerBindingPresent,
            now,
            true,
            pairedFixture || !selectionAdmission
              ? undefined
              : memorySelector(modelBindings, selectionAdmission, (operation) =>
                  withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation),
                ),
            pairedFixture || !selectionAdmission
              ? undefined
              : stanceReader(modelBindings, selectionAdmission, (operation) =>
                  withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation),
                ),
            (operation) =>
              withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation, {
                readOnly: true,
                timeoutMs: WORLD_COMMAND_TIMEOUTS.statementTimeoutMs,
              }),
          ),
        );
      },
    );
  };
}

function talkContextKey(participant: ConversationSessionParticipant): string {
  return JSON.stringify([participant.principalId, participant.personaId]);
}

/** Concurrent turns on one actor must use only their own speaker's authority. */
export class TalkContexts {
  readonly #contexts = new Map<string, TrustedContext>();

  set(participant: ConversationSessionParticipant, context: TrustedContext): void {
    this.#contexts.set(talkContextKey(participant), context);
  }

  get(participant: ConversationSessionParticipant): TrustedContext | undefined {
    const context = this.#contexts.get(talkContextKey(participant));
    return context?.principalId === participant.principalId &&
      context.personaId === participant.personaId
      ? context
      : undefined;
  }
}

/**
 * What the actor perceives (issue 354): the entities of the member's authorized public scene the
 * actor itself perceives, ordered for the turn's message, read over this invocation's connection.
 */
export async function perceiveScene(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  scope: BrowserScope,
  context: TrustedContext,
  focus?: PerceptionFocus,
  refer?: SceneReferrer,
): Promise<ActorScene> {
  const { scene, state, visit, policy, redactions, visitors, environment } =
    await withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", async (client) => {
      const reader = new PostgreSqlWorldOwnerReader(client);
      const { scene, stored, authorization, visitors, environment } =
        await new PostgreSqlLivingSceneReader(reader).observeCanonical(scope, context);
      // Only a world with plots, with amounts of its own or with things that are someone's pays for
      // this read: the actor is told of the plots it tends, of amounts in their units, and of whose
      // things are, which the pack may say where another could harm them: in a world of many places
      // that other may be in any of them.
      const policy =
        focus?.actorId !== undefined &&
        (stored.document.state.plots !== undefined ||
          stored.document.state.place !== undefined ||
          visitorsOf(stored.document.state).shared() ||
          stored.document.state.entities.some(
            ({ resource, ownership }) =>
              ownership !== undefined || (resource !== undefined && !isBuiltInKind(resource.kind)),
          ))
          ? await scenePolicy(reader, authorization, scope)
          : undefined;
      const { worldMembershipId, personaId } = context;
      const { principalId } = context;
      const body =
        worldMembershipId && personaId
          ? visitorsOf(stored.document.state).body({ principalId, worldMembershipId, personaId })
          : undefined;
      const visit =
        focus?.actorId &&
        worldMembershipId &&
        personaId &&
        body &&
        context.grants.includes(decodeOpaqueId("runtime:world-command", "GrantRef"))
          ? await visitorWitnessed(
              client,
              worldAuthorization(context),
              { ...scope, partitionId: stored.partitionId, worldMembershipId, personaId },
              body,
              stored.coveredHeadSequence,
              focus.actorId,
            ).catch((error: unknown) => {
              if (error instanceof AuthorizationRefusedError) return null;
              throw error;
            })
          : null;
      const redactions =
        focus?.actorId && stored.document.state.place
          ? await withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, () =>
              playerMentions(client, scope),
            )
          : undefined;
      return {
        scene,
        state: stored.document.state,
        visit,
        policy,
        redactions,
        visitors,
        environment,
      };
    });
  // After the connection is released: the reference decision never holds one across a model call.
  const seen = {
    ...focus,
    ...(visitors && { visitors }),
    ...(environment && { environment }),
    ...(redactions && { redactions }),
    ...(policy !== undefined && { policy }),
  };
  return describeReferredScene(scene, state, seen, visit, refer);
}

/**
 * What the actor perceives, as a list (issue 322): the entities of the member's authorized scene and
 * the anchor-graph routes of the spatial frames that scene includes. Nothing else is read out.
 */
export function perceiveListing(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  scope: BrowserScope,
  context: TrustedContext,
  actorId?: string,
): Promise<PerceptionListing> {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", async (client) => {
    const { scene, stored } = await new PostgreSqlLivingSceneReader(
      new PostgreSqlWorldOwnerReader(client),
    ).observeCanonical(scope, context);
    // As the scene's `routes`: a route shows only in a frame the authorized scene projects, at its version.
    const frames = new Set(scene.frames.map((frame) => `${frame.frameId}@${frame.version}`));
    return {
      revision: scene.revision,
      // Relevance order (issue 364), so the caller's bound never cuts what the actor is involved with.
      entities: rankedEntities(
        scene.entities,
        stored.document.state,
        actorId === undefined ? {} : { actorId },
      ).map((entity) => ({
        objectId: String(entity.objectId),
        label: entity.presentation.label,
        archetypeId: entity.archetypeId,
      })),
      routes: (stored.document.state.anchorGraphs ?? [])
        .filter((graph) => frames.has(`${graph.frameId}@${graph.frameVersion}`))
        .flatMap((graph) =>
          graph.edges.map((edge) => ({
            graphId: graph.graphId,
            from: String(edge.from),
            to: String(edge.to),
          })),
        ),
    };
  });
}

export interface PerceptionListing {
  readonly revision: string;
  readonly entities: readonly {
    readonly objectId: string;
    readonly label: string;
    readonly archetypeId: string;
  }[];
  readonly routes: readonly {
    readonly graphId: string;
    readonly from: string;
    readonly to: string;
  }[];
}

/** The actor's newest recorded self capability results in its session (issue 322). */
export function readSelfResults(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  authorization: RuntimeAuthorizationContext,
  sessionId: string,
): Promise<readonly SelfCapabilityResult[]> {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    sessionSelfResults(client, authorization, sessionId, [...SELF_CAPABILITIES]),
  );
}

/** `ActorProcess` state over this invocation's connection (migration 0038). */
export function withActorProcesses<T>(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  operation: (processes: PostgreSqlActorProcesses) => Promise<T>,
): Promise<T> {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    operation(new PostgreSqlActorProcesses(client)),
  );
}

/** Proactive activation metadata over canonical PostgreSQL, never local owner storage. */
export function withActivations<T>(
  env: Pick<
    RuntimeEnvironment,
    "HYPERDRIVE" | "CONVERSATION_MESSAGE_LIMIT" | "ACTIVATION_EVENT_PAGE"
  >,
  operation: (activations: PostgreSqlActivations) => Promise<T>,
): Promise<T> {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    operation(
      new PostgreSqlActivations(
        client,
        conversationMessageLimit(env.CONVERSATION_MESSAGE_LIMIT),
        now,
        activationEventPage(env.ACTIVATION_EVENT_PAGE),
      ),
    ),
  );
}

export function withGovernedDelivery<T>(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  operation: (delivery: PostgreSqlGovernedDelivery) => Promise<T>,
): Promise<T> {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    operation(new PostgreSqlGovernedDelivery(client, nowDate)),
  );
}

export function composeActivationOwners(
  env: Pick<
    RuntimeEnvironment,
    "ACTOR_AGENT_DO" | "WORLD_DO" | "SPACE_DO" | "DURABLE_OBJECT_LOCATION_HINT" | "OWNER_CREATION"
  >,
): ActivationOwners {
  const owner = async (scope: BrowserScope, actorId: string) => {
    await createOwnersHere(env, scope);
    return ownerObject(
      env,
      env.ACTOR_AGENT_DO,
      await runtimeRouteName("actor-agent", scope, decodeOpaqueId(actorId, "SubjectId")),
    );
  };
  return {
    moderationReport: async (scope, context, participant, actorId) =>
      (await owner(scope, actorId)).moderationShadowReport(scope, context, participant, actorId),
    triageReport: async (scope, context, participant, actorId) =>
      (await owner(scope, actorId)).wakeTriageReport(scope, context, participant, actorId),
    configure: async (scope, context, participant, actorId, configuration, policy) =>
      (await owner(scope, actorId)).configureActivation(
        scope,
        context,
        participant,
        actorId,
        configuration,
        policy,
      ),
    wake: async (scope, context, participant, actorId, wake) =>
      (await owner(scope, actorId)).wakeActivation(
        scope,
        context,
        participant,
        actorId,
        wake,
        currentTrace()?.traceId,
        currentTrace()?.spanId,
      ),
    inspect: async (scope, context, participant, actorId) =>
      (await owner(scope, actorId)).inspectActivations(scope, context, participant, actorId),
  };
}

/** Talk turns run in the session actor's `ActorAgentDO`, over Workers RPC. */
export function composeTurnOwners(
  env: Pick<
    RuntimeEnvironment,
    "ACTOR_AGENT_DO" | "WORLD_DO" | "SPACE_DO" | "DURABLE_OBJECT_LOCATION_HINT" | "OWNER_CREATION"
  >,
): TurnOwners {
  const owner = async (scope: BrowserScope, actorId: string) => {
    await createOwnersHere(env, scope);
    return ownerObject(
      env,
      env.ACTOR_AGENT_DO,
      await runtimeRouteName("actor-agent", scope, decodeOpaqueId(actorId, "SubjectId")),
    );
  };
  return {
    loadTalk: async (participant, input) => {
      const result = await (await owner(input.scope, input.actorId)).loadTalk(participant, input);
      includeOwnerMetrics(result);
      if ("error" in result) throw new ConversationRefusedError(result.error);
      return result.loaded;
    },
    talk: async (actorId, participant, context, request) => {
      const actor = await owner(request.scope, actorId);
      const args = [
        request.scope,
        context,
        participant,
        actorId,
        request,
        currentTrace()?.traceId,
        currentTrace()?.spanId,
      ] satisfies Parameters<ActorAgentDO["talk"]>;
      if (!collectingPlayMetrics() || !actor.playTalk) return actor.talk(...args);
      const progress = actorModelProgress();
      const result = await actor.playTalk(...args, progress.update);
      progress.finish();
      includeOwnerMetrics(result);
      return new Response(result.frame ?? "").body!;
    },
    status: async (actorId, participant, context, request) =>
      (await owner(request.scope, actorId)).turnStatus(
        request.scope,
        context,
        participant,
        actorId,
        request,
        currentTrace()?.traceId,
        currentTrace()?.spanId,
      ),
    cancel: async (actorId, participant, context, request) =>
      (await owner(request.scope, actorId)).cancelTurn(
        request.scope,
        context,
        participant,
        actorId,
        request,
        currentTrace()?.traceId,
        currentTrace()?.spanId,
      ),
  };
}

function runtimeMembership<T>(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  operation: Parameters<typeof withHyperdrivePostgreSqlClient<T>>[1],
) {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation).catch(
    () => {
      throw new AuthenticationRefusedError("authentication refused");
    },
  );
}

function physicalReadWorld(env: RuntimeEnvironment): RuntimeAuthenticationDependencies["world"] {
  return {
    resolveWorld: (principal, scope, metadata) =>
      runtimeMembership(env, (client) =>
        new PostgreSqlWorldAuthorizationReader(client).resolvePhysicalWorld(
          principal,
          scope,
          "read",
          metadata,
        ),
      ),
  };
}

/** The world debugger's journal window and replay (0080); replay reads snapshots and the birth. */
export function composeJournalInspector(
  env: RuntimeEnvironment,
): RuntimeOwnerBindings["journalPages"] {
  const inspector = <T>(operation: (inspector: PostgreSqlJournalInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(
        new PostgreSqlJournalInspector(
          client,
          journalReplayPorts(client, {
            artifacts: composeArtifactStore(env, client),
            birth: new PostgreSqlWorldProvisioningStore(client),
            decodeResource,
          }),
          new PostgreSqlRuntimeStateReader(client, composeBranchTimelines(env, client)),
          composeBranchTimelines(env, client),
          physicalReadWorld(env),
        ),
      ),
    );
  return {
    inspect: (input, context) => inspector((journal) => journal.inspect(input, context)),
    deny: (input, principalId, denial, correlationId) =>
      inspector((journal) => journal.deny(input, principalId, denial, correlationId)),
  };
}

/** The world graph's bounded traversal (0100); reads only the graph and the events it cites. */
export function composeGraphInspector(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
): RuntimeOwnerBindings["graphTraversal"] {
  const inspector = <T>(operation: (inspector: PostgreSqlGraphInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(new PostgreSqlGraphInspector(client)),
    );
  return {
    inspect: (input, context) => inspector((graph) => graph.inspect(input, context)),
    deny: (input, principalId, denial, correlationId) =>
      inspector((graph) => graph.deny(input, principalId, denial, correlationId)),
  };
}

/** Usage events by player and time window (0076); needs no artifact store. */
export function composeUsageInspector(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
): RuntimeOwnerBindings["usage"] {
  const inspector = <T>(operation: (inspector: PostgreSqlUsageInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(new PostgreSqlUsageInspector(client)),
    );
  return {
    inspect: (input, context) => inspector((usage) => usage.query(input, context)),
    deny: (input, principalId, denial, correlationId) =>
      inspector((usage) => usage.deny(input, principalId, denial, correlationId)),
  };
}

/** Registers usage callbacks. Live targets require the deployment signer; preview targets use the local fixture. */
export function composeUsageWebhooks(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE" | "USAGE_WEBHOOK_SECRET">,
): RuntimeOwnerBindings["usageWebhooks"] {
  if (!env.HYPERDRIVE?.connectionString) return undefined;
  const secret = () => env.USAGE_WEBHOOK_SECRET;
  const inspector = <T>(operation: (inspector: PostgreSqlUsageInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(new PostgreSqlUsageInspector(client)),
    );
  return {
    inspect: (input, context) => inspector((usage) => usage.register(input, context, secret)),
    deny: (input, principalId, denial, correlationId) =>
      inspector((usage) => usage.deny(input, principalId, denial, correlationId)),
  };
}

/** Sets usage budgets (0084); they send nothing outside, so they need no secret. */
export function composeUsageBudgets(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
): RuntimeOwnerBindings["usageBudgets"] {
  const inspector = <T>(operation: (inspector: PostgreSqlUsageInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(new PostgreSqlUsageInspector(client)),
    );
  return {
    inspect: (input, context) => inspector((usage) => usage.setBudget(input, context)),
    deny: (input, principalId, denial, correlationId) =>
      inspector((usage) => usage.deny(input, principalId, denial, correlationId)),
  };
}

/** Sets world modes (0085); they send nothing outside, so they need no secret. */
export function composeWorldModes(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
): RuntimeOwnerBindings["worldModes"] {
  const inspector = <T>(operation: (inspector: PostgreSqlUsageInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(new PostgreSqlUsageInspector(client)),
    );
  return {
    inspect: (input, context) => inspector((usage) => usage.setMode(input, context)),
    deny: (input, principalId, denial, correlationId) =>
      inspector((usage) => usage.deny(input, principalId, denial, correlationId)),
  };
}

/**
 * Ingestion requests (#544) under the conversations' keyring, which seals the stored source, and the
 * artifact bucket, which holds a sealed source over the inline limit (128 KiB). Absent without
 * either, so the route fails closed as `inspector_unavailable` rather than accepting a source its
 * store step cannot keep.
 */
export function composeIngestion(
  env: Pick<
    RuntimeEnvironment,
    "ARTIFACT_KEYRING" | "ARTIFACTS_BUCKET" | "METRICS" | "HYPERDRIVE" | "INGESTION_WORKFLOW"
  >,
): RuntimeOwnerBindings["ingestion"] {
  if (env.ARTIFACT_KEYRING === undefined || env.ARTIFACTS_BUCKET === undefined) return undefined;
  return ingestionPort(ingestionOptions(env));
}

/** A requester's deletion of its source (#544): absent exactly when the request route is. */
export function composeIngestionDeletion(
  env: Pick<
    RuntimeEnvironment,
    "ARTIFACT_KEYRING" | "ARTIFACTS_BUCKET" | "METRICS" | "HYPERDRIVE" | "INGESTION_WORKFLOW"
  >,
): RuntimeOwnerBindings["ingestionDeletion"] {
  if (env.ARTIFACT_KEYRING === undefined || env.ARTIFACTS_BUCKET === undefined) return undefined;
  return ingestionDeletionPort(ingestionOptions(env));
}

function ingestionOptions(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE" | "INGESTION_WORKFLOW">,
): Parameters<typeof ingestionPort>[0] {
  return {
    withStore: (operation) =>
      withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
        operation(new PostgreSqlIngestionStore(client)),
      ),
    startWorkflow: async (envelope) => {
      await startIngestionWorkflow(env.INGESTION_WORKFLOW, envelope);
    },
    withAudit: (operation) =>
      withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
        operation(new PostgreSqlInspectorAudit(client)),
      ),
  };
}

/** One connection's ingestion store and artifact store, for one Workflow step. */
export function withIngestionPorts<T>(
  env: RuntimeEnvironment,
  operation: (ports: RuntimeIngestionPorts) => Promise<T>,
): Promise<T> {
  const session = artifactSession(env, true);
  if (session === undefined) throw new Error("ingestion requires ARTIFACT_KEYRING");
  const choice = worldModelGateway(env);
  return session((client, artifacts) =>
    operation({
      store: new PostgreSqlIngestionStore(client),
      artifacts,
      pdf: unpdfExtractor,
      graphExtraction: (record, pages) =>
        runSourceGraphExtraction(
          client,
          record,
          pages,
          choice.key,
          undefined,
          env.RUNTIME_SIGNING_SECRET,
          undefined,
          choice.name,
          env.USAGE_WEBHOOK_SECRET,
        ),
      graphRefusal: (record, policyVersion, pending) =>
        recordSourceGraphRefusal(client, record, policyVersion, pending),
      audioDuration: validateIngestionAudio,
      transcription: {
        transcribe: (request) =>
          choice.key
            ? countedCall(
                {
                  connect: (operation) => operation(client),
                  scope: request.scope!,
                  source: "background",
                  usageSecret: env.USAGE_WEBHOOK_SECRET,
                },
                "transcription",
                "elevenlabs/scribe-v2",
                () =>
                  observeAdapter("transcription", "elevenlabs/scribe-v2", () =>
                    principalTranscription(
                      new AiSdkTranscriptionAdapter(choice.credentials, undefined, choice.name),
                      env.RUNTIME_SIGNING_SECRET,
                    ).transcribe(request),
                  ),
              )
            : observeAdapter("transcription", "scripted-transcription", () =>
                scriptedVoiceMemo.transcribe(request),
              ),
      },
      externalObservations: capturedObservationPorts(client, {
        withOwner: (callback) => withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", callback),
        worldAuthority: {
          resolveWorld: (principal, scope, metadata) =>
            runtimeMembership(env, (reader) =>
              new PostgreSqlWorldAuthorizationReader(reader).resolveWorld(
                principal,
                scope,
                metadata,
              ),
            ),
        },
        submit: (input, context) => submitOwnedWorldCommand(env, input, context),
      }),
      enqueueIndex: (messages) =>
        env.COGNITIVE_INDEXING_QUEUE.sendBatch(messages.map((body) => ({ body }))),
    }),
  );
}

/**
 * The rooms whose place another names, by tenant, world and room. A world's places never change.
 * Only completed reads are kept. A cancelled Worker request can leave its read pending forever.
 */
const homes = new Map<string, SpaceId>();
/** Decision: about 1 MB of names; past that an isolate asks again. */
const HOMES_KEPT = 4_096;

/**
 * A request with the room that names its place's owner: the first of the place its own room is in, as
 * the installed pack says. A world of one place, and a place's first room, keep the room they name.
 */
async function atHome(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  scope: RuntimeScope,
  context: TrustedContext,
): Promise<{ readonly scope: RuntimeScope; readonly context: TrustedContext }> {
  const connection = env.HYPERDRIVE?.connectionString;
  if (!connection || scope.timelineId.startsWith("branch:")) return { scope, context };
  const prepared =
    playDestination(scope, context.principalId)?.home ??
    visitorQuestion.getStore()?.home(scope, context.principalId);
  if (prepared)
    return { scope: { ...scope, spaceId: prepared }, context: { ...context, spaceId: prepared } };
  const key = JSON.stringify([scope.tenantId, scope.worldId, scope.spaceId]);
  let spaceId = homes.get(key);
  if (spaceId === undefined) {
    const found = await withHyperdrivePostgreSqlClient(connection, (client) =>
      new PostgreSqlWorldOwnerReader(client).home(worldAuthorization(context), scope),
    );
    if (found !== undefined) {
      if (homes.size >= HOMES_KEPT) homes.clear();
      homes.set(key, found);
    }
    // A world nobody provisioned has no places yet; its owner says so.
    spaceId = found ?? scope.spaceId;
  }
  return spaceId === scope.spaceId
    ? { scope, context }
    : { scope: { ...scope, spaceId }, context: { ...context, spaceId } };
}

// Admission can prepare a command against the owning place while its input
// still names a room in that place. Keep the room for the command envelope.
function commandHome(
  env: RuntimeEnvironment,
  scope: RuntimeScope,
  context: TrustedContext,
  placed?: boolean,
) {
  const home = playDestination(scope, context.principalId)?.home;
  return placed && (!home || home === scope.spaceId)
    ? { scope, context }
    : atHome(env, scope, context);
}

/**
 * Hands a world command to the owner of the place it names, whose name is worked out from that place
 * alone: no object for the whole world is asked. Only a branch's space may have to be made first.
 */
export async function submitOwnedWorldCommand(
  env: RuntimeEnvironment,
  input: WorldCommandInput,
  context: TrustedContext,
  /** `placed`: the act's own question found its place, under this caller (issue 2051). */
  {
    placed,
    proposingActorId,
    placeFor,
  }: {
    placed?: boolean;
    proposingActorId?: string;
    placeFor?: (home: RuntimeScope) => SpaceDO | undefined;
  } = {},
) {
  const { type, commandId, attribution } = input.command;
  const byActor =
    proposingActorId !== undefined && proposingActorId === attribution.effectiveActorId;
  const grant = worldCommandGrant(input);
  assertWorldCommandContext(context, input.scope, grant);
  let { scope } = input;
  if (!placed && scope.timelineId.startsWith("branch:")) {
    const ids = {
      ...ownerLogIds(scope, context, commandId, isVisitorCommand(type)),
      traceId: currentTrace()?.traceId,
    };
    const { spaceId } = unwrapWorldCommandRpc(
      await worldCommandRpc(runtimeLogger(env), ids, (at) => {
        at("placement");
        return physicalCommandRoute(
          env,
          context,
          scope,
          grant,
          input.mcpClientId === undefined &&
            (isBranchPhysicalCommand(type) ||
              (byActor && (type === "social.tell" || type === "social.teach"))),
        );
      }),
    );
    scope = { ...scope, spaceId };
  }
  const room = scope.spaceId;
  const home = await commandHome(env, scope, context, placed);
  const route = await runtimeRouteName("space", home.scope);
  return unwrapWorldCommandRpc(
    await callWorldOwner(() =>
      (placeFor?.(home.scope) ?? ownerObject(env, env.SPACE_DO, route)).submitWorldCommand(
        {
          ...input,
          scope: home.scope,
          ...(home.scope.spaceId !== room && { room }),
          ...(byActor && { byActor: true as const }),
        },
        home.context,
        currentTrace()?.traceId,
        currentTrace()?.spanId,
        measuringPlay(),
      ),
    ),
  );
}

/** A live world's look, from the space owner that keeps its place in memory. */
async function lookFromOwner(
  env: Pick<RuntimeEnvironment, "SPACE_DO" | "DURABLE_OBJECT_LOCATION_HINT" | "OWNER_CREATION">,
  scope: RuntimeScope,
  context: TrustedContext,
  remember: boolean,
  includeWorld: boolean,
  request?: import("./guest-citations.js").NewsRequest,
) {
  const route = await runtimeRouteName("space", scope);
  return unwrapWorldCommandRpc(
    await callWorldOwner(() =>
      ownerObject(env, env.SPACE_DO, route).lookAround!(
        scope,
        context,
        currentTrace()?.traceId,
        currentTrace()?.spanId,
        remember,
        measuringPlay(),
        includeWorld,
        request,
      ),
    ),
  );
}

/** Sets offers (0086); the engine never calls their checkout URL, so they need no secret. */
export function composeWorldOffers(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
): RuntimeOwnerBindings["worldOffers"] {
  const inspector = <T>(operation: (inspector: PostgreSqlUsageInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(new PostgreSqlUsageInspector(client)),
    );
  return {
    inspect: (input, context) => inspector((usage) => usage.setOffer(input, context)),
    deny: (input, principalId, denial, correlationId) =>
      inspector((usage) => usage.deny(input, principalId, denial, correlationId)),
  };
}

/** Registers scoped admission hooks; only live registrations receive a signing key. */
export function composeUsageAdmissionHooks(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE" | "USAGE_WEBHOOK_SECRET">,
): RuntimeOwnerBindings["usageAdmissionHooks"] {
  if (!env.HYPERDRIVE?.connectionString) return undefined;
  const secret = () => env.USAGE_WEBHOOK_SECRET;
  const inspector = <T>(operation: (inspector: PostgreSqlUsageInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(new PostgreSqlUsageInspector(client)),
    );
  return {
    inspect: (input, context) =>
      inspector((usage) => usage.registerAdmissionHook(input, context, secret)),
    deny: (input, principalId, denial, correlationId) =>
      inspector((usage) => usage.deny(input, principalId, denial, correlationId)),
  };
}

async function deliverErasureWebhooks(env: RuntimeEnvironment) {
  if (!env.HYPERDRIVE?.connectionString) return;
  const sending = {
    clientOrigins: clientOrigins(env.CLIENT_ORIGINS),
    readBody: boundedWorldMcpBody,
  };
  // Drain expired deliveries even after configuration has been removed.
  let hooks: ReturnType<typeof erasureHooks>;
  let invalid = false;
  try {
    hooks = erasureHooks(env, sending.clientOrigins);
  } catch {
    hooks = new Map();
    invalid = true;
  }
  await withHyperdrivePostgreSqlClient(env.HYPERDRIVE.connectionString, (client) =>
    sweepErasureWebhooks(client, hooks, clientSender(sending)),
  );
  if (invalid) throw new Error("Invalid erasure webhook settings");
}

/** Posts every due usage webhook's next events (0083), as the scheduled recovery. */
export async function deliverUsageWebhooks(env: RuntimeEnvironment) {
  if (!env.HYPERDRIVE?.connectionString) return undefined;
  const secret = () => env.USAGE_WEBHOOK_SECRET;
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    sweepUsageWebhooks(client, { secret, fetch, previewOnly: !("USAGE_WEBHOOK_SECRET" in env) }),
  );
}

/** Tells storytellers registered for players who are away that there is news, as a scheduled recovery. */
export async function signalNews(env: RuntimeEnvironment) {
  const keys = newsKeys(env);
  const origins = clientOrigins(env.CLIENT_ORIGINS);
  // With no address an operator listed there is nobody to tell.
  if (!env.HYPERDRIVE?.connectionString || !keys || origins.size === 0) return undefined;
  const { world, codeVersion } = composeRuntime(env).authentication;
  const keyring = await keys();
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE.connectionString, (client) =>
    sweepNewsSignals(client, {
      withMember: (operation) =>
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE!.connectionString, (runtime) =>
          operation(runtime, {
            reader: composeWorldOwnerReader(env, runtime),
            artifacts: composeArtifactStore(env, runtime),
          }),
        ),
      world,
      codeVersion,
      keys: keyring,
      clientOrigins: origins,
      sender: clientSender({ clientOrigins: origins, readBody: boundedWorldMcpBody }),
    }),
  );
}

/**
 * The moderation retention sweep (issue 270): shreds due case evidence and retires ended
 * principals' records on the database clock, at most 100 of each a run; the next run takes the rest.
 */
export async function retireModerationRecords(env: RuntimeEnvironment) {
  if (!env.HYPERDRIVE?.connectionString) return undefined;
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE.connectionString, (client) =>
    new PostgreSqlModerationRetention(client).sweep(),
  );
}

/**
 * Run walks and search (0036) under the conversations' keyring: a walk decrypts a protected
 * payload for a reader whose ceiling holds its class. Absent without the keyring, so they fail
 * closed as `inspector_unavailable`.
 */
export function composeRunInspector(
  env: Pick<
    RuntimeEnvironment,
    "ARTIFACT_KEYRING" | "ARTIFACTS_BUCKET" | "METRICS" | "HYPERDRIVE"
  > &
    RerunEnvironment,
): RuntimeOwnerBindings["runs"] {
  const session = artifactSession(env);
  if (session === undefined) return undefined;
  const inspector = <T>(operation: (inspector: PostgreSqlRunInspector) => Promise<T>) =>
    session((client, artifacts) => operation(new PostgreSqlRunInspector(client, artifacts)));
  const deny: PostgreSqlRunInspector["deny"] = (input, principalId, denial, correlationId) =>
    inspector((runs) => runs.deny(input, principalId, denial, correlationId));
  const spaces: WorldAuthorizationPort = {
    resolveWorld: (principal, scope, metadata) =>
      runtimeMembership(env, (reader) =>
        new PostgreSqlWorldAuthorizationReader(reader).resolvePhysicalWorld(
          principal,
          scope,
          "read",
          metadata,
        ),
      ),
  };
  return {
    walk: {
      inspect: (input, context) => inspector((runs) => runs.walk(input, context)),
      deny,
    },
    counterfactual: {
      inspect: (input, context) => inspector((runs) => runs.counterfactual(input, context)),
      deny,
    },
    search: { inspect: (input, context) => inspector((runs) => runs.search(input, context)), deny },
    ownerWorlds: {
      inspect: (input, context) => inspector((runs) => runs.ownerWorlds(input, context, spaces)),
      deny,
    },
    modelCosts: {
      inspect: (input, context) => inspector((runs) => runs.modelCosts(input, context, spaces)),
      deny,
    },
    rerun: {
      inspect: (input, context) => inspector((runs) => runs.rerun(input, context, env)),
      deny,
    },
    rerunBudget: {
      inspect: (input, context) => inspector((runs) => runs.rerunBudget(input, context)),
      deny,
    },
    modelCalls: {
      inspect: (input, context) => inspector((runs) => runs.modelCalls(input, context)),
      deny,
    },
  };
}

/** Private policy inspection and governed retirement on the canonical database. */
export function composePolicyBindings(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
): Pick<RuntimeOwnerBindings, "policyBindings" | "policyBindingRetire"> {
  if (env.HYPERDRIVE === undefined) return {};
  const session = <T>(operation: (inspector: PostgreSqlPolicyBindingInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      operation(new PostgreSqlPolicyBindingInspector(client)),
    );
  return {
    policyBindings: {
      inspect: (input: PolicyBindingsRequest, context: TrustedContext) =>
        session((inspector) => inspector.inspect(input, context)),
      deny: (
        input: PolicyBindingsRequest,
        principalId: PrincipalId,
        denial: RuntimeAuthorizationDenial | undefined,
        correlationId?: import("@clockgrove/contracts").CorrelationId,
      ) =>
        session((inspector) =>
          inspector.deny(input, principalId, denial, undefined, correlationId),
        ),
    },
    policyBindingRetire: {
      inspect: (input: PolicyBindingRetireRequest, context: TrustedContext) =>
        session((inspector) => inspector.retire(input, context)),
      deny: (
        input: PolicyBindingRetireRequest,
        principalId: PrincipalId,
        denial: RuntimeAuthorizationDenial | undefined,
        correlationId?: import("@clockgrove/contracts").CorrelationId,
      ) =>
        session((inspector) =>
          inspector.deny(input, principalId, denial, "actor-policy-retire", correlationId),
        ),
    },
  };
}

/**
 * Context manifests and governed actor documents (0037) under the same keyring: reassembly reads
 * the session's protected messages. Absent without it, so they fail closed as
 * `inspector_unavailable`.
 */
export function composeCognition(
  env: Pick<RuntimeEnvironment, "ARTIFACT_KEYRING" | "ARTIFACTS_BUCKET" | "METRICS" | "HYPERDRIVE">,
): RuntimeOwnerBindings["cognition"] {
  const session = artifactSession(env);
  if (session === undefined) return undefined;
  const cognition = <T>(operation: (inspector: PostgreSqlCognitionInspector) => Promise<T>) =>
    session((client, artifacts) => operation(new PostgreSqlCognitionInspector(client, artifacts)));
  const port = <I extends { readonly scope: BrowserScope }, O>(
    subject: "context-manifest" | "actor-documents" | "actor-mute",
    inspect: (
      inspector: PostgreSqlCognitionInspector,
      input: I,
      context: TrustedContext,
    ) => Promise<O>,
  ) => ({
    inspect: (input: I, context: TrustedContext) =>
      cognition((inspector) => inspect(inspector, input, context)),
    deny: (
      input: I,
      principalId: PrincipalId,
      denial: RuntimeAuthorizationDenial | undefined,
      correlationId?: import("@clockgrove/contracts").CorrelationId,
    ) =>
      cognition((inspector) => inspector.deny(input, subject, principalId, denial, correlationId)),
  });
  return {
    context: port("context-manifest", (inspector, input: ContextInspectRequest, context) =>
      inspector.inspectContext(input, context),
    ),
    read: port("actor-documents", (inspector, input: DocumentReadRequest, context) =>
      inspector.readDocument(input, context),
    ),
    change: port("actor-documents", (inspector, input: DocumentChangeRequest, context) =>
      inspector.changeDocuments(input, context),
    ),
    mute: port("actor-mute", (inspector, input: ActorMuteRequest, context) =>
      inspector.muteActor(input, context),
    ),
  };
}

/** One PostgreSQL connection with the artifact store under the conversations' keyring. */
/** `ingestion`: the ingestion Workflow's store, every source a bucket object it may erase (0103). */
function artifactSession(
  env: Pick<RuntimeEnvironment, "ARTIFACT_KEYRING" | "ARTIFACTS_BUCKET" | "METRICS" | "HYPERDRIVE">,
  ingestion = false,
) {
  const secret = env.ARTIFACT_KEYRING;
  if (secret === undefined) return undefined;
  return async <T>(
    operation: (client: PostgreSqlClient, artifacts: PostgreSqlArtifactStore) => Promise<T>,
  ): Promise<T> => {
    const loaded = await keyringOf(secret);
    return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) => {
      const bucket = env.ARTIFACTS_BUCKET;
      const options = {
        keyring: loaded,
        metrics: analyticsEngineMetrics(env.METRICS),
        ...(bucket === undefined ? {} : { bucket: workersR2Bucket(bucket) }),
      };
      const artifacts = ingestion
        ? ingestionArtifactStore(client, {
            ...options,
            ...(bucket === undefined ? {} : { eraser: workersR2Eraser(bucket) }),
          })
        : new PostgreSqlArtifactStore(client, options);
      return operation(client, artifacts);
    });
  };
}

/** Keep the provider connection in the composition root; orchestration consumes the project port. */
export function withLifecycleWorkflowClient<T>(
  env: RuntimeEnvironment,
  operation: (client: PostgreSqlClient) => Promise<T>,
): Promise<T> {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation);
}

export function withActorCapabilityClient<T>(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  operation: (client: PostgreSqlClient) => Promise<T>,
): Promise<T> {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation);
}

export function withWakeTriageClient<T>(
  env: Pick<RuntimeEnvironment, "HYPERDRIVE">,
  operation: (client: PostgreSqlClient) => Promise<T>,
): Promise<T> {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation);
}

/** Trusted Management/CLI composition entry; never exposed by the Runtime HTTP router. */
export async function launchWorldProvisioning(
  env: RuntimeEnvironment,
  request: ProvisionWorldRequest,
  applicationRunId: string,
) {
  const envelope = await withLifecycleWorkflowClient(env, (client) =>
    new PostgreSqlLifecycleWorkflowStore(client).register(request, applicationRunId),
  );
  return reconcileWorldProvisioning(env, envelope);
}

/** Private Management binding; callers have already authorized and pinned this creation. */
export class WorldProvisioningEntrypoint extends WorkerEntrypoint<RuntimeEnvironment> {
  launch(request: ProvisionWorldRequest, applicationRunId: string) {
    return launchWorldProvisioning(this.env, request, applicationRunId);
  }
}

/** Reconstruct execution from the accepted PostgreSQL case, including after provider history loss. */
export async function reconcileWorldProvisioning(env: RuntimeEnvironment, input: unknown) {
  const envelope = decodeLifecycleWorkflowEnvelope(input);
  const canonical = await withLifecycleWorkflowClient(env, (client) =>
    new PostgreSqlLifecycleWorkflowStore(client).status(envelope),
  );
  const runId = envelope.applicationRunId;
  const instanceId = await stableWorkflowInstanceId("WorldProvisioningWorkflow", runId);
  const readinessInstanceId = await stableWorkflowInstanceId("WorldReadinessWorkflow", runId);
  if (canonical.status === "ready" || canonical.status === "failed") {
    return {
      version: 1,
      envelope,
      instanceId,
      readinessInstanceId,
      canonical,
      executionStatus: "not-needed",
    };
  }
  const readiness = canonical.status === "verified";
  const binding = readiness ? env.WORLD_READINESS_WORKFLOW : env.WORLD_PROVISIONING_WORKFLOW;
  const id = readiness ? readinessInstanceId : instanceId;
  // Native createBatch is idempotent for existing IDs. Infrastructure failures propagate intact.
  await binding.createBatch([{ id, params: envelope }]);
  const instance = await binding.get(id);
  const execution = await instance.status();
  if (execution.status === "errored" || execution.status === "terminated") await instance.restart();
  return {
    version: 1,
    envelope,
    instanceId,
    readinessInstanceId,
    canonical,
    executionStatus: (await instance.status()).status,
  };
}

/**
 * Decision: 25 cases per cron run, least recently picked first; cases stopped by a
 * deterministic genesis defect are left to an operator or a code fix. Each reconcile opens one PostgreSQL
 * connection and makes at most five Workflow binding calls, so a run stays well inside the Workers
 * per-invocation subrequest limit (https://developers.cloudflare.com/workers/platform/limits/)
 * next to the world-reactions sweep. A larger backlog drains over later runs.
 */
const PROVISIONING_RECONCILE_LIMIT = 25;

/**
 * Scheduled recovery of open registered births: restarts an instance whose step retries ran out
 * (for example during an outage longer than the retry window). One case's failure is logged by
 * class only and counted; the others still run, and the case is picked up again next cron.
 */
export async function reconcileOpenWorldProvisioning(env: RuntimeEnvironment) {
  const open = await withLifecycleWorkflowClient(env, (client) =>
    new PostgreSqlLifecycleWorkflowStore(client).openCases(PROVISIONING_RECONCILE_LIMIT),
  );
  const counts = { reconciled: 0, caseFailures: 0 };
  const logger = runtimeLogger(env);
  for (const envelope of open) {
    try {
      await reconcileWorldProvisioning(env, envelope);
      counts.reconciled += 1;
    } catch (error) {
      counts.caseFailures += 1;
      logWorkflowReconcileFailure(
        logger,
        "world_provisioning_reconcile_failed",
        { tenantId: envelope.tenantId, runId: envelope.applicationRunId },
        queueFailureClass(error),
      );
    }
  }
  return counts;
}

/** Fence canonical work first; provider termination alone is never a durable cancellation. */
export async function cancelWorldProvisioning(env: RuntimeEnvironment, input: unknown) {
  const envelope = decodeLifecycleWorkflowEnvelope(input);
  return withLifecycleWorkflowClient(env, async (client) => {
    const store = new PostgreSqlLifecycleWorkflowStore(client);
    await store.cancel(envelope);
    return store.status(envelope);
  });
}

export interface RuntimeEnvironment extends RequestAdmissionEnvironment {
  readonly ERASURE_WEBHOOKS?: string;
  readonly QUALIFICATION_VERSION?: { readonly id: string };
  readonly WORLD_MODEL_CONFIG?: string;
  /** The world owner's approver of protected writes, `{"principal":…}` or `{"role":…}` (issue 359). */
  readonly WORLD_APPROVER?: string;
  readonly WAKE_TRIAGE_CONFIG?: string;
  readonly RERUN_DECISION_CEILINGS?: string;
  /** Enables bounded belief checks after perception commits. */
  readonly BELIEF_CHECK_SHADOW_CONFIG?: string;
  /** Enables model-scored episode salience after live perception commits; absent, the table decides. */
  readonly SALIENCE_SCORING_CONFIG?: string;
  /** The world owner's pack size raises, JSON such as `{"resources":2048}`; absent, the defaults. */
  readonly WORLD_PACK_LIMITS?: string;
  readonly MODERATION_SHADOW_CONFIG?: string;
  /**
   * Personal details in heard text (issue 1889): "on", the default, holds them; "opt-out" lets the
   * confirmable kinds through. Published by the world's environment manifest in a later part.
   */
  readonly PERSONAL_DETAILS?: string;
  /** The live crisis-referral judge's configuration (issue 268); absent, no message is judged. */
  readonly CRISIS_REFERRAL_CONFIG?: string;
  /** Calibrated moderation case thresholds (issue 270), a Worker secret; absent, no case opens. */
  readonly MODERATION_CASE_CONFIG?: string;
  /** Optional actor-reply shadow judging (issue 271); absent, replies are not judged. */
  readonly ACTOR_REPLY_SHADOW_CONFIG?: string;
  /** OTLP/HTTP base URL for contentless moderation telemetry (issue 270); absent, nothing is exported. */
  readonly TELEMETRY_OTLP_ENDPOINT?: string;
  /** Headers sent to the OTLP endpoint, `OTEL_EXPORTER_OTLP_HEADERS` form (`Authorization=Basic%20…`). */
  readonly TELEMETRY_OTLP_HEADERS?: string;
  /** Keys principals' per-world telemetry pseudonyms; absent, telemetry carries no principal. */
  readonly TELEMETRY_PSEUDONYM_KEY?: string;
  /** Signs scene join assertions and connection tickets; at least 32 characters. */
  readonly RUNTIME_SIGNING_SECRET?: string;
  /** Keys each usage webhook's signing secret (0083); absent, webhooks cannot be registered or delivered. */
  readonly USAGE_WEBHOOK_SECRET?: string;
  readonly MCP_SECRETS_DATABASE_URL?: string;
  readonly RESEARCH_EXECUTOR_DATABASE_URL?: string;
  readonly MCP_CREDENTIAL_KEY?: string;
  readonly MANAGEMENT_DATABASE_URL?: string;
  /** The token issuers this world trusts (issue 669): a JSON list of trusted issuer settings. */
  readonly TRUSTED_ISSUERS?: string;
  /** A JSON list of the browser origins whose pages may read answers (CORS); `cors.ts`. */
  readonly CLIENT_ORIGINS?: string;
  /** The safety rules this world enables (issue 669): a JSON list of rule names. */
  readonly SAFETY_RULES?: string;
  /** The deployment's cap on what visitors may bring: "" or a JSON object; it only lowers the pack's. */
  readonly BRING_MEDIA?: string;
  /** The MCP Apps the world includes: "" or the JSON list the deploy writes (mcp-apps.ts). */
  readonly MCP_APPS?: string;
  readonly MEDIA_SEARCH?: string;
  readonly MEDIA_SEARCH_KEY?: string;
  /** Private one-job command binding and world-owned policy. */
  readonly MEDIA_FACTORY?: { fetch: typeof fetch };
  readonly WORLD_MEDIA?: string;
  readonly MEDIA_CHECK_CONTAINERS?: DurableObjectNamespace<{
    fetch(request: Request): Promise<Response>;
  }>;
  readonly OPENAI_API_KEY?: string;
  readonly AWS_ACCESS_KEY_ID?: string;
  readonly AWS_SECRET_ACCESS_KEY?: string;
  readonly AWS_REGION?: string;
  readonly AWS_SESSION_TOKEN?: string;
  readonly MEDIA_CONTAINERS?: DurableObjectNamespace<{
    fetch(request: Request): Promise<Response>;
  }>;
  /** JSON secret with tenantId, worldId and a dedicated review token. */
  readonly PLAYER_MEDIA_OWNER?: string;
  readonly PLAYER_MEDIA?: string;
  readonly MEDIA_CHECK_SLOT?: PlayerMediaEnvironment["MEDIA_CHECK_SLOT"];
  readonly LOCAL_PLAYER_FILES?: PlayerMediaEnvironment["LOCAL_PLAYER_FILES"];
  readonly PLAYER_MEDIA_ASSET?: PlayerMediaEnvironment["PLAYER_MEDIA_ASSET"];
  /**
   * The Cloudflare location hint of the database's region. Durable Objects are created with it so
   * that an owner's many sequential statements stay in that region, where `OWNER_CREATION` says so.
   */
  readonly DURABLE_OBJECT_LOCATION_HINT?: string;
  /**
   * How new Durable Objects are given their place: `worker`, the default, creates them without a
   * hint from the Worker that Cloudflare runs beside the database; `hint` always sends the hint.
   */
  readonly OWNER_CREATION?: string;
  /** Optional secret: a JSON object mapping each shared-key issuer to its base64url key. */
  readonly TRUSTED_ISSUER_KEYS?: string;
  readonly HYPERDRIVE?: HyperdriveBinding;
  readonly METRICS?: AnalyticsEngineDataset;
  /** `resources.buckets.artifacts` of the environment; without it, spilling artifacts fail closed. */
  readonly ARTIFACTS_BUCKET?: R2BucketBinding;
  /** `resources.buckets.assets`: deployment owns what it holds; the runtime never writes it. */
  readonly ASSETS_BUCKET?: R2BucketBinding & GuestBucket;
  /**
   * The versioned KEK secret `WebCryptoKeyring` reads. Conversations are stored only under it:
   * without it every conversation route answers `503 conversation_unavailable`.
   */
  readonly ARTIFACT_KEYRING?: string;
  /** Messages a conversation session takes, 2 to 1,000; unset is 1,000 (issue 366). */
  readonly CONVERSATION_MESSAGE_LIMIT?: string;
  /**
   * Journal events one activation check reads, 1 to 64; unset is 64 (issue 630). A smaller page
   * only makes a check read less; a test sets it to read a cursor across pages.
   */
  readonly ACTIVATION_EVENT_PAGE?: string;
  /** Pack rule execution on this host (issue 526): `off` runs no rule pass; unset or `on` runs it. */
  readonly RULE_EXECUTION?: string;
  /** The production model route's keys (the actor); without either, the actor answers from the scripted fixture. */
  readonly ANTHROPIC_API_KEY?: string;
  readonly VERCEL_AI_GATEWAY_API_KEY?: string;
  /** The gateway serving every runtime model call: `vercel` (unset or blank) or `openrouter`. */
  readonly MODEL_GATEWAY?: string;
  /** OpenRouter's key, read only when `MODEL_GATEWAY` is `openrouter`. */
  readonly OPENROUTER_API_KEY?: string;
  /** Fixture staging only, for member Talk with the installed command policy's named actor. */
  readonly RUBRIC_PILOT_GATEWAY_KEY?: string;
  /** Fixture staging only: the Wave 8 demo's AI Gateway key, never an actor's. */
  readonly QUALIFICATION_DEMO_GATEWAY_KEY?: string;
  readonly CONSOLIDATION_MODEL?: string;
  readonly WORLD_DO: DurableObjectNamespace<
    Pick<
      WorldDO,
      "initialize" | "validateRequestEpochs" | "readVisitorLease" | "replaceVisitorLease"
    > &
      Partial<Pick<WorldDO, "present" | "retireExpiredWorld">> &
      Partial<ReplaceableOwner>
  >;
  readonly SPACE_DO: DurableObjectNamespace<
    Pick<
      SpaceDO,
      "initialize" | "submitNoOp" | "submitWorldCommand" | "resumeWorldCommand" | "inspectWorld"
    > &
      Partial<
        Pick<
          SpaceDO,
          | "retireExpiredWorld"
          | "qualificationLoad"
          | "qualificationPlacement"
          | "qualificationOwnerPlacement"
          | "qualificationRoute"
          | "qualificationService"
          | "catchUp"
          | "prepareCatchUp"
          | "runtimeState"
          | "fetch"
          | "advanceLocalClock"
          | "attend"
          | "liveThrough"
          | "mayRest"
          | "listedReady"
          | "playTurn"
          | "lookAround"
          | "withdrawGoneMedia"
          | "answerPlace"
          | "answerByStance"
          | "takeChoices"
          | "takeOver"
          | "present"
        >
      > &
      Partial<ReplaceableOwner>
  >;
  readonly GUEST_DO?: DurableObjectNamespace<
    Pick<GuestDO, "fetch"> & Partial<Pick<GuestDO, "play">>
  >;
  /** Exact deployment-approved HTTPS callback for owner Events. */
  readonly MCP_EVENT_WEBHOOK_URL?: string;
  /** Retained credential owner; never exposed as a public route. */
  readonly MCP_OPERATOR_DO?: DurableObjectNamespace<
    Pick<McpOperatorDO, "execute" | "read" | "close" | "manageWebhook">
  >;
  readonly ACTOR_AGENT_DO: DurableObjectNamespace<
    Pick<
      ActorAgentDO,
      | "initialize"
      | "validateRequestEpochs"
      | "loadTalk"
      | "talk"
      | "turnStatus"
      | "cancelTurn"
      | "receivePerception"
      | "reconcileCapabilities"
      | "inspectAgent"
      | "advanceProcess"
      | "configureActivation"
      | "wakeActivation"
      | "inspectActivations"
      | "hintActivations"
      | "wakeTriageReport"
      | "moderationShadowReport"
      | "toolCompleted"
    > &
      Partial<Pick<ActorAgentDO, "playTalk" | "takeOver" | "retireExpiredWorld">> &
      Partial<ReplaceableOwner>
  >;
  readonly WORLD_REACTIONS_QUEUE: QueueBinding;
  readonly COGNITIVE_INDEXING_QUEUE: BatchQueueBinding;
  readonly EXTERNAL_EFFECTS_QUEUE: QueueBinding;
  /** Producers onto each channel's dead-letter queue: where the consumer sends a refused message at once. */
  readonly WORLD_REACTIONS_DLQ?: QueueBinding;
  readonly COGNITIVE_INDEXING_DLQ?: QueueBinding;
  readonly EXTERNAL_EFFECTS_DLQ?: QueueBinding;
  readonly WORLD_PROVISIONING_WORKFLOW: LifecycleWorkflowBinding;
  readonly WORLD_READINESS_WORKFLOW: LifecycleWorkflowBinding;
  readonly WORLD_CATCH_UP_WORKFLOW?: CatchUpWorkflowBinding;
  readonly WORLD_PACK_UPGRADE_WORKFLOW: WorkflowBinding;
  readonly INGESTION_WORKFLOW: IngestionWorkflowBinding;
  readonly CONSOLIDATION_WORKFLOW?: ConsolidationWorkflowBinding;
  readonly AUTHORING_WORKFLOW: AuthoringWorkflowBinding | WorkflowBinding;
  readonly AGENT_JOB_WORKFLOW: WorkflowBinding;
  readonly TRANSFER_RECOVERY_WORKFLOW: WorkflowBinding & ProbeBinding;
  readonly WORLD_REACTIONS_QUEUE_NAME: string;
  readonly COGNITIVE_INDEXING_QUEUE_NAME: string;
  readonly EXTERNAL_EFFECTS_QUEUE_NAME: string;
}

/** The world's `SAFETY_RULES`: an invalid setting is never read as no rules. */
function safetyRules(setting: string | undefined): readonly SafetyRuleName[] | "invalid" {
  try {
    return parseSafetyRules(setting);
  } catch {
    return "invalid";
  }
}

/** Exact deployment surface for the later infrastructure objective. */
export const runtimeBindingManifest = {
  hyperdrive: ["HYPERDRIVE"],
  analyticsEngine: ["METRICS"],
  rateLimits: ["REQUEST_LIMIT", "RELAY_REQUEST_LIMIT", "ADDRESS_REQUEST_LIMIT"],
  /** Binding to its `resources.buckets` key in `infra/environments/<env>.json`. */
  r2Buckets: { ARTIFACTS_BUCKET: "artifacts", ASSETS_BUCKET: "assets" },
  secrets: ["RUNTIME_SIGNING_SECRET", "MANAGEMENT_DATABASE_URL", "ARTIFACT_KEYRING"],
  durableObjects: {
    WORLD_DO: "WorldDO",
    SPACE_DO: "SpaceDO",
    ACTOR_AGENT_DO: "ActorAgentDO",
  },
  localDurableObjects: { MCP_OPERATOR_DO: "McpOperatorDO" },
  /** A world's Wrangler file may bind these; one that does not serves none of what they host. */
  optionalDurableObjects: { GUEST_DO: "GuestDO" },
  queues: ["WORLD_REACTIONS_QUEUE", "COGNITIVE_INDEXING_QUEUE", "EXTERNAL_EFFECTS_QUEUE"],
  deadLetterQueues: ["WORLD_REACTIONS_DLQ", "COGNITIVE_INDEXING_DLQ", "EXTERNAL_EFFECTS_DLQ"],
  workflows: {
    WORLD_PROVISIONING_WORKFLOW: "WorldProvisioningWorkflow",
    WORLD_READINESS_WORKFLOW: "WorldReadinessWorkflow",
    WORLD_CATCH_UP_WORKFLOW: "WorldCatchUpWorkflow",
    WORLD_PACK_UPGRADE_WORKFLOW: "WorldPackUpgradeWorkflow",
    INGESTION_WORKFLOW: "IngestionWorkflow",
    CONSOLIDATION_WORKFLOW: "ConsolidationWorkflow",
    AUTHORING_WORKFLOW: "AuthoringWorkflow",
    AGENT_JOB_WORKFLOW: "AgentJobWorkflow",
    TRANSFER_RECOVERY_WORKFLOW: "TransferRecoveryWorkflow",
  },
  variables: [
    "RUNTIME_ORIGIN",
    "PROVIDER_ENVIRONMENT",
    "TRUSTED_ISSUERS",
    "CLIENT_ORIGINS",
    "SAFETY_RULES",
    "DURABLE_OBJECT_LOCATION_HINT",
    "WORLD_REACTIONS_QUEUE_NAME",
    "COGNITIVE_INDEXING_QUEUE_NAME",
    "EXTERNAL_EFFECTS_QUEUE_NAME",
  ],
  /**
   * Cron Triggers, in `triggers.crons` order. Both every 5 minutes; the snapshot sweep runs 2 minutes
   * after the recoveries in its own invocation. Written as a minute list, the cron syntax's `,`.
   */
  crons: {
    recoveries: "*/5 * * * *",
    snapshots: "2,7,12,17,22,27,32,37,42,47,52,57 * * * *",
  },
} as const;

export interface RuntimeComposition {
  readonly research?: ReturnType<typeof composeResearch> | undefined;
  readonly researchConfiguration?: Omit<
    ResearchConfiguration,
    "environment" | "publish" | "wake" | "adapter" | "internalRead"
  >;

  /** Only local composition may inject an operator. */
  readonly mcp?: import("./mcp.js").McpRuntimePort | undefined;
  readonly mcpConfiguration?: Omit<
    import("./mcp-composition.js").McpCompositionConfiguration,
    "environment" | "runtimeDatabaseUrl" | "changed" | "withClient" | "openSecretClient"
  >;
  /** The world MCP resource; absent, `/mcp` answers `mcp_unavailable`. */
  readonly worldMcpResourceURL?: string | undefined;
  /** Local worlds restrict the entire endpoint to their owner. */
  readonly worldMcpOwner?: PrincipalId;
  /** Management's identity links; absent, `IDENTITY_LINK_ROUTE` answers 503. */
  readonly identityLinking?: IdentityLinkPort | undefined;
  readonly journal: Journal;
  readonly authentication: RuntimeAuthenticationDependencies;
  readonly canonical: CanonicalRuntimeStateSource;
  readonly consumers: RuntimeQueueConsumers;
  /** The composed sink, stamped with this composition's `codeVersion` and environment. */
  readonly logger: RuntimeLogger;
}
export type RuntimeCompositionFunction = (env: RuntimeEnvironment) => Omit<
  RuntimeComposition,
  "journal" | "canonical" | "logger"
> &
  Partial<Pick<RuntimeComposition, "journal" | "canonical" | "logger">> & {
    /** Maps a verified (issuer, subject) to its identity link; absent, every token is refused. */
    readonly identityLinks?: IdentityLinkResolver;
  };
let composition: RuntimeCompositionFunction | undefined;

/** Explicit local/test dependency injection; deployed isolates need no initializer. */
export function injectRuntimeComposition(factory: RuntimeCompositionFunction | undefined): void {
  composition = factory;
}

function suppliedComposition(env: RuntimeEnvironment): ReturnType<RuntimeCompositionFunction> {
  return composition === undefined ? defaultRuntimeComposition(env) : composition(env);
}

/** Every record carries the release the runtime is composed with and its canonical environment. */
function composedLogger(
  supplied: ReturnType<RuntimeCompositionFunction>,
  env: RuntimeEnvironment,
): RuntimeLogger {
  return releaseRuntimeLogger(supplied.logger ?? consoleRuntimeLogger, {
    codeVersion: supplied.authentication.codeVersion,
    environment: env.PROVIDER_ENVIRONMENT,
  });
}

/** The composed logger alone, for scheduled and Queue paths that need no journal binding. */
export function runtimeLogger(env: RuntimeEnvironment): RuntimeLogger {
  return composedLogger(suppliedComposition(env), env);
}

/**
 * The installation's guest issuer handles verification independently of game definitions.
 */
export function guestIssuer(env: RuntimeEnvironment): TrustedIssuerPort | undefined {
  const local = (env as { LIVING_GUESTS?: { fetch(request: Request): Promise<Response> } })
    .LIVING_GUESTS;
  if (local)
    return guestIssuerPort("urn:clockgrove:private-games", (r) => local.fetch(r), "https://local");
  const games = env.GUEST_DO;
  const origin = env.RUNTIME_ORIGIN;
  if (!games || !origin || !(env as GuestEnvironment).GUEST_DEFINITION) return undefined;
  return guestIssuerPort(
    `${origin}/private-games`,
    (request) => {
      const headers = new Headers(request.headers);
      headers.set(ADMITTED_HEADER, "1");
      return serveVisitors(new Request(request, { headers }), env, (digest) =>
        durableObject(env, games, digest),
      );
    },
    origin,
  );
}

/** Called only after issuer verification. The SDK still validates and dispatches the original. */
async function doorRequest(
  checks: NonNullable<ReturnType<typeof admissionChecks>>,
  env: RuntimeEnvironment,
): Promise<{ bytes: number; act: boolean; scope?: RuntimeScope; subject?: string } | undefined> {
  if (checks.guestBytes !== undefined) {
    const bytes = checks.guestBytes;
    delete checks.guestBytes;
    return { bytes, act: checks.visiting === "act" };
  }
  if (!env.RUNTIME_SIGNING_SECRET) return;
  try {
    let token: string;
    let act: boolean;
    let bytes: number;
    if (checks.app) {
      token = checks.app.member ? checks.app.token : "world";
      act = checks.app.act;
      bytes = 0;
    } else {
      const request = checks.request;
      delete checks.request;
      if (!request?.body) return;
      checks.prefix = await readMcpPrefix(request.body, WORLD_MCP_MAX_REQUEST_BYTES);
      bytes = checks.prefix.byteLength;
      const call = admissionCall(checks.prefix);
      ({ token = "world" } = call?.params?.arguments ?? {});
      if (
        call?.method === "tools/call" &&
        ((call.params?.name === "play_start" && call.params.arguments?.operation === undefined) ||
          (call.params?.name === "play_join" && call.params.arguments?.invitation))
      )
        checks.entering = call.params.name === "play_start" ? "start" : "join";
      if (
        call?.method !== "tools/call" ||
        (!checks.entering &&
          !atPlace(call.params?.name) &&
          !joinsCurrentWorld(call.params?.name, call.params?.arguments)) ||
        typeof token !== "string"
      )
        return;
      act = call.params.name === "play_act";
      checks.placeTurn = act || call.params.name === "play_look";
    }
    if (token === "world") return { bytes, act };
    const { scope, subject } = await playDestinationToken(
      token,
      new TextEncoder().encode(env.RUNTIME_SIGNING_SECRET),
    );
    return { bytes, act, scope: decodeBrowserScope(scope), subject };
  } catch {
    // Invalid, oversized and file requests take ordinary admission and refusal.
    return;
  }
}

function mcpAdmission(
  env: RuntimeEnvironment,
  authentication: Pick<RuntimeAuthenticationDependencies, "mapping" | "provider">,
) {
  const connection = env.HYPERDRIVE?.connectionString ?? "";
  return new WorldMcpAdmission({
    provider: authentication.provider,
    mapping: authentication.mapping,
    store: {
      reserve: async (principalId, phase, work) => {
        const door = admissionChecks()?.door;
        if (door?.play && door.principalId === principalId)
          // Both answers are already known. Refuse before reading any tail.
          return door.play.admitted && (phase === "exchange" || work === door.play.work);
        return withHyperdrivePostgreSqlClient(connection, (client) =>
          new PostgreSqlWorldMcpAdmission(client).reserve(principalId, phase, work),
        );
      },
    },
  });
}

function webhookEndpoint(env: RuntimeEnvironment) {
  if (!env.MCP_OPERATOR_DO || !env.MCP_EVENT_WEBHOOK_URL) return undefined;
  try {
    return remoteMcpUrl(env.MCP_EVENT_WEBHOOK_URL).href;
  } catch {
    return undefined;
  }
}

/** The issuer supplies the installation's towns. No guest has been admitted yet. */
export function guestEntryHome(
  env: RuntimeEnvironment,
): NonNullable<GuestToolContext["entryHome"]> {
  return (tenants, way) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      new PostgreSqlKeptWorldStore(client).entryHome(tenants, way),
    );
}

/** A finished in-world day's edition of the world's paper, read from its live public feed. */
export function guestGazette(env: RuntimeEnvironment) {
  return (scope: BrowserScope, day: bigint) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      readEdition(guestPaperReader(env, client), scope, day),
    );
}

/** Resolves a finished day's published citations for the guest why tools, joined or not. */
export function guestCitations(env: RuntimeEnvironment) {
  return (scope: BrowserScope, day: bigint, eventIds: readonly string[]) =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      readCitations(guestPaperReader(env, client), scope, day, eventIds),
    );
}

function guestPaperReader(env: RuntimeEnvironment, client: PostgreSqlClient) {
  return new PostgreSqlWorldStatusReader(
    client,
    composeWorldOwnerReader(env, client),
    composeBranchTimelines(env, client),
  );
}

/** Entry already charged the request. Shared play also limits MCP exchanges and input bytes. */
export function guestMcpCharge(env: RuntimeEnvironment) {
  return async (
    token: string,
    bodyBytes: number,
  ): ReturnType<NonNullable<SharedGuest["charge"]>> => {
    const { authentication } = composeRuntime(env);
    const admission = mcpAdmission(env, authentication);
    try {
      const checks = admissionChecks();
      if (checks?.visiting) checks.guestBytes = bodyBytes;
      await admission.chargeBody(await admission.begin(token), bodyBytes);
    } catch (error) {
      if (error instanceof AuthenticationRefusedError)
        return {
          status: authenticationRefusalStatus(error),
          ...authenticationRefusalBody(error),
        };
      if (error instanceof WorldMcpAdmissionRefusedError && error.code === "mcp_rate_limited")
        return { status: 429, error: "mcp_rate_limited" };
      return { status: 503, error: "mcp_admission_unavailable" };
    }
    return undefined;
  };
}

/** Whether a guest token's private world has expired, or was lost when its database was recreated. */
const privateWorldGone = (env: RuntimeEnvironment) => async (token: object) => {
  const world = verifiedPrivateWorld(token);
  if (world === undefined) return false;
  const { tenantId, worldId } = world;
  // Each world's system principal lasts as long as it does, so it can read the row while there is one.
  const authorization = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: [] },
  } as const;
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    withClientTransaction(client, { authorization }, () =>
      client.query("SELECT FROM clockgrove.worlds WHERE tenant_id = $1 AND world_id = $2", [
        tenantId,
        worldId,
      ]),
    ),
  ).then(
    ({ rows }) => rows.length === 0,
    // An outage says nothing of the world.
    () => false,
  );
};

export function composeRuntime(env: RuntimeEnvironment): RuntimeComposition {
  const supplied = suppliedComposition(env);
  const hosted = hostedMcp(env);
  const guest = guestIssuer(env);
  const provider = composeTrustedIssuers(env, supplied.identityLinks, {
    guest,
    worldGone: privateWorldGone(env),
  });
  const authentication = supplied.authentication;
  const injected = {
    ...supplied,
    ...(hosted && { researchConfiguration: hosted.researchConfiguration }),
    logger: composedLogger(supplied, env),
    authentication: {
      ...authentication,
      provider,
      guestActivity: supplied.identityLinking?.admitGuest,
    },
  };
  // The world MCP server needs the runtime's own origin and identity links to admit anyone.
  const runtimeOrigin = env.RUNTIME_ORIGIN;
  const worldMcp = {
    worldMcpResourceURL:
      supplied.identityLinks !== undefined &&
      runtimeOrigin !== undefined &&
      URL.canParse(runtimeOrigin) &&
      new URL(runtimeOrigin).origin === runtimeOrigin
        ? `${runtimeOrigin}/mcp`
        : undefined,
  };
  const connectionString = env.HYPERDRIVE?.connectionString;
  const mcp = composeGuardedMcpOperator(env, injected, hosted);
  const research = composeGuardedResearch(env, injected, hosted);
  const consumers = research
    ? { ...injected.consumers, externalEffects: research.consumer }
    : injected.consumers;
  if (injected.journal !== undefined && injected.canonical !== undefined)
    return { ...injected, ...worldMcp, mcp, research, consumers } as RuntimeComposition;
  if (connectionString === undefined && composition !== undefined)
    throw new Error("Hyperdrive binding required for PostgreSQL composition");
  // Each call owns one connection; exact retries are answered from stored outcomes.
  const postgreSqlJournal: Journal & JournalOutcomeReader = {
    execute: (request) =>
      withHyperdrivePostgreSqlClient(connectionString ?? "", (client) =>
        new PostgreSqlJournal(client).execute(request),
      ),
    storedOutcome: (authorization, commandId, commandBytes) =>
      withHyperdrivePostgreSqlClient(connectionString ?? "", (client) =>
        new PostgreSqlJournal(client).storedOutcome(authorization, commandId, commandBytes),
      ),
  };
  return {
    ...injected,
    ...worldMcp,
    mcp,
    research,
    consumers,
    journal: injected.journal ?? postgreSqlJournal,
    canonical: injected.canonical ?? {
      loadReadyRuntimeState: (context, scope) =>
        withHyperdrivePostgreSqlClient(connectionString ?? "", (client) =>
          composeCanonicalState(env, client).loadReadyRuntimeState(context, scope),
        ),
    },
  };
}

/** Shared local read adapter; fresh member authority governs both native execution and fixtures. */
export function composeResearchInternalRead(
  env: RuntimeEnvironment,
  authentication: RuntimeAuthenticationDependencies,
): NonNullable<ResearchConfiguration["internalRead"]> {
  const contextFor = async (target: ResearchResumeTarget) => {
    const authority = await authentication.world.resolveWorld(
      decodeOpaqueId(target.principalId, "PrincipalId"),
      target.scope,
    );
    if (
      !authority ||
      authority.banned === true ||
      authority.tenantId !== target.scope.tenantId ||
      authority.worldId !== target.scope.worldId ||
      authority.timelineId !== target.scope.timelineId ||
      authority.spaceId !== target.scope.spaceId ||
      authority.principalId !== target.principalId ||
      authority.personaId !== target.personaId ||
      !authority.grants.some((grant) => grant === "runtime:world-observe")
    )
      throw new Error("Research authority unavailable");
    const { constructTrustedExecutionContext } = await import("@clockgrove/contracts/trusted");
    return constructTrustedExecutionContext({
      version: 1,
      ...target.scope,
      principalId: authority.principalId,
      worldMembershipId: authority.membershipId,
      personaId: authority.personaId,
      roles: authority.roles,
      grants: authority.grants,
      privacyCeiling: authority.privacyCeiling,
      correlationId: target.messageId,
      requestId: target.messageId,
      callerKind: "system",
      facts: {},
      authentication: { method: "system" },
      codeVersion: authentication.codeVersion,
      protocolVersion: 1,
    });
  };
  return async (target, capability, input) => {
    const context = await contextFor(target);
    const value =
      capability === "inspect"
        ? await perceiveScene(env, target.scope, context)
        : await withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlCausalInspector(client, composeBranchTimelines(env, client)).recordedWhy(
              {
                scope: target.scope,
                commandId: decodeOpaqueId((input as { commandId: string }).commandId, "CommandId"),
              },
              context,
            ),
          );
    return {
      trust: "untrusted_evidence",
      status: "ok",
      content: [
        {
          type: "text",
          text: JSON.stringify(value, (_key, item) =>
            typeof item === "bigint" ? item.toString() : item,
          ),
        },
      ],
      sanitized: false,
      costMicrousd: null,
    };
  };
}

function mcpStrictlyPublic(): boolean {
  const platform = globalThis as typeof globalThis & {
    Cloudflare?: { compatibilityFlags?: { global_fetch_strictly_public?: boolean } };
  };
  return platform.Cloudflare?.compatibilityFlags?.global_fetch_strictly_public === true;
}

const hostedNetwork = createHostedMcpNetwork(mcpStrictlyPublic);

function hostedMcp(env: RuntimeEnvironment) {
  const secretDatabaseUrl = env.MCP_SECRETS_DATABASE_URL;
  const executor = env.RESEARCH_EXECUTOR_DATABASE_URL;
  const runtime = env.HYPERDRIVE?.connectionString;
  const artifacts = env.ARTIFACT_KEYRING;
  const key = env.MCP_CREDENTIAL_KEY;
  if (
    !isHostedMcpNetwork(env.PROVIDER_ENVIRONMENT, hostedNetwork) ||
    env.RUNTIME_ORIGIN !== "https://staging.clockgrove.dev" ||
    !env.MCP_OPERATOR_DO ||
    !runtime ||
    !secretDatabaseUrl ||
    !executor ||
    !artifacts ||
    !key ||
    !/^[A-Za-z0-9_-]{43}$/u.test(key)
  )
    return undefined;
  try {
    const authority = new URL(env.MANAGEMENT_DATABASE_URL ?? "");
    for (const [connection, role] of [
      [secretDatabaseUrl, "clockgrove_mcp_secrets"],
      [executor, "clockgrove_research_executor"],
    ] as const) {
      assertReaderConnection(connection, role);
      const direct = new URL(connection);
      if (
        connection === runtime ||
        !direct.password ||
        direct.host !== authority.host ||
        direct.pathname !== authority.pathname ||
        direct.searchParams.has("host") ||
        direct.searchParams.get("sslmode") !== "verify-full"
      )
        return undefined;
    }
  } catch {
    return undefined;
  }
  const researchConfiguration: NonNullable<RuntimeComposition["researchConfiguration"]> = {
    network: hostedNetwork,
    withClient: (operation) => withHyperdrivePostgreSqlClient(executor, operation),
    withRuntimeClient: (operation) => withHyperdrivePostgreSqlClient(runtime, operation),
    artifacts: (client) => researchArtifactStore(client, WebCryptoKeyring.fromJson(artifacts)),
  };
  return {
    researchConfiguration,
    async operator(): Promise<NonNullable<RuntimeComposition["mcpConfiguration"]>> {
      const credential = await crypto.subtle.importKey(
        "raw",
        Buffer.from(key, "base64url"),
        "AES-GCM",
        false,
        ["encrypt", "decrypt"],
      );
      return {
        network: hostedNetwork,
        secretDatabaseUrl,
        credentialKeyring: { activeVersion: "v1", keys: new Map([["v1", credential]]) },
        // Match the fixture world's retained session budget in local/world-entry.ts.
        maxInstallations: 8,
        oauthClient: () => {
          throw new Error("No hosted OAuth client registered");
        },
      };
    },
  };
}

function composeGuardedResearch(
  env: RuntimeEnvironment,
  supplied: Pick<RuntimeComposition, "research" | "researchConfiguration" | "authentication">,
  hosted: ReturnType<typeof hostedMcp>,
): ReturnType<typeof composeResearch> | undefined {
  if (!hosted && env.PROVIDER_ENVIRONMENT !== "local") return undefined;
  if (!hosted && supplied.research) return supplied.research;
  const configuration = supplied.researchConfiguration;
  if (!configuration) return undefined;
  const execute = async (request: AdmittedMcpExecution, intent: EffectIntentMetadata) => {
    const owners = env.MCP_OPERATOR_DO;
    if (!owners) throw new McpReadFailure("credential_unavailable", "not_sent");
    const result = await durableObject(env, owners, "local-mcp-operator").read(intent, request);
    if (!result.ok) throw new McpReadFailure(result.code, result.disposition);
    return result.value;
  };
  return composeResearch({
    ...configuration,
    environment: env.PROVIDER_ENVIRONMENT ?? "",
    publish: (message) => env.EXTERNAL_EFFECTS_QUEUE.send(message),
    publishBatch: (messages) => publishQueuePage(env.EXTERNAL_EFFECTS_QUEUE, messages),
    wake: async (target) => {
      const route = await runtimeRouteName(
        "actor-agent",
        target.scope,
        decodeOpaqueId(target.actorId, "SubjectId"),
      );
      await ownerObject(env, env.ACTOR_AGENT_DO, route).toolCompleted(
        target,
        currentTrace()?.traceId,
        currentTrace()?.spanId,
      );
    },
    adapter: { execute, executeWrite: execute },
    internalRead: composeResearchInternalRead(env, supplied.authentication),
    approver: worldApprover(env.WORLD_APPROVER),
    // The retry's turn assembles under the world's context settings, as the actor's own turns do.
    context: () =>
      actorContextSettings(
        actorModelConfiguration(env.WORLD_MODEL_CONFIG),
        actorGateway(env) !== undefined,
      ),
  });
}

function composeGuardedMcpOperator(
  env: RuntimeEnvironment,
  supplied: Pick<RuntimeComposition, "mcp" | "mcpConfiguration">,
  hosted: ReturnType<typeof hostedMcp>,
): import("./mcp.js").McpRuntimePort | undefined {
  if (!hosted) {
    if (env.PROVIDER_ENVIRONMENT !== "local") return undefined;
    if (supplied.mcp !== undefined) return supplied.mcp;
    if (supplied.mcpConfiguration === undefined) return undefined;
  }
  const owners = env.MCP_OPERATOR_DO;
  if (owners === undefined) return undefined;
  return {
    execute: async (action, input, context) => {
      const result = await durableObject(env, owners, "local-mcp-operator").execute(
        action,
        input,
        context,
      );
      if (result.ok) return result.value;
      if (result.code === PreviewCredentialDenied.code) throw new PreviewCredentialDenied();
      const refusal = safeMcpNetworkRefusal(new McpRefusal(result.code));
      throw refusal ?? new Error("MCP operation failed");
    },
  };
}

class GuestDO extends DurableObject<RuntimeEnvironment> {
  readonly #guests: ReturnType<typeof hostedGuests>;
  constructor(
    state: DurableObjectState & {
      storage: {
        sql: {
          exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
        };
        transactionSync<T>(run: () => T): T;
      };
    },
    env: RuntimeEnvironment,
  ) {
    super(state, env);
    const connect = env.HYPERDRIVE ? runtimeConnection(env) : undefined;
    this.#guests = hostedGuests(
      {
        exec: (sql) => void state.storage.sql.exec(sql).toArray(),
        query: (sql, ...args) =>
          state.storage.sql.exec(sql, ...args).toArray() as ReturnType<VisitorSql["query"]>,
        transaction: (run) => state.storage.transactionSync(run),
      },
      env,
      (digest) => ({
        claimGuest: claimGuest(connect),
        playerStay: (guest, scope) => playerStay(connect, guest, scope),
        registerPlay: async (destination, tenant) => {
          await connect?.((client) =>
            client.query("SELECT clockgrove.register_world_play($1,$2,$3)", [
              tenant,
              destination,
              digest,
            ]),
          );
        },
      }),
    );
  }
  fetch(request: Request) {
    return this.#guests.fetch(request);
  }
  play(request: Request) {
    return measuredOwner(true, async () => ({ response: await this.fetch(request) }));
  }
}

/** Socket I/O belongs to this object across RPCs, never to a Worker request context. */
class McpOperatorDO extends DurableObject<RuntimeEnvironment> {
  protected readonly webhookCheckIntervalMs: number = 15_000;
  private operator: Promise<ReturnType<typeof composeOwnedMcpOperator>> | undefined;

  // The SDK owns the timers and volatile leases. Eviction discards the credential with them.
  private events?: ReturnType<typeof worldMcpEvents>;

  async manageWebhook(request: Request, principalId: PrincipalId): Promise<Response> {
    const env = this.environment;
    const endpoint = webhookEndpoint(env);
    if (!endpoint) return new Response(null, { status: 503 });
    const credential = /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!credential) return new Response(null, { status: 401 });
    if (!this.events) {
      const dependencies = composeRuntime(env);
      const admission = mcpAdmission(env, dependencies.authentication);
      const application = {
        fetch: (input: Request) =>
          webhookRead(async () => {
            // A changed identity link cannot transfer an existing lease to a new principal.
            try {
              if ((await admission.begin(webhookCredential())) !== principalId)
                return new Response(null, { status: 403 });
            } catch (error) {
              return new Response(null, {
                status: error instanceof WorldMcpAdmissionRefusedError ? 429 : 401,
              });
            }
            return runtimeFetch(input, env);
          }),
      };
      this.events = worldMcpEvents(application, webhookCredential, {
        principal: principalId,
        checkIntervalMs: this.webhookCheckIntervalMs,
        send: worldWebhookSender(endpoint),
      });
    }
    const events = this.events;
    const body = await request.text();
    return webhookCredentials.run(credential, () =>
      answerStatelessMcp(request, body, () => {}, {
        name: "clockgrove-world",
        instructions: "",
        events: () => events,
        webhook: true,
      }),
    );
  }

  private async openOperator() {
    const env = this.environment;
    const configuration =
      env.PROVIDER_ENVIRONMENT === "local"
        ? suppliedComposition(env).mcpConfiguration
        : await hostedMcp(env)?.operator();
    if (!configuration) throw new Error("MCP unavailable");
    const storage = this.state.storage;
    return composeOwnedMcpOperator(env, {
      ...configuration,
      // Eviction after a few idle seconds discards memory; anonymous installations need no secret.
      anonymousInstallations: {
        read: () => storage.get<readonly string[]>("mcp-anonymous-installations"),
        replace: (keys) => storage.put("mcp-anonymous-installations", keys),
      },
    });
  }

  constructor(
    private readonly state: DurableObjectState,
    private readonly environment: RuntimeEnvironment,
  ) {
    super(state, environment);
  }

  async execute(
    action: import("./mcp.js").McpRuntimeAction,
    input: Record<string, unknown>,
    context: TrustedContext,
  ): Promise<{ ok: true; value: unknown } | { ok: false; code: string }> {
    try {
      const operator = await (this.operator ??= this.openOperator());
      return { ok: true, value: await operator.execute(action, input, context) };
    } catch (error) {
      // RPC serializes Errors without their class identity. Reconstruct only closed policy codes.
      if (error instanceof PreviewCredentialDenied) return { ok: false, code: error.code };
      return { ok: false, code: safeMcpNetworkRefusal(error)?.code ?? "mcp_operation_failed" };
    }
  }

  async read(
    intent: EffectIntentMetadata,
    request: AdmittedMcpExecution,
  ): Promise<
    | { ok: true; value: McpReadEvidence }
    | { ok: false; code: string; disposition: "not_sent" | "uncertain" | "result_refused" }
  > {
    try {
      const configuration =
        this.environment.PROVIDER_ENVIRONMENT === "local"
          ? suppliedComposition(this.environment).researchConfiguration
          : hostedMcp(this.environment)?.researchConfiguration;
      if (!configuration) throw new Error();
      const installationId = await configuration.withClient(async (client) => {
        const admitted = request.admittedReadOnly
          ? await new PostgreSqlMcpReadAdmission(client).admit(intent, request.arguments)
          : await new PostgreSqlMcpWriteAdmission(client)
              .admit(intent, request.arguments)
              .then(async (value) => {
                const call =
                  value ??
                  (await new PostgreSqlMcpReadAdmission(client).admit(intent, request.arguments));
                return call ? { ...call, admittedReadOnly: false as const } : null;
              });
        if (!admitted) return null;
        const result = await client.query(
          `SELECT installation_id FROM clockgrove.mcp_read_admissions
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND effect_id=$4 AND admitted`,
          [intent.tenantId, intent.worldId, intent.timelineId, intent.effectId],
        );
        const id = (result.rows[0] as { installation_id: string } | undefined)?.installation_id;
        return id ? { installationId: id, request: admitted } : null;
      });
      if (!installationId) throw new Error();
      const operator = await (this.operator ??= this.openOperator());
      return {
        ok: true,
        value: installationId.request.admittedReadOnly
          ? await operator.executeRead(
              { ...intent, installationId: installationId.installationId },
              installationId.request,
            )
          : await operator.executeWrite(
              { ...intent, installationId: installationId.installationId },
              installationId.request,
            ),
      };
    } catch (error) {
      const code = error instanceof McpReadFailure ? error.code : "read_unavailable";
      const disposition = error instanceof McpReadFailure ? error.disposition : "not_sent";
      // The effect record keeps only the disposition; the code names which guard refused.
      console.error(JSON.stringify({ event: "mcp_operator_read_failed", code, disposition }));
      return { ok: false, code, disposition };
    }
  }

  async close(): Promise<void> {
    await (await this.operator)?.close();
  }
}

export { GuestDO, McpOperatorDO };

function composeOwnedMcpOperator(
  env: RuntimeEnvironment,
  configuration: NonNullable<RuntimeComposition["mcpConfiguration"]>,
): ReturnType<typeof composeMcpOperator> {
  return composeMcpOperator({
    ...configuration,
    environment: env.PROVIDER_ENVIRONMENT ?? "",
    runtimeDatabaseUrl: env.HYPERDRIVE?.connectionString ?? "",
    withClient: (operation) =>
      withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation),
    openSecretClient: () => new HyperdrivePostgreSqlClient(configuration.secretDatabaseUrl),
    changed: async (authorization, scope) => {
      const targets = await withHyperdrivePostgreSqlClient(
        env.HYPERDRIVE?.connectionString ?? "",
        (client) =>
          withClientTransaction(client, { authorization }, async () => {
            const result = await client.query(
              "SELECT clockgrove.mcp_actor_revision_targets($1,$2,$3,$4) AS targets",
              [authorization.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
            );
            return (result.rows[0] as { targets: { revision: string; actorIds: string[] } })
              .targets;
          }),
      );
      const revision = Number(targets.revision);
      if (!Number.isSafeInteger(revision) || revision < 0)
        throw new Error("MCP revision unavailable");
      for (const actorId of targets.actorIds) {
        const route = await runtimeRouteName(
          "actor-agent",
          {
            tenantId: authorization.tenantId,
            worldId: decodeOpaqueId(scope.worldId, "WorldId"),
            timelineId: decodeOpaqueId(scope.timelineId, "TimelineId"),
            spaceId: decodeOpaqueId(scope.spaceId, "SpaceId"),
          },
          decodeOpaqueId(actorId, "SubjectId"),
        );
        await ownerObject(env, env.ACTOR_AGENT_DO, route).reconcileCapabilities(revision);
      }
    },
  });
}

function defaultRuntimeComposition(
  env: RuntimeEnvironment,
): ReturnType<RuntimeCompositionFunction> {
  const management = <T>(operation: (reader: PostgreSqlManagementReaders) => Promise<T>) =>
    authenticationRead(env.MANAGEMENT_DATABASE_URL, "clockgrove_management_reader", (client) =>
      operation(new PostgreSqlManagementReaders(client)),
    );
  const membershipReader = (
    inspection?: "recorded-read" | "conversation",
  ): RuntimeAuthenticationDependencies["world"] => ({
    resolveWorld: (principal, scope, metadata) =>
      runtimeMembership(env, (client) =>
        new PostgreSqlWorldAuthorizationReader(client).resolveWorld(
          principal,
          scope,
          metadata,
          inspection,
        ),
      ),
  });
  const lookup = (issuer: string, subject: string, target?: CallerTarget) => {
    const read = async () => {
      const caller = await withHyperdrivePostgreSqlClient(
        env.HYPERDRIVE?.connectionString ?? "",
        (client) => checkCaller(client, issuer, subject, target, visitorQuestion.getStore()),
      );
      const checks = admissionChecks();
      if (checks && caller?.play) {
        if (target?.entry)
          checks.entry = { issuer, subject, target, townBirth: caller.play.townBirth };
        checks.install(caller);
      }
      return caller;
    };
    const scope = target?.scope;
    return (
      admissionChecks()?.caller(
        [issuer, subject, scope?.tenantId, scope?.worldId, scope?.timelineId, scope?.spaceId],
        read,
      ) ?? read()
    );
  };
  const authentication: RuntimeAuthenticationDependencies = {
    provider: refusingAuthenticationProvider,
    checkCaller: lookup,
    mapping: {
      async resolvePrincipal(identity) {
        const facts =
          checkedCaller(identity) ??
          (identity.tokenSubject
            ? await lookup(identity.authentication.issuer, identity.tokenSubject)
            : undefined);
        return facts?.externalIdentityId === identity.externalIdentityId
          ? facts.principalId
          : undefined;
      },
    },
    // Workspace facts require a verified pair and travel with the scoped caller check.
    workspace: { resolveWorkspace: async () => undefined },
    world: membershipReader(),
    recordedReadWorld: membershipReader("recorded-read"),
    conversationWorld: membershipReader("conversation"),
    physicalWorld: {
      resolveWorld: (principal, scope, metadata) =>
        runtimeMembership(env, (client) =>
          new PostgreSqlWorldAuthorizationReader(client).resolvePhysicalWorld(
            principal,
            scope,
            "command",
            metadata,
          ),
        ),
    },
    physicalReadWorld: physicalReadWorld(env),
    codeVersion: "wave0",
    requestMetadata: (commandId) => ({
      requestId: commandId,
      correlationId: decodeOpaqueId(crypto.randomUUID(), "CorrelationId"),
    }),
  };
  let identityLinks: IdentityLinkResolver | undefined;
  let identityLinking: IdentityLinkPort | undefined;
  try {
    const environment = env.PROVIDER_ENVIRONMENT ?? "";
    assertReaderConnection(env.MANAGEMENT_DATABASE_URL, "clockgrove_management_reader");
    // `local` and `ci` are Clockgrove's; any other well-formed name is the world's own environment.
    if (!/^[a-z][a-z0-9-]{0,30}$/u.test(environment))
      throw new IdentityConfigurationError("invalid authentication configuration");
    const managementStorage = new URL(env.MANAGEMENT_DATABASE_URL!);
    const deployed = !["local", "ci"].includes(environment);
    assertCanonicalConnection(env.HYPERDRIVE?.connectionString, managementStorage, deployed);
    if (deployed) {
      const connection = managementStorage;
      if (
        connection.searchParams.get("sslmode") !== "verify-full" ||
        connection.searchParams.has("host")
      )
        throw new IdentityConfigurationError("invalid direct PostgreSQL transport");
    }
    identityLinks = async (issuer, subject, target, token) => {
      const checks = admissionChecks();
      if (!target && checks) {
        const play = await doorRequest(checks, env);
        const guest = token && verifiedGuestScope(token);
        if (guest) {
          const scope = decodeBrowserScope(guest);
          const town = checks.town;
          target =
            town && checks.entering
              ? {
                  scope: town,
                  activity: "private",
                  ...(checks.entering === "start" &&
                    scope.worldId !== town.worldId && { previous: scope }),
                }
              : { scope, activity: "list" };
        } else if (play?.scope) target = { scope: play.scope, activity: null };
        else {
          const games = internalGuests(env, true);
          if (games) {
            const response = await games(
              new Request(
                new URL("/internal/guest-scope", env.RUNTIME_ORIGIN ?? "https://runtime.invalid"),
              ),
            );
            if (response.ok)
              target = {
                scope: decodeBrowserScope(((await response.json()) as { scope: unknown }).scope),
                activity: null,
              };
          }
        }
        if (target && play)
          target = {
            ...target,
            ...(checks.entering && {
              entry:
                checks.entering === "start" && !hasTownPack(target.scope as RuntimeScope)
                  ? "cold"
                  : "warm",
            }),
            play: {
              ...(checks.app && { app: true as const }),
              work: worldMcpBodyWork(play.bytes),
              act: play.act,
              commandId: crypto.randomUUID(),
              ...(play.subject && { subject: play.subject }),
            },
          };
      }
      if (checks) playWorld(target?.scope.worldId);
      return lookup(issuer, subject, target);
    };
    identityLinking = {
      linkIdentity: (issuer, subject, principalId, linkedBy) =>
        management((reader) => reader.linkIdentity(issuer, subject, principalId, linkedBy)),
      admitGuest: (issuer, subject, scope) =>
        runtimeMembership(env, (client) => {
          const guest = new PostgreSqlGuestAdmission(client);
          const checks = admissionChecks();
          const town = checks?.town;
          if (
            !scope.privateEntry ||
            scope.activityOnly ||
            !checks?.entering ||
            checks.guestBytes === undefined ||
            !town ||
            town.tenantId !== scope.tenantId ||
            town.worldId !== scope.worldId ||
            town.timelineId !== scope.timelineId ||
            // The cold pack's row policies need tenant membership committed before the read.
            (checks.entering === "start" && !hasTownPack(town))
          )
            return guest.admitGuest(issuer, subject, scope);
          const target = {
            scope: town,
            activity: null,
            entry: "warm",
            play: { work: worldMcpBodyWork(checks.guestBytes), commandId: crypto.randomUUID() },
          } satisfies CallerTarget;
          return guest.admitGuest(issuer, subject, scope, {
            target,
            install(caller) {
              checks.entry = { issuer, subject, target };
              checks.install(caller);
            },
          });
        }),
    };
  } catch (error) {
    // Invalid configuration leaves no identity links, so every token is refused: say why.
    reportIdentityConfiguration(error, authentication.codeVersion, env.PROVIDER_ENVIRONMENT);
  }
  return {
    authentication,
    consumers: worldReactionConsumers(env),
    ...(identityLinks === undefined ? {} : { identityLinks, identityLinking }),
  };
}

/**
 * Why the runtime has no identity links. Each cause is one of these fixed texts, which the log
 * record carries as written: none may hold a value read from the configuration.
 */
type IdentityConfigurationFault =
  | "invalid reader connection"
  | "invalid authentication configuration"
  | "mismatched authority storage"
  | "invalid canonical connection"
  | "mismatched canonical database"
  | "invalid Hyperdrive binding"
  | "invalid direct PostgreSQL transport"
  | "identity configuration check failed";

class IdentityConfigurationError extends Error {
  override readonly name = "IdentityConfigurationError";
  constructor(readonly fault: IdentityConfigurationFault) {
    super(fault);
  }
}

/** The causes this isolate has logged: the runtime composes on every request. */
const reportedIdentityFaults = new Set<IdentityConfigurationFault>();

/**
 * Alert `identity_configuration_unavailable`, once per isolate for each cause. Only a fixed text is
 * logged: any other error is named `identity configuration check failed`, and no connection string,
 * or part of one, reaches the record.
 */
function reportIdentityConfiguration(
  error: unknown,
  codeVersion: string,
  environment: string | undefined,
): void {
  const fault =
    error instanceof IdentityConfigurationError
      ? error
      : new IdentityConfigurationError("identity configuration check failed");
  if (reportedIdentityFaults.has(fault.fault)) return;
  reportedIdentityFaults.add(fault.fault);
  releaseRuntimeLogger(consoleRuntimeLogger, { codeVersion, environment }).log(
    runtimeLogRecord("error", "identity_configuration_unavailable", {}, fault),
  );
}

/**
 * The canonical connection, by the kind its environment gives it; nothing is inferred from its host.
 *
 * In `local` and `ci` it is a PostgreSQL URL that names its own role and database (a direct URL, or
 * Miniflare's Hyperdrive binding, which keeps both), so it must be `clockgrove_runtime` on the
 * authority's database.
 *
 * In a deployed environment it is Cloudflare's Hyperdrive binding, whose connection string is an
 * opaque placeholder: its role, password, host and database stand in for the origin and say nothing
 * about it. Only its being a PostgreSQL URL is required, which the driver needs too. The origin's
 * role and database are the deploy's Hyperdrive configuration (`infra/opentofu/main.tf`), proved by
 * the deploy's read-only plan with no pending change; the direct authority connections are still
 * checked in full.
 */
function assertCanonicalConnection(
  connection: string | undefined,
  authority: URL,
  deployed: boolean,
): void {
  if (deployed) {
    if (!["postgres:", "postgresql:"].includes(connectionUrl(connection)?.protocol ?? ""))
      throw new IdentityConfigurationError("invalid Hyperdrive binding");
    return;
  }
  assertReaderConnection(connection, "clockgrove_runtime", "invalid canonical connection");
  if (new URL(connection).pathname !== authority.pathname)
    throw new IdentityConfigurationError("mismatched canonical database");
}

function connectionUrl(connection: string | undefined): URL | undefined {
  return connection !== undefined && URL.canParse(connection) ? new URL(connection) : undefined;
}

function assertReaderConnection(
  connection: string | undefined,
  role: string,
  fault: IdentityConfigurationFault = "invalid reader connection",
): asserts connection is string {
  const url = connectionUrl(connection);
  if (
    url === undefined ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    connectionRole(url) !== role ||
    new Set(url.searchParams.keys()).size !== [...url.searchParams.keys()].length ||
    url.pathname.length < 2 ||
    url.hash !== "" ||
    [...url.searchParams.keys()].some((key) => !["host", "sslmode"].includes(key)) ||
    (url.searchParams.has("host") && !url.searchParams.get("host")?.startsWith("\0"))
  )
    throw new IdentityConfigurationError(fault);
}

/** The URL's role, or none when its encoding is malformed. */
function connectionRole(url: URL): string | undefined {
  try {
    return decodeURIComponent(url.username);
  } catch {
    return undefined;
  }
}
async function authenticationRead<T>(
  connection: string | undefined,
  role: string,
  operation: Parameters<typeof withHyperdrivePostgreSqlClient<T>>[1],
): Promise<T> {
  try {
    assertReaderConnection(connection, role);
    return await withHyperdrivePostgreSqlClient(connection, operation);
  } catch {
    throw new AuthenticationRefusedError("authentication refused");
  }
}

export interface MessageBatch {
  readonly queue: string;
  readonly messages: readonly {
    readonly id: string;
    readonly body: unknown;
    readonly attempts: number;
    ack(): void;
    retry(options: { readonly delaySeconds: number }): void;
  }[];
}

// The SDK can wrap validated arguments and structured answers in objects that
// workerd cannot clone. Carry those two MCP values as JSON across the RPC.
export interface PlaceTurn extends Omit<PlayVisit, "args" | "meta"> {
  input: string;
  home: RuntimeScope;
  admission: Awaited<ReturnType<typeof playAdmission>>;
  answered?: () => Promise<void>;
  context: TrustedContext;
  traceId: string;
  spanId: string | undefined;
}

export function visitPlace(
  env: RuntimeEnvironment,
  server?: RuntimeWorker,
): NonNullable<SharedGuest["visit"]> {
  return (call) =>
    playRoute(async () => {
      const worker = server ?? runtimeWorker(env);
      const credential = call.member?.credential ?? String(call.args.token);
      let turn: PlaceTurn;
      let route: string;
      try {
        const identified = await worker.authenticator.identifyWith(
          new Request(new URL("/mcp", call.origin), {
            headers: { authorization: `Bearer ${credential}` },
          }),
          async () => call.scope,
        );
        const caller = await authorizeVisitor(worker, identified, readMetadata(null), {
          grant: "runtime:world-command",
          access: "command",
          watchers: true,
        });
        const { scope, context } = await atHome(env, identified.scope, caller);
        playWorld(scope.worldId);
        route = await runtimeRouteName("space", scope);
        const checks = admissionChecks();
        const answered =
          (call.name === "private_join" || call.name === "play_act") && checks
            ? (checks.answered = Promise.withResolvers<void>())
            : undefined;
        if (answered)
          waitUntil(
            answered.promise.then(() => new Promise<void>((resolve) => setTimeout(resolve, 0))),
          );
        turn = {
          ...(answered && { answered: () => answered.promise }),
          name: call.name,
          scope: call.scope,
          origin: call.origin,
          ...(call.member && { member: call.member }),
          input: JSON.stringify({ args: call.args, meta: call.meta }),
          home: scope,
          context,
          admission: await playAdmission(),
          traceId: currentTrace()?.traceId ?? freshTraceId(),
          spanId: currentTrace()?.spanId,
        };
      } catch (error) {
        const response = worker.worldCommandFailure(
          { ids: {}, authorization: "not_evaluated" },
          error,
          true,
          true,
        );
        if (
          response.status === 401 &&
          ((await response.clone().json()) as { reason?: string }).reason === "membership-banned"
        )
          throw new SharedRefusal({
            ok: false,
            status: 403,
            error: "player-removed",
            reason: "You were removed from this world.",
          });
        await accepted(response);
        throw error;
      }
      try {
        recordDoor();
        const reply = await callWorldOwner(() =>
          ownerObject(env, env.SPACE_DO, route).playTurn!(turn),
        );
        includeOwnerMetrics(reply);
        if ("stalled" in reply) {
          console.error(
            JSON.stringify({
              event: "place_turn_stalled",
              tool: call.name,
              ...turn.home,
              waitingOn: reply.stalled,
            }),
          );
          throw new WorldOwnerUnavailableError();
        }
        return JSON.parse(reply.answer);
      } catch {
        // The place may have committed before the reply was lost. Only it knows the command bytes.
        if (call.name === "play_act") {
          const answer = {
            outcome: {
              status: "pending",
              code: "action-unknown",
              reason:
                "The place did not answer. Your action may have happened. Look before trying again; repeating the action could do it twice.",
            },
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(answer) }],
            structuredContent: answer,
          };
        }
        throw new SharedRefusal({
          ok: false,
          status: 503,
          error: "owner_unavailable",
          reason: "The place cannot be reached. Try again.",
        });
      }
    });
}

export function answerPlaceTurn(
  env: RuntimeEnvironment,
  place: SpaceDO,
  looks: import("./kept-looks.js").KeptLooks,
  turn: PlaceTurn,
  changes: NonNullable<GuestToolContext["changes"]>,
  consume: <T>(read: () => Promise<T>) => Promise<T>,
  currentRevision: (scope: RuntimeScope) => bigint | undefined,
  answered: Promise<void> | undefined,
  loadAct: () => Promise<void>,
  loadJoin: (input: WorldCommandInput, context: TrustedContext) => Promise<void>,
) {
  // The serving address builds play URLs. Only the configured origin identifies the guest issuer.
  const run = () =>
    withPlayAdmission(turn.admission, () =>
      runWithGuestCitations(env, async () => {
        const { args, meta }: Pick<PlayVisit, "args" | "meta"> = JSON.parse(turn.input);
        const games = internalGuests(env, !!turn.member);
        const retrySecret = env.RUNTIME_SIGNING_SECRET;
        if (!games || !retrySecret) throw new WorldOwnerUnavailableError();
        const action = args.action as { kind?: unknown; confirm?: unknown } | undefined;
        const attempt = action?.kind === "attempt";
        const supplied = attempt ? action.confirm : args.confirm;
        const confirm =
          typeof supplied === "string" ? await wordWarning(supplied, retrySecret) : undefined;
        const worker = runtimeWorker(env, composeRuntime(env), {
          place,
          looks,
          home: turn.home,
          ...(turn.name === "play_act" && answered && { afterTurn: answered }),
          consume,
          currentRevision,
          loadJoin,
          words: typeof args.words === "string" || attempt,
          ...(typeof confirm === "string" && { confirm }),
        });
        const port = { games, retrySecret, operation: worker.playOperation.bind(worker) };
        const player = turn.member
          ? memberPlay(port, turn.context.principalId, turn.member.credential, turn.origin, {
              token: String(args.token),
              scope: turn.scope,
              subject: turn.member.subject,
            })
          : { shared: sharedPlay(port, turn.origin, 0) };
        if (turn.name === "private_join") {
          const token = String(args.token);
          const personaId = turn.context.personaId;
          if (!personaId) throw new WorldOwnerUnavailableError();
          const checks = admissionChecks()!;
          checks.joined = true;
          checks.joinAnswered = answered;
          try {
            const result = await joinGuest(
              player.shared,
              token,
              args.allowSkip as boolean | undefined,
              args.name as string | undefined,
              "member" in player ? player.member : undefined,
              { personaId, fresh: args.fresh === true },
            );
            const structuredContent = await tell(player.shared, token, result, true);
            if (args.remember && env.WORLD_MEDIA) {
              // Join records a sighting for future pictures. Its result is not in this reply.
              const record = () =>
                visitorTurn(player.shared, token, structuredContent, {
                  fresh: true,
                  turnMedia: "available",
                  clip: undefined,
                });
              waitUntil((turn.answered?.() ?? Promise.resolve()).then(record, record));
            }
            return { answer: JSON.stringify({ content: [], structuredContent }) };
          } catch (error) {
            if (!(error instanceof SharedRefusal)) throw error;
            return {
              answer: JSON.stringify({ content: [], isError: true, structuredContent: error.body }),
            };
          }
        }
        if (turn.name === "play_act") await loadAct();
        const answer = await answerPlay(
          turn.name,
          {
            ...player,
            changes,
            program: undefined,
            sent: undefined,
            fail: () => {},
            call: async () => {
              throw new Error("Not a guest account operation");
            },
            gazette: async () => undefined,
            cited: async () => undefined,
          },
          args,
          meta,
        );
        return { answer: JSON.stringify(answer) };
      }),
    );
  return turn.name === "private_join"
    ? withPlayConnection(
        env.HYPERDRIVE?.connectionString ?? "",
        run,
        () => !!admissionChecks()?.joined,
      )
    : withPlaceSession(env.HYPERDRIVE?.connectionString ?? "", run);
}

function runtimeWorker(
  env: RuntimeEnvironment,
  dependencies = composeRuntime(env),
  visit?: {
    place: SpaceDO;
    looks: import("./kept-looks.js").KeptLooks;
    afterTurn?: Promise<void>;
    words: boolean;
    currentRevision: (scope: RuntimeScope) => bigint | undefined;
    loadJoin: (input: WorldCommandInput, context: TrustedContext) => Promise<void>;
    confirm?: string;
    home: RuntimeScope;
    consume: <T>(read: () => Promise<T>) => Promise<T>;
  },
) {
  const { place, consume } = visit ?? {};
  // A sentence can cross a place boundary within this turn. Only the departure
  // owner is local. Route later reads and commands by their own resolved home.
  const placeFor = (home: RuntimeScope) =>
    visit?.home.spaceId === home.spaceId ? place : undefined;
  let preflight = !!visit;
  const afterTurn = visit?.afterTurn;
  const pendingLooks = visit?.looks.pendingLooks;
  let comparisonPending = false;
  let words: WordContext | undefined;
  let choice: { commandId: string; previous: NonNullable<WordHistory["previous"]> } | undefined;
  const submit = async (input: WorldCommandInput, context: TrustedContext, placed?: boolean) => {
    const result = await submitOwnedWorldCommand(env, input, context, {
      ...(placed && { placed }),
      placeFor,
    });
    const { value } = result;
    if (words && value.status === "committed") {
      // A menu choice is provisional. Only its own successful command advances
      // the place's history, even when a new tool context reuses this turn.
      if (value.chosen) {
        choice = {
          commandId: `${result.commandId}:act`,
          previous: { act: value.chosen.act, words: input.held?.words ?? null },
        };
      } else {
        words =
          choice?.commandId === result.commandId
            ? { ...words, revision: value.revision, wordHistory: { previous: choice.previous } }
            : undefined;
        choice = undefined;
      }
    }
    return result;
  };
  const connection = env.HYPERDRIVE?.connectionString ?? "";
  const rules = safetyRules(env.SAFETY_RULES);
  const bringCap = bringingCap(env.BRING_MEDIA);
  const worldMedia = worldFactory(env);
  // One Settings read asks for media and bringing under the same context: read the pack once.
  const policyReads = new WeakMap<TrustedContext, Promise<readonly unknown[]>>();
  const installedPolicies = (scope: RuntimeScope, context: TrustedContext) => {
    let read = policyReads.get(context);
    if (!read) {
      read = withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
        owner.installedPolicies(scope, context),
      );
      policyReads.set(context, read);
    }
    return read;
  };
  const playerMedia = playerMediaPort(
    env,
    connection,
    (scope, context) =>
      withHyperdrivePostgreSqlClient(connection, (client) =>
        currentMediaPolicies(client, worldAuthorization(context), scope.worldId),
      ),
    (policies) => {
      const bringing = bringingOf(policies);
      // An unreadable cap lowers the level to off, as the Settings read reports it.
      const cap = bringCap === "invalid" ? { level: "off" as const } : bringCap;
      return bringing && capBringing(bringing, cap);
    },
  );
  const conversations = composeConversations(env);

  const runs = composeRunInspector(env);
  const usage = composeUsageInspector(env);
  const journalPages = composeJournalInspector(env);
  const graphTraversal = composeGraphInspector(env);
  const usageWebhooks = composeUsageWebhooks(env);
  const usageBudgets = composeUsageBudgets(env);
  const usageAdmissionHooks = composeUsageAdmissionHooks(env);
  const worldModes = composeWorldModes(env);
  const worldOffers = composeWorldOffers(env);
  const ingestion = composeIngestion(env);
  const ingestionDeletion = composeIngestionDeletion(env);
  const cognition = composeCognition(env);
  const inspector = <T>(operation: (inspector: PostgreSqlCausalInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(connection, (client) =>
      operation(new PostgreSqlCausalInspector(client, composeBranchTimelines(env, client))),
    );
  const runtimeState = <T>(operation: (inspector: PostgreSqlRuntimeStateInspector) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(connection, (client) =>
      operation(
        new PostgreSqlRuntimeStateInspector(
          client,
          runtimeStatePorts(env),
          new PostgreSqlRuntimeStateReader(client, composeBranchTimelines(env, client)),
        ),
      ),
    );
  const operator = <T>(operation: (operator: PostgreSqlRuntimeOperator) => Promise<T>) =>
    withHyperdrivePostgreSqlClient(connection, (client) =>
      operation(
        new PostgreSqlRuntimeOperator(
          client,
          async (message) => {
            if (env.WORLD_REACTIONS_QUEUE === undefined)
              throw new Error("world reactions Queue required");
            await env.WORLD_REACTIONS_QUEUE.send(message);
          },
          (world) => reconcileWorldReactions(env, world),
          (scope, context, route) => {
            const namespaces = {
              world: env.WORLD_DO,
              space: env.SPACE_DO,
              "actor-agent": env.ACTOR_AGENT_DO,
            };
            const replaceable = (kind: PlacedOwnerKind) => {
              const namespace = namespaces[kind as keyof typeof namespaces];
              if (namespace === undefined) throw new Error("owner replacement unavailable");
              return namespace as DurableObjectNamespace<Partial<ReplaceableOwner>>;
            };
            return planOwnerReplacement(
              {
                recorded: (name) =>
                  new PostgreSqlOwnerPlacements(client).find(
                    worldAuthorization(context),
                    scope,
                    name,
                  ),
                owner: (kind, name) => ownerObject(env, replaceable(kind), name),
                object: (kind, name) => durableObject(env, replaceable(kind), name),
              },
              scope,
              context,
              route,
            );
          },
        ),
      ),
    );
  const privateWorlds = privateWorldsPort(
    (operation) => withHyperdrivePostgreSqlClient(connection, operation),
    async (scope, recovered) => {
      const stub =
        placeFor(scope) ?? ownerObject(env, env.SPACE_DO, await runtimeRouteName("space", scope));
      if (stub.attend === undefined) throw new Error("the world's clock is unavailable");
      await stub.attend(scope, recovered);
    },
    async (scope, context) => {
      const route = await runtimeRouteName("space", scope);
      unwrapWorldCommandRpc(
        await callWorldOwner(() =>
          (placeFor(scope) ?? ownerObject(env, env.SPACE_DO, route)).liveThrough!(
            scope,
            context,
            currentTrace()?.traceId,
            currentTrace()?.spanId,
            measuringPlay(),
          ),
        ),
      );
    },
    analyticsEngineMetrics(env.METRICS),
    async (scope, town, deadline) => {
      const route = await runtimeRouteName("space", scope);
      return callWorldOwner(() =>
        ownerObject(env, env.SPACE_DO, route).listedReady!(scope, town, deadline),
      );
    },
  );
  /**
   * Before a visitor's read: a private world that may have rested lives through that time first. With
   * its owner out of reach a world is read as it stands, unless a private one has work due.
   */
  // Only the history projections join this client. Admission, charging and
  // clock catch-up must finish outside the snapshot.
  const snapshotOwner = (client: PostgreSqlClient) =>
    new PostgreSqlCommandOwner(client, undefined, undefined, composeWorldOwnerReader(env, client));
  const historyOwner = <T>(read: (owner: PostgreSqlCommandOwner) => Promise<T>) => {
    const client = historyClient.getStore();
    return client ? read(snapshotOwner(client)) : withCommandOwner(env, read);
  };
  let observedPlace: string | undefined;
  const livedThrough = async (asked: RuntimeScope, caller: TrustedContext) => {
    if (asked.timelineId.startsWith("branch:")) return;
    const { scope, context } = await atHome(env, asked, caller);
    try {
      const route = await runtimeRouteName("space", scope);
      if (place && route === observedPlace) return;
      const rest = await callWorldOwner(() =>
        (placeFor(scope) ?? ownerObject(env, env.SPACE_DO, route)).mayRest!(scope, measuringPlay()),
      );
      includeOwnerMetrics(rest);
      if (rest.rested) {
        await privateWorlds.arrive(scope, context);
        return;
      }
      const question = visitorQuestion.getStore();
      if (question && rest.revision !== undefined) question.current = BigInt(rest.revision);
      return "current" as const;
    } catch (error) {
      if (place || !(error instanceof WorldOwnerUnavailableError)) throw error;
    }
    const clock = await withCommandOwner(connection, (owner) =>
      owner.reader.clockOwner(scope, undefined, undefined, undefined, true),
    );
    if (
      clock?.policy.running &&
      clock.sealedDeadline !== undefined &&
      clock.sealedDeadline <= BigInt(now())
    )
      throw new WorldCatchingUpError();
    if (clock !== undefined && clockDue(clock)) await privateWorlds.arrive(scope, context);
    return undefined;
  };
  return new RuntimeWorker(
    new TrustedRuntimeRequestAuthenticator(dependencies.authentication),
    {
      recordInspection: (inspection, status) =>
        withHyperdrivePostgreSqlClient(connection, (client) => inspection.record(client, status)),
      mcp: dependencies.mcp,
      mcpStrictlyPublic,
      identityLinking: dependencies.identityLinking,
      privateWorlds,
      playerMutes: (context, change) =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          playerMutes(client, context, change),
        ),
      worldNews: worldNews(
        (operation) => withHyperdrivePostgreSqlClient(connection, operation),
        installedPolicies,
        {
          keys: newsKeys(env),
          clientOrigins: clientOrigins(env.CLIENT_ORIGINS),
          arrive: privateWorlds.arrive,
        },
      ),
      connectionTickets: { secret: env.RUNTIME_SIGNING_SECRET ?? "" },
      personalDetails: sharedPersonalDetailsPort(env),
      speechReferral: speechReferral(env),
      safetyRules: rules,
      // A read under the Settings authorization: the installed pack is the world's, whatever the
      // timeline, so a branch read routes and materializes nothing.
      allowedMedia: async (scope, context) =>
        allowedMediaOf(await installedPolicies(scope, context)),
      guestMedia: async (scope, context) => guestMediaOf(await installedPolicies(scope, context)),
      bringing: async (scope, context) => bringingOf(await installedPolicies(scope, context)),
      bringingCap: bringCap,
      openedMedia: async (scope, context, event) => {
        const notice =
          playerMedia && playerMedia !== "invalid"
            ? await findersNotice(
                await playerMedia.bringing(scope, context),
                await playerMedia.searchable?.(scope, context),
                await playerMedia.expiresWithWorld?.(scope, context),
              )
            : undefined;
        const opened = await withHyperdrivePostgreSqlClient(connection, (client) =>
          openedMedia(client, worldAuthorization(context), scope, event, OPEN_WITHIN_S, notice),
        );
        if (opened?.assetId === undefined) return opened;
        const { entities = [] } = visitorPolicyOf(await installedPolicies(scope, context)) ?? {};
        return { ...opened, carried: carriesAsset(entities, opened.assetId) };
      },
      // Without the secret that names them no words are held apart, so none can be written.
      ...(env.RUNTIME_SIGNING_SECRET && {
        writings: { id: heldWordsId(env.RUNTIME_SIGNING_SECRET) },
      }),
      eraseTorn: async (thing) => {
        const ports = mediaGonePorts(env);
        if (ports) await finishDue(ports, thing);
      },
      ...(worldMedia && { worldMedia }),
      ...(afterTurn &&
        pendingLooks && {
          deferTextLook(scope, context, look) {
            const player = context.principalId;
            const previous = pendingLooks.get(player);

            const work: Promise<void> = afterAnswer(async () => {
              try {
                await afterTurn;
                await previous;
                await withHyperdrivePostgreSqlClient(connection, (client) =>
                  rememberLook(client, scope, context, look, undefined),
                );
              } finally {
                if (pendingLooks.get(player) === work) pendingLooks.delete(player);
              }
            }).catch(() => undefined);
            pendingLooks.set(player, work);
          },
        }),
      comparisonPending: () => comparisonPending,
      rememberLook: async (scope, context, look, audio) => {
        await pendingLooks?.get(context.principalId);
        return withHyperdrivePostgreSqlClient(connection, (client) =>
          rememberLook(client, scope, context, look, audio),
        );
      },
      turnChoices: (scope, context, choices) =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          turnChoices(client, scope, context, choices),
        ),
      appealMedia: (scope, sender, token, submit) =>
        playerMediaStore((run) => withHyperdrivePostgreSqlClient(connection, run), scope, 0).appeal(
          token,
          sender,
          submit,
        ),
      playerMedia,
      sceneConnection: async (scope, context, interest, credentialPrincipal) => {
        // The scene shows each change as it comes, so a world still catching up is no reason to wait.
        await privateWorlds.arrive(scope, context).catch((error: unknown) => {
          if (!(error instanceof WorldCatchingUpError)) throw error;
        });
        const canonical = await dependencies.canonical.loadReadyRuntimeState(context, scope);
        const assertion = await signSceneJoin(env.RUNTIME_SIGNING_SECRET ?? "", {
          principalId: credentialPrincipal,
          audience: { ...scope, privacyClass: "public_scene", interest },
          protocol: "clockgrove.scene.v1",
          authorityEpoch: canonical.authorityEpoch,
          callerKind: context.callerKind,
          authentication: context.authentication,
          // The card's Talk reports what Talk will answer; the facts themselves stay at the edge.
          ...(isWorldOnlooker(context) || freeTextRefusal(context, rules) !== undefined
            ? { talkRefused: true }
            : {}),
        });
        const route = await runtimeRouteName("space", scope);
        const stub = ownerObject(env, env.SPACE_DO, route);
        if (stub.fetch === undefined) return new Response(null, { status: 503 });
        return stub.fetch(
          new Request("https://scene.internal/v1/projection", {
            headers: {
              upgrade: "websocket",
              "sec-websocket-protocol": "clockgrove.scene.v1",
              [SCENE_JOIN_HEADER]: assertion,
            },
          }),
        );
      },
      journal: dependencies.journal,
      ...(conversations === undefined
        ? {}
        : {
            conversations,
            prepareConversationPartition: async (context, scope) => {
              await physicalCommandRoute(env, context, scope, "runtime:world-observe", true);
            },
            deliveries: (operation) => withGovernedDelivery(env, operation),
            readActorMute: (input, context) =>
              withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
                new PostgreSqlActorMutes(client).read(
                  worldAuthorization(context),
                  input,
                  input.actorId,
                  input.sessionId,
                ),
              ),
            turns: composeTurnOwners(env),
            activations: composeActivationOwners(env),
          }),
      ...(runs === undefined ? {} : { runs }),
      ...(usage === undefined ? {} : { usage }),
      ...(journalPages === undefined ? {} : { journalPages }),
      ...(graphTraversal === undefined ? {} : { graphTraversal }),
      ...(usageWebhooks === undefined ? {} : { usageWebhooks }),
      refereeBudgets: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlUsageInspector(client).setReferee(input, context),
          ),
        deny: (input, principalId, denial, correlationId) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlUsageInspector(client).deny(input, principalId, denial, correlationId),
          ),
      },
      ...(usageBudgets === undefined ? {} : { usageBudgets }),
      ...(usageAdmissionHooks === undefined ? {} : { usageAdmissionHooks }),
      ...(worldModes === undefined ? {} : { worldModes }),
      previewActivity: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlUsageInspector(client).setPreviewActivity(input, context),
          ),
        deny: (input, principalId, denial, correlationId) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlUsageInspector(client).deny(input, principalId, denial, correlationId),
          ),
      },
      ...(worldOffers === undefined ? {} : { worldOffers }),
      ...(ingestion === undefined ? {} : { ingestion }),
      ...(ingestionDeletion === undefined ? {} : { ingestionDeletion }),
      ...(cognition === undefined ? {} : { cognition }),
      changeViewedSpace: (request, authorize) =>
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          new PostgreSqlViewedSpaceReader(client, composeWorldOwnerReader(env, client)).change(
            request,
            authorize,
          ),
        ),
      startAuthoringWorkflow: (input, context, mode) =>
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (storeClient) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (effectsClient) =>
            startAuthoringWorkflow(
              storeClient,
              effectsClient,
              composeRuntime(env).authentication.world,
              input,
              context,
              mode
                ? {
                    mode,
                    dispatch: (request, release) =>
                      dispatchAuthoringWorkflow(env.AUTHORING_WORKFLOW, request, mode, release),
                  }
                : undefined,
            ),
          ),
        ),
      authoringWorkflow: (input, context) =>
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          readAuthoringWorkflow(client, input, context),
        ),
      observation: {
        residentHistory: (input, context) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlResidentHistoryReader(
              client,
              composeWorldOwnerReader(env, client),
              composeBranchTimelines(env, client),
            ).read(input, context),
          ),
        ecology: (scope, context) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlLivingSceneReader(composeWorldOwnerReader(env, client)).ecology(
              scope,
              context,
            ),
          ),
        structuralRelationships: (scope, context) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlLivingSceneReader(
              composeWorldOwnerReader(env, client),
            ).structuralRelationships(scope, context),
          ),
        speaker: (input, context, guestRoom) =>
          visit
            ? addressedResident(input, context, guestRoom, visit.looks)
            : Promise.resolve(undefined),
        select: (input, context, guestRoom) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlEntitySelectionReader(
              client,
              composeWorldOwnerReader(env, client),
              composeBranchTimelines(env, client),
            ).select(input, context, BigInt(now()), guestRoom),
          ),
        observe: (scope, context) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlLivingSceneReader(composeWorldOwnerReader(env, client)).observe(
              scope,
              context,
            ),
          ),
        state: (scope, context) =>
          withHyperdrivePostgreSqlClient(
            env.HYPERDRIVE?.connectionString ?? "",
            async (client) =>
              (
                await new PostgreSqlLivingSceneReader(
                  composeWorldOwnerReader(env, client),
                ).hydrateObserved(scope, context)
              ).stored.document.state,
          ),
        status: (scope, context) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlWorldStatusReader(
              client,
              composeWorldOwnerReader(env, client),
              composeBranchTimelines(env, client),
            ).read(scope, context),
          ),
        dayFeed: (scope, day, context) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlWorldStatusReader(
              client,
              composeWorldOwnerReader(env, client),
              composeBranchTimelines(env, client),
            ).readDay(scope, day, context),
          ),
        summary: (scope, context, readThroughEventId, afterEventId) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlAwaySummaryReader(
              client,
              composeWorldOwnerReader(env, client),
              composeArtifactStore(env, client),
              dependencies.authentication.physicalReadWorld ?? dependencies.authentication.world,
            ).read(scope, context, readThroughEventId, afterEventId),
          ),
        marks: (request, context) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            new PostgreSqlFlashbackMarksReader(
              client,
              composeWorldOwnerReader(env, client),
              composeBranchTimelines(env, client),
            ).read(request, context),
          ),
      },
      moderate: async (asked, caller, request) => {
        const { scope, context } =
          request.operation === "report"
            ? await atHome(env, asked, caller)
            : { scope: asked, context: caller };
        return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          moderate(new PostgreSqlVisitorModeration(client), scope, context, request, (target) =>
            reportEvidence(
              client,
              composeWorldOwnerReader(env, client),
              composeArtifactStore(env, client),
              scope,
              context,
              target,
            ),
          ),
        );
      },
      // Directory functions expose only the principal’s observable scopes.
      worldDirectory: (principalId) => {
        return withHyperdrivePostgreSqlClient(connection, (client) =>
          readWorldDirectory(client, principalId),
        );
      },
      worldReadiness: (principalId, scope) => {
        return withHyperdrivePostgreSqlClient(connection, (client) =>
          readWorldReadiness(client, principalId, scope),
        );
      },
      flashback: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlFlashbackReader(
              client,
              new PostgreSqlCausalInspector(client, composeBranchTimelines(env, client)),
              {
                artifacts: composeArtifactStore(env, client),
                decodeResource,
              },
              composeWorldOwnerReader(env, client),
              composeBranchTimelines(env, client),
            ).inspect(input, context),
          ),
        deny: (input, principalId, denial, correlationId) =>
          inspector((owner) => owner.deny(input, principalId, denial, correlationId)),
      },
      ...composePolicyBindings(env),
      inspector: {
        inspect: (input, context) => inspector((owner) => owner.inspect(input, context)),
        recordedWhy: (input, context) =>
          inspector((owner) => owner.recordedWhy(input, context, { includeOpening: true })),
        deny: (input, principalId, denial, correlationId) =>
          inspector((owner) => owner.deny(input, principalId, denial, correlationId)),
      },
      preparePreviewExperiment: (input, parent) =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          preparePreviewExperiment(client, composeArtifactStore(env, client), input, parent),
        ),
      copyPoint: (commandId, parent) =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          new PostgreSqlTimelineForks(client, {
            artifacts: composeArtifactStore(env, client),
          }).copyPoint(parent, commandId),
        ),
      closeCopy: (child, parent) =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          composeBranchTimelines(env, client).closeCopy(parent, child),
        ),
      forkAt: (input, parent) =>
        withHyperdrivePostgreSqlClient(connection, async (client) => {
          const forks = new PostgreSqlTimelineForks(client, {
            artifacts: composeArtifactStore(env, client),
          });
          return forks.openCopy(parent, input);
        }),
      forkPreviewPair: (input, parent) =>
        withHyperdrivePostgreSqlClient(connection, (client) =>
          new PostgreSqlTimelineForks(client, {
            artifacts: composeArtifactStore(env, client),
          }).forkPair(parent, input),
        ),
      fastForwardPreview: (input, parent, branches, runFixture) =>
        fastForwardPreviewPair(input, parent, branches, {
          ...(runFixture ? { runFixture } : {}),
          settle: async (input, parent, fence) => {
            const route = await physicalCommandRoute(
              env,
              branches[1],
              { ...input.scope, timelineId: input.previewTimelineId },
              "runtime:world-command",
              true,
            );
            await withHyperdrivePostgreSqlClient(connection, (client) =>
              settlePreviewRun(client, input, parent, route, fence, ruleExecutionEnabled(env)),
            );
          },
          control: async (input, parent, preview, fence, opening) => {
            const route = await physicalCommandRoute(
              env,
              preview,
              { ...input.scope, timelineId: input.previewTimelineId },
              "runtime:world-command",
              true,
            );
            return withHyperdrivePostgreSqlClient(connection, (client) =>
              controlPreviewRun(client, input, parent, route, fence, opening),
            );
          },
          firstMaterial: (input, context) =>
            withCommandOwner(connection, (owner) =>
              owner.firstPreviewMaterial(
                input,
                context,
                previewArtifactStores(env),
                ruleExecutionEnabled(env),
              ),
            ),
          materialTarget: async (input, parent, preview, fence, proposal) => {
            const route = await physicalCommandRoute(
              env,
              preview,
              { ...input.scope, timelineId: input.previewTimelineId },
              "runtime:world-command",
              true,
            );
            return withHyperdrivePostgreSqlClient(connection, (client) =>
              previewMaterialTarget(client, input, parent, route, fence, proposal),
            );
          },
          preparePair: (input, context) =>
            withHyperdrivePostgreSqlClient(connection, (client) =>
              new PostgreSqlPreviewComparison(client).prepare(input, context),
            ),
          prepareCommand: async (scope, context, id, build) => {
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
            return withCommandOwner(connection, (owner) =>
              owner.prepareBuilt(scope, context.principalId, id, build, {
                correlationId: context.correlationId,
              }),
            );
          },
          submit: (input, context) => submitOwnedWorldCommand(env, input, context),
        }),
      previewComparison: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlPreviewComparison(client, (context, scope, hash, to) =>
              withHyperdrivePostgreSqlClient(connection, (history) =>
                composeBranchTimelines(env, history).comparisonHistory(context, scope, hash, to),
              ),
            ).inspect(input, context),
          ),
        deny: (input, principalId, denial, correlationId) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlPreviewComparison(client).deny(input, principalId, denial, correlationId),
          ),
      },
      residentBeliefs: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlResidentBeliefsInspector(
              client,
              composeWorldOwnerReader(env, client),
            ).inspect(input, context),
          ),
        deny: (input, principalId, denial, correlationId) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlResidentBeliefsInspector(client).deny(
              input,
              principalId,
              denial,
              correlationId,
            ),
          ),
      },
      actorHousehold: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlActorHouseholdInspector(client).inspect(input, context),
          ),
        deny: (input, principalId, denial, correlationId) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlActorHouseholdInspector(client).deny(
              input,
              principalId,
              denial,
              correlationId,
            ),
          ),
      },
      ruleFirings: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlRuleFiringInspector(client).inspect(input, context),
          ),
        deny: (input, principalId, denial, correlationId) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlRuleFiringInspector(client).deny(
              input,
              principalId,
              denial,
              correlationId,
            ),
          ),
      },
      decisionCognition: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlDecisionCognitionInspector(client, () =>
              composePrivateArtifactStore(env, client),
            ).inspect(input, context),
          ),
        deny: (input, principalId, denial, correlationId) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlDecisionCognitionInspector(client).deny(
              input,
              principalId,
              denial,
              correlationId,
            ),
          ),
      },
      viewTrace: {
        inspect: (input, context) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlClientViewInspector(client, composeWorldOwnerReader(env, client)).inspect(
              input,
              context,
            ),
          ),
        deny: (input, principalId, denial, correlationId) =>
          withHyperdrivePostgreSqlClient(connection, (client) =>
            new PostgreSqlClientViewInspector(client, composeWorldOwnerReader(env, client)).deny(
              input,
              principalId,
              denial,
              correlationId,
            ),
          ),
      },
      runtimeState: {
        inspect: (input, context) => runtimeState((owner) => owner.inspect(input, context)),
        deny: (input, principalId, denial, correlationId) =>
          runtimeState((owner) => owner.deny(input, principalId, denial, correlationId)),
      },
      operator: {
        inspect: (input, context) => operator((owner) => owner.act(input, context)),
        deny: (input, principalId, denial, correlationId) =>
          operator((owner) => owner.deny(input, principalId, denial, correlationId)),
      },
      livingReport: (context, input) =>
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          storeLivingReport(client, context, input),
        ),
      worldCommands: {
        ...(visit && { loadJoin: visit.loadJoin }),
        claimOpening: (scope, context, premise) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            claimGuestOpening(client, worldAuthorization(context), scope, premise),
          ),
        look: async (asked, caller, remember, onWorld, onLeader, news, targets, stored) => {
          const { scope, context } = await atHome(env, asked, caller);
          // A joined snapshot taken during a deferred write may be stale even if
          // that write finishes before rendering. Compare on the locked row then.
          comparisonPending ||= !!pendingLooks?.has(context.principalId);
          if (historyClient.getStore() && !remember && !news && !targets) {
            return historyOwner((owner) =>
              owner.look(
                scope,
                context,
                new KeptLooks(() => undefined),
                hasMemberPlay(env),
                undefined,
                undefined,
                undefined,
                onWorld,
                onLeader,
              ),
            );
          }
          // A sequence continuing across a passage needs the arrival check on
          // the destination owner before it can ask for that player's next menu.
          const local = placeFor(scope);
          const crossing = visit && !local;
          if (!stored && !scope.timelineId.startsWith("branch:") && (!crossing || onWorld)) {
            const read = () =>
              local
                ? local
                    .lookAround(
                      scope,
                      context,
                      undefined,
                      undefined,
                      remember,
                      false,
                      !!onWorld,
                      news,
                      targets,
                    )
                    .then(unwrapWorldCommandRpc)
                : lookFromOwner(env, scope, context, remember, !!onWorld, news);
            const look = () => (news && consume ? consume(read) : read());
            // Another player's act or join can leave the place more time to live through meanwhile.
            const until = performance.now() + PLAYED_TIME_WAIT_MS;
            let reply = await look();
            while (reply.rested) {
              if (performance.now() >= until) throw new WorldCatchingUpError();
              await privateWorlds.arrive(scope, context);
              reply = await look();
            }
            if (local) observedPlace = await runtimeRouteName("space", scope);
            if (news && reply.news) news.value = reply.news;
            if (reply.world) onWorld?.(reply.world);
            if (reply.leader !== undefined) onLeader?.(reply.leader);
            return reply.look;
          }
          await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          return withCommandOwner(env, async (owner) =>
            owner.look(
              scope,
              context,
              undefined,
              hasMemberPlay(env),
              remember ? owner.lookCheckpoint(scope, context) : undefined,
              undefined,
              undefined,
              onWorld,
              onLeader,
            ),
          );
        },
        visitorContext: async (asked, caller, revision, history) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (revision !== "stored" && scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          const checks = admissionChecks();
          // A preview is read with its world's own authority, which a player's snapshot refuses.
          const live = !scope.timelineId.startsWith("branch:");
          if (live && checks && !history && revision === false && !historyClient.getStore()) {
            checks.historyRead = async (project) => {
              await livedThrough(scope, context);
              return withHyperdrivePostgreSqlClient(connection, (client) =>
                withHistorySnapshot(client, worldAuthorization(context), (scoped) =>
                  historyClient.run(scoped, project),
                ),
              );
            };
          }
          const current = revision === true && (await livedThrough(scope, context)) === "current";
          const first = preflight && !admissionChecks()?.joined && !history && revision === false;
          if (first) preflight = false;
          const forWords = first && visit?.words && !scope.timelineId.startsWith("branch:");
          return historyOwner(async (owner) => ({
            ...(await owner.visitorContext(
              scope,
              context,
              revision !== false,
              history,
              forWords
                ? (facts) => {
                    words = facts;
                  }
                : first
                  ? false
                  : undefined,
              visit?.confirm,
              revision === true && visit && placeFor(scope)
                ? (visit.currentRevision(scope) ?? (current ? "admitted" : undefined))
                : undefined,
            )),
            ...(words && revision === false && { partitionRevision: words.revision }),
            // Acts are asked, and their caller checked, for the room this was asked of.
            spaceId: asked.spaceId,
          }));
        },
        mediaSearch: async (asked, caller, words) => {
          const { scope, context } = await atHome(env, asked, caller);
          const index = await searchIndexFor(env, scope, context);
          if (!index)
            return {
              status: "unavailable",
              message: "Media search is unavailable. Try again later.",
            };
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          await livedThrough(scope, context);
          // Release each connection before asking the index. Never reuse a cached look.
          return searchVisitorMedia(
            words,
            () =>
              withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
                owner.mediaSearchView(scope, context),
              ),
            index.rankIn(scope.worldId),
          );
        },
        visitorMap: async (asked, caller) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          if (!historyClient.getStore()) await livedThrough(scope, context);
          return historyOwner(async (owner) => ({
            ...(await owner.visitorMap(scope, context)),
            spaceId: asked.spaceId,
          }));
        },
        visitorEvents: async (asked, caller, query) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          await livedThrough(scope, context);
          return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            readVisitorPage(
              client,
              composeWorldOwnerReader(env, client),
              composeArtifactStore(env, client),
              scope,
              context,
              query,
              env.RUNTIME_SIGNING_SECRET,
              env.WORLD_MEDIA,
            ),
          );
        },
        visitorAway: async (asked, caller) => {
          const { scope, context } = await atHome(env, asked, caller);
          await livedThrough(scope, context);
          return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            withVisitorSnapshot(client, worldAuthorization(context), (snapshot) =>
              snapshotOwner(snapshot).visitorAway(scope, context),
            ),
          );
        },
        visitorPlot: async (asked, caller, query) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          await livedThrough(scope, context);
          return withCommandOwner(env, (owner) => owner.visitorPlot(scope, context, query));
        },
        visitorGames: async (asked, caller) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          if (!historyClient.getStore()) await livedThrough(scope, context);
          return historyOwner((owner) => owner.visitorGames(scope, context));
        },
        visitorHintHistory: async (asked, caller, before) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-observe", true);
          return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            hintHistory(
              client,
              worldAuthorization(context),
              scope,
              context.worldMembershipId,
              context.personaId,
              before,
            ),
          );
        },
        visitorHint: async (asked, caller, level, gameId, backTo, preview) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          await livedThrough(scope, context);
          return withCommandOwner(env, (owner) =>
            owner.visitorHint(
              scope,
              context,
              level,
              gameId,
              backTo,
              () => refereeModel(env)?.words,
              preview,
            ),
          );
        },
        visitorWorld: async (asked, caller) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          return historyOwner((owner) => owner.visitorWorld(scope, context));
        },
        visitorTurn: async (asked, caller, painting) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          await livedThrough(scope, context);
          return withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
            owner.visitorTurn(scope, context, painting),
          );
        },
        visitorLeft: async (asked, caller, target, before) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          await livedThrough(scope, context);
          return withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
            owner.visitorLeft(
              scope,
              context,
              (client) => composeArtifactStore(env, client),
              target,
              before,
            ),
          );
        },
        notebook: async (asked, caller, query) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (scope.timelineId.startsWith("branch:"))
            await physicalCommandRoute(env, context, scope, "runtime:world-command", true);
          if (!historyClient.getStore()) await livedThrough(scope, context);
          const project = (client: PostgreSqlClient) =>
            readNotebook(
              client,
              composeWorldOwnerReader(env, client),
              composeArtifactStore(env, client),
              scope,
              context,
              query,
            );
          const current = historyClient.getStore();
          return current
            ? project(current)
            : withHyperdrivePostgreSqlClient(connection, (client) =>
                scope.timelineId.startsWith("branch:")
                  ? project(client)
                  : withHistorySnapshot(client, worldAuthorization(context), project),
              );
        },
        playerMentions: async (asked, caller) => {
          const { scope, context } = await atHome(env, asked, caller);
          const authorization = worldAuthorization(context);
          return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, () =>
              playerMentions(client, scope),
            ),
          );
        },
        // A shared guest plays only the live timeline it was admitted to.
        guestPerceptions: async (asked, caller, again, history) => {
          const { scope, context } = await atHome(env, asked, caller);
          if (!historyClient.getStore() && (!again || !("peek" in again && again.stored)))
            await livedThrough(scope, context);
          const project = (client: PostgreSqlClient) =>
            readGuestPerceptions(
              client,
              composeWorldOwnerReader(env, client),
              composeArtifactStore(env, client),
              scope,
              context,
              again,
              history,
              env.WORLD_MEDIA,
            );
          const current = historyClient.getStore();
          if (current) return project(current);
          const read = () =>
            withHyperdrivePostgreSqlClient(connection, (connection) =>
              again && "latest" in again
                ? withHistorySnapshot(connection, worldAuthorization(context), project)
                : project(connection),
            );
          return consume && (!again || "entering" in again) ? consume(read) : read();
        },
        prepare: (input, principalId, screening, authorize) => {
          const fresh =
            input.freshWords &&
            words &&
            !screening?.sensitive &&
            // A signed-in account can be playing as the guest it claimed.
            (words.installation.principalId === principalId ||
              playDestination(input.scope, principalId)?.player ===
                words.installation.principalId) &&
            words.installation.worldId === input.scope.worldId &&
            words.installation.tenantId === input.scope.tenantId
              ? words
              : undefined;
          if (fresh && !screening?.judgeCall) {
            // History omits sealed warnings. Authenticate them in prepare, keeping
            // the prefetched context for the rest of this fresh attempt.
            const { confirmCommandId } = input.command.payload as { confirmCommandId?: string };
            if (
              confirmCommandId === undefined ||
              fresh.wordHistory.warning?.commandId === confirmCommandId
            )
              return Promise.resolve({ tenantMember: true, ready: true, ...fresh });
          }
          return withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
            owner.prepare(
              input,
              principalId,
              screening,
              fresh,
              playerJournalAccess(env, authorize),
            ),
          );
        },
        deny: (input, principalId, denial) =>
          withCommandOwner(
            env.HYPERDRIVE?.connectionString ?? "",
            (owner) => owner.deny(input, principalId, denial),
            analyticsEngineMetrics(env.METRICS),
          ),
        prepareBuilt: (scope, principalId, commandId, build, options, authorize) =>
          withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
            owner.prepareBuilt(
              scope,
              principalId,
              commandId,
              build,
              options,
              playerJournalAccess(env, authorize),
            ),
          ),
        previewVisitor: async (input, context, placed) => {
          const { scope } = input;
          if (!placed && scope.timelineId.startsWith("branch:"))
            throw new AuthorizationRefusedError("branch command required");
          const home = await commandHome(env, scope, context, placed);
          return withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
            owner.previewVisitor(
              {
                ...input,
                scope: home.scope,
                ...(home.scope.spaceId !== scope.spaceId && { room: scope.spaceId }),
              },
              home.context,
              (client) => composeArtifactStore(env, client),
            ),
          );
        },
        submitUnheard: submit,
        submit,
        plainLine: (scope, context, actorId) => {
          const door = playDestination(scope, context.principalId);
          const prepared = door?.preparation;
          const installation =
            prepared?.tenantMember && prepared.installation && door?.player === context.principalId
              ? { ...prepared.installation, principalId: context.principalId }
              : undefined;
          return withHyperdrivePostgreSqlClient(connection, (client) =>
            readPlainLine(client, worldAuthorization(context), scope, actorId, installation),
          );
        },
        saidBefore: (context, said, actorId, claims) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            residentLinesBefore(client, worldAuthorization(context), said, actorId, claims),
          ),
        authoredSensitiveValues: (scope, context) =>
          withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
            owner.authoredSensitiveValues(worldAuthorization(context), scope),
          ),
      },
      getSpace(routeName: string, scope: RuntimeScope): PortableSpaceDO {
        const stub = ownerObject(env, env.SPACE_DO, routeName);
        // The portable binding names a concrete shell. Only this provider seam
        // adapts its two used methods to RPC; no portable signature is changed.
        return {
          initialize: async (context) =>
            unwrapWorldCommandRpc(await callWorldOwner(() => stub.initialize(scope, context))),
          // Owner refusals cross RPC as typed replies; class identity does not survive it.
          submitNoOp: async (context, input, disposition) =>
            unwrapWorldCommandRpc(
              await callWorldOwner(() =>
                stub.submitNoOp(
                  scope,
                  context,
                  input,
                  disposition,
                  currentTrace()?.traceId,
                  currentTrace()?.spanId,
                ),
              ),
            ),
        } as PortableSpaceDO;
      },
    },
    dependencies.logger,
  );
}

async function runtimeFetch(request: Request, env: RuntimeEnvironment): Promise<Response> {
  // Only the local launcher supplies wall-clock control.
  if (new URL(request.url).pathname === LOCAL_WALL_ADVANCE_ROUTE)
    return Response.json({ error: "local_clock_unavailable" }, { status: 404 });
  if (new URL(request.url).pathname === LOCAL_CLOCK_ADVANCE_ROUTE) {
    if (env.PROVIDER_ENVIRONMENT !== "local")
      return Response.json({ error: "local_clock_unavailable" }, { status: 404 });
    return handleLocalClockAdvance(request, {
      authentication: composeRuntime(env).authentication,
      advance: async (scope, context, target) => {
        const canonical = await withCommandOwner(env.HYPERDRIVE?.connectionString ?? "", (owner) =>
          owner.reader.route(worldAuthorization(context), scope),
        );
        const canonicalScope = { ...scope, spaceId: canonical.spaceId };
        const route = await runtimeRouteName("space", canonicalScope);
        const stub = ownerObject(env, env.SPACE_DO, route);
        if (stub.advanceLocalClock === undefined)
          throw new Error("local clock advance unavailable");
        // Called on the stub itself: an RPC method taken off its stub is not callable.
        return unwrapWorldCommandRpc(
          await callWorldOwner(() =>
            stub.advanceLocalClock!(
              canonicalScope,
              { ...context, spaceId: canonical.spaceId },
              target,
              currentTrace()?.traceId,
              currentTrace()?.spanId,
            ),
          ),
        );
      },
    });
  }
  const dependencies = composeRuntime(env);
  const pathname = new URL(request.url).pathname;
  const load =
    pathname === "/v1/runtime/qualification/wave3/load/hotSpace"
      ? "hotSpace"
      : pathname === "/v1/runtime/qualification/wave3/load/catchUpStorm"
        ? "catchUpStorm"
        : undefined;
  const scenario = pathname === "/v1/runtime/qualification/wave8/scenarios";
  const demo = pathname === "/v1/runtime/qualification/wave8/demo";
  const wave8 = demo || scenario;
  const services = pathname === "/v1/runtime/qualification/wave3/services";
  const startDeployment = pathname === "/v1/runtime/qualification/wave3/deployment/start";
  const deployment =
    startDeployment || pathname === "/v1/runtime/qualification/wave3/deployment/finish";
  const startRoutes =
    startDeployment || pathname === "/v1/runtime/qualification/wave3/routes/start";
  const placement = pathname === "/v1/runtime/qualification/busy-place/placement";
  const creation = OWNER_PLACEMENT_PROBE.exec(pathname)?.[1];
  if (
    placement ||
    creation ||
    load ||
    wave8 ||
    services ||
    pathname === "/v1/runtime/qualification/wave2" ||
    deployment ||
    startRoutes ||
    pathname === "/v1/runtime/qualification/wave3/routes/finish"
  ) {
    const staging =
      env.PROVIDER_ENVIRONMENT === "staging" &&
      env.RUNTIME_ORIGIN === "https://staging.clockgrove.dev";
    if (!staging && env.PROVIDER_ENVIRONMENT !== "local")
      return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const owner = await qualificationOwner(
      scenario ? request.clone() : request,
      new TrustedRuntimeRequestAuthenticator(dependencies.authentication),
      staging,
    ).catch(() => undefined);
    if (
      !owner ||
      (wave8 && !owner.context.grants.some((grant) => grant === "runtime:world-command"))
    )
      return Response.json({ error: "qualification_refused" }, { status: 403 });
    try {
      if (placement)
        return Response.json(
          {
            ...(await qualifyPlacement(owner, (name) => ownerObject(env, env.SPACE_DO, name))),
            locationHint: env.DURABLE_OBJECT_LOCATION_HINT,
          },
          { headers: { "cache-control": "no-store" } },
        );
      if (creation)
        return Response.json(
          creation === "caller"
            ? await runtimeConnection(env)(compareDatabaseFlights)
            : await qualifyOwnerPlacement(owner, (name) =>
                durableObject(env, env.SPACE_DO, name, creation),
              ),
          { headers: { "cache-control": "no-store" } },
        );
      if (load || services || wave8) {
        const candidate = request.headers.get("x-qualification-candidate");
        const version = serviceVersion(env);
        if (!candidate || !/^[a-f0-9]{40}$/u.test(candidate) || !version)
          throw new Error("Missing qualification identity");
        if (wave8) {
          const live = await withHyperdrivePostgreSqlClient(
            env.HYPERDRIVE?.connectionString ?? "",
            (client) => liveDemoScope(client, owner),
          );
          if (!live) return Response.json({ error: "qualification_refused" }, { status: 403 });
          const result = scenario
            ? await withHyperdrivePostgreSqlClient(
                env.HYPERDRIVE?.connectionString ?? "",
                (client) => qualifyScenario(request, client, owner.scope.tenantId),
              )
            : await qualifyDemo(owner, staging ? env : undefined, runtimeConnection(env));
          return Response.json(
            { candidate, version, ...result },
            { headers: { "cache-control": "no-store" } },
          );
        }
        if (load) {
          const space = durableObject(env, env.SPACE_DO, LOAD_PROBE);
          if (!space.qualificationLoad) throw new Error("Missing load probe");
          const result = await space.qualificationLoad(owner, load, version);
          return Response.json({ candidate, version, load, ...result });
        }
        const hyperdrive = await qualifyHyperdrive(
          (operation) =>
            withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation),
          staging,
        );
        const observations = await runServiceProbe(
          durableObject(env, env.SPACE_DO, SERVICE_PROBE),
          version,
          env.WORLD_REACTIONS_QUEUE,
        );
        return Response.json({ candidate, version, hyperdrive, ...observations });
      }
      if (pathname !== "/v1/runtime/qualification/wave2") {
        const routes = await qualifyRoutes(
          owner,
          request.headers.get("x-qualification-candidate"),
          startRoutes,
          staging ? env.QUALIFICATION_VERSION?.id : "hosted only",
          (name) => ownerObject(env, env.SPACE_DO, name),
        );
        return Response.json(
          deployment
            ? await qualifyDeployment(
                env.TRANSFER_RECOVERY_WORKFLOW,
                routes.current,
                startDeployment,
                staging ? undefined : localWorkflowCheckpoint,
              )
            : { ...routes, locationHint: env.DURABLE_OBJECT_LOCATION_HINT },
          { headers: { "cache-control": "no-store" } },
        );
      }
      const bucket = env.ARTIFACTS_BUCKET;
      if (!bucket) return new Response(null, { status: 503 });
      const result = await withHyperdrivePostgreSqlClient(
        env.HYPERDRIVE?.connectionString ?? "",
        (client) =>
          qualifyArtifactSpill(
            client,
            worldAuthorization(owner.context),
            owner.scope,
            bucket,
            (transaction) => composeArtifactStore(env, transaction),
          ),
      );
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      console.error(
        qualificationFailure(pathname.replace("/v1/runtime/qualification/", ""), error),
      );
      return Response.json({ error: "qualification_failed" }, { status: 500 });
    }
  }
  if (isEffectRoute(new URL(request.url).pathname)) {
    const configuration = dependencies.researchConfiguration;
    const research = dependencies.research;
    const hosted = env.PROVIDER_ENVIRONMENT !== "local";
    // composeGuardedResearch returns a hosted service only for validated fixture staging.
    if (!configuration || !research || (hosted && !configuration.withRuntimeClient))
      return Response.json({ error: "effect_controls_unavailable" }, { status: 503 });
    return handleEffectEndpoint(request, {
      authentication: dependencies.authentication,
      research,
      operatorOnly: hosted,
      configuration: {
        artifacts: configuration.artifacts,
        withClient: hosted ? configuration.withRuntimeClient! : configuration.withClient,
      },
      wake: async (target) => {
        const route = await runtimeRouteName(
          "actor-agent",
          target.scope,
          decodeOpaqueId(target.actorId, "SubjectId"),
        );
        await ownerObject(env, env.ACTOR_AGENT_DO, route).toolCompleted(
          target,
          currentTrace()?.traceId,
          currentTrace()?.spanId,
        );
      },
    });
  }
  const worker = runtimeWorker(env, dependencies);
  if (pathname === APP_TURN && request.method === "POST") {
    return appTurn(
      request,
      (member) => {
        const games = internalGuests(env, member);
        const retrySecret = env.RUNTIME_SIGNING_SECRET;
        if (games && retrySecret) return { games, retrySecret, visit: visitPlace(env, worker) };
        return undefined;
      },
      worker.authenticator,
    );
  }
  if (isWorldMcpRoute(new URL(request.url).pathname)) {
    const resourceURL = dependencies.worldMcpResourceURL;
    if (resourceURL === undefined)
      return Response.json({ error: "mcp_unavailable" }, { status: 503 });
    const authentication = dependencies.authentication.provider;
    const owners = env.MCP_OPERATOR_DO;
    const playGames = internalGuests(env, true);
    const checks = admissionChecks();
    if (checks && playGames && env.RUNTIME_SIGNING_SECRET) checks.request = request;
    return handleWorldMcpEndpoint(request, {
      resourceURL,
      authentication,
      authorizationServers: oidcIssuers(env),
      clientOrigins: clientOrigins(env.CLIENT_ORIGINS),
      admission: (verified) =>
        mcpAdmission(env, { provider: verified, mapping: dependencies.authentication.mapping }),
      application: (clientId) => ({
        play:
          playGames && env.RUNTIME_SIGNING_SECRET
            ? {
                games: playGames,
                visit: visitPlace(env, worker),
                runtime: (inner: Request) => worker.fetch(inner),
                retrySecret: env.RUNTIME_SIGNING_SECRET,
                entryHome: guestEntryHome(env),
                citations: guestCitations(env),
                apps: mcpApps(env.MCP_APPS, env.ASSETS_BUCKET),
              }
            : undefined,
        ...(owners &&
          webhookEndpoint(env) && {
            manageWebhook(input: Request, principalId: PrincipalId) {
              // SDK lease identity follows the verified principal across bearer rotation.
              const key = sha256Hex(new TextEncoder().encode(principalId));
              return durableObject(env, owners, `world-events-${key}`).manageWebhook(
                input,
                principalId,
              );
            },
          }),
        visitorLeaseOwner: (id) => durableObject(env, env.WORLD_DO, `visitor-webhook:${id}`),
        retainWebhookLease: waitUntil,
        newsKeys: newsKeys(env),
        fetch: (input: Request) => worker.fetch(input),
        ...(dependencies.worldMcpOwner && { owner: dependencies.worldMcpOwner }),
        submitCommand: (input: Request) => worker.fetchMcpCommand(input, clientId),
      }),
    });
  }
  return worker.fetch(request);
}

/**
 * The request budget's caller check: the world's trusted issuers verify the token as authentication
 * does (signature, issuer, audience, expiry), with no identity link needed to count it.
 */
export const verifyCaller =
  (env: RuntimeEnvironment, guest?: TrustedIssuerPort): CallerVerifier =>
  (credential) =>
    composeTrustedIssuers(env, async () => undefined, { guest }).verifyToken(credential);

/** A scene upgrade's caller check: its connection ticket, signed with the runtime's own secret. */
const verifyTicketCaller =
  (env: RuntimeEnvironment): CallerVerifier =>
  (ticket) =>
    connectionTicketCaller(env.RUNTIME_SIGNING_SECRET ?? "", ticket);

export const withPlayCalls = bindPlayCalls(withPlayConnection);

export default {
  fetch: withPlayCalls(async (request: Request, env: RuntimeEnvironment) => {
    runsBesideDatabase();
    const url = new URL(request.url);
    const games = env.GUEST_DO;
    // A caller with no credential plays as a guest; a preflight is answered by CORS below.
    const guestMcp =
      url.pathname === "/mcp" &&
      request.method !== "OPTIONS" &&
      !request.headers.has("authorization");
    // A world with no guests (no visitor policy) still refuses guest shared play plainly.
    const guestGames =
      games && (env as GuestEnvironment).GUEST_DEFINITION ? internalGuests(env) : undefined;
    // Defer the guest budget to the object that verifies the credential.
    if (isVisitorRoute(url.pathname)) {
      return (async () => {
        const refused = refusePlainHttp(request, env);
        if (refused !== undefined) return refused;
        const admitted = await admitGuestRequest(request, env, verifyCaller(env));
        if (admitted instanceof Response) return admitted;
        return serveVisitors(
          admitted,
          env,
          games && ((digest) => durableObject(env, games, digest)),
        );
      })();
    }
    return withRequestTrace(
      request,
      async () =>
        refusePlainHttp(request, env) ??
        withCors(request, clientOrigins(env.CLIENT_ORIGINS), async () => {
          const today = async (inner: Request) =>
            (await admitRequest(
              inner,
              env,
              verifyCaller(env, guestIssuer(env)),
              verifyTicketCaller(env),
            )) ?? runtimeFetch(inner, env);
          if (request.method === "POST" && url.pathname === MEDIA_OWNER_ROUTE) {
            const refused = await admitRequest(request, env);
            if (refused) return refused;
            const ports = mediaGonePorts(env);
            if (!ports) return Response.json({ error: "unavailable" }, { status: 503 });
            return answerMediaOwner(request, env.PLAYER_MEDIA_OWNER, ports.sql, (item) =>
              finishDue(ports, item),
            );
          }
          if (!guestMcp) return today(request);
          const program = request.headers.get(PROGRAM_HEADER);
          if (!guestGames) {
            // Admitted first, as every request is, and charged once: only a play_* call is
            // answered here, with the world's refusal; anything else is handed back unchanged to
            // today's path and its challenge.
            const refused = await admitRequest(
              request,
              env,
              verifyCaller(env),
              verifyTicketCaller(env),
              program,
            );
            if (refused !== undefined) return refused;
            const guest = await handleGuestMcpRequest(request, {
              ownOrigin: env.RUNTIME_ORIGIN ?? url.origin,
              clientOrigins: clientOrigins(env.CLIENT_ORIGINS),
            });
            return guest instanceof Response ? guest : runtimeFetch(guest, env);
          }
          const issuer = guestIssuer(env);
          const guest = await handleGuestMcpRequest(request, {
            admit: guestMcpAdmission(
              request,
              env,
              verifyCaller(env),
              issuer?.verify.bind(issuer),
              program,
            ),
            games: guestGames,
            visit: visitPlace(env),
            // Shared play's runtime calls, admitted above with the rest of the exchange; each
            // shared call is charged to the guest's own MCP budgets too.
            runtime: (inner) => runtimeFetch(inner, env),
            retrySecret: env.RUNTIME_SIGNING_SECRET,
            newsKeys: newsKeys(env),
            charge: guestMcpCharge(env),
            gazette: guestGazette(env),
            entryHome: guestEntryHome(env),
            citations: guestCitations(env),
            apps: mcpApps(env.MCP_APPS, env.ASSETS_BUCKET),
            ownOrigin: env.RUNTIME_ORIGIN ?? url.origin,
            clientOrigins: clientOrigins(env.CLIENT_ORIGINS),
          });
          if (guest instanceof Response) return guest;
          // Not a guest call: today's path answers it (its challenge), already admitted above.
          const headers = new Headers(guest.headers);
          headers.delete(ADMITTED_HEADER);
          return runtimeFetch(new Request(guest, { headers }), env);
        }),
    );
  }),
  async queue(batch: MessageBatch, env: RuntimeEnvironment): Promise<void> {
    const names = [
      env.WORLD_REACTIONS_QUEUE_NAME,
      env.COGNITIVE_INDEXING_QUEUE_NAME,
      env.EXTERNAL_EFFECTS_QUEUE_NAME,
    ];
    if (new Set(names).size !== names.length) throw new Error("queue names must be distinct");
    const { consumers, logger, research } = composeRuntime(env);
    const queue = new Map([
      [names[0], ["world-reactions", consumers.worldReactions, env.WORLD_REACTIONS_DLQ] as const],
      [
        names[1],
        ["cognitive-indexing", consumers.cognitiveIndexing, env.COGNITIVE_INDEXING_DLQ] as const,
      ],
      [
        names[2],
        ["external-effects", consumers.externalEffects, env.EXTERNAL_EFFECTS_DLQ] as const,
      ],
    ]).get(batch.queue);
    if (queue === undefined) throw new Error("unknown runtime queue");
    const [channel, consumer, dlq] = queue;
    const deliver = async (message: MessageBatch["messages"][number]) => {
      try {
        if (
          channel === "world-reactions" &&
          isServiceMessage(message.body) &&
          message.body.version === serviceVersion(env)
        ) {
          const result = await deliverServiceProbe(
            durableObject(env, env.SPACE_DO, SERVICE_PROBE),
            message.body,
            message.id,
            message.attempts,
            dlq,
            env,
          );
          if (result === "retry") message.retry({ delaySeconds: RETRY_SECONDS });
          else message.ack();
          return;
        }
        await withTrace({ traceId: freshTraceId() }, () =>
          consumer.consume(message.body, (value) => value),
        );
        // Acknowledgement always follows the durable consumption transaction and client cleanup.
        message.ack();
      } catch (error) {
        // Only transport identity is logged: untrusted envelope IDs and private bodies stay in
        // the access-controlled physical DLQ. No exception text or connection details are logged.
        const failureClass = queueFailureClass(error);
        logQueueDeliveryFailure(logger, channel, message.id, message.attempts, failureClass);
        const deadLetter = async () => {
          logQueueDeadLetter(logger, channel, message.id, message.attempts, failureClass);
          if (channel === "world-reactions")
            await recordDeadLetter(env, message.body, failureClass);
          if (channel === "external-effects" && research) {
            try {
              await research.deadLetter(
                decodeQueueEnvelope(message.body, (value) => value),
                failureClass,
              );
            } catch {
              /* Malformed data has no canonical source row. */
            }
          }
        };
        // A refused message never becomes valid: it goes to the channel's dead-letter queue on its
        // first attempt. If that send fails, the retry below keeps the message.
        if (failureClass === "malformed" || failureClass === "inconsistent") {
          try {
            if (dlq === undefined) throw new Error("dead-letter queue required");
            await dlq.send(message.body);
            await deadLetter();
            message.ack();
            return;
          } catch {
            /* Retried below: nothing is lost. */
          }
        }
        // The last attempt the consumer's `max_retries` allows, for every class (a refused message
        // whose DLQ send failed or whose `*_DLQ` binding is absent included): this retry
        // dead-letters it, so the record says why.
        if (message.attempts > QUEUE_MAX_RETRIES) await deadLetter();
        message.retry({ delaySeconds: queueRetryDelaySeconds(message.attempts) });
      }
    };
    // A reaction owns its own transactions and acknowledgement. A place still receives
    // the events within one command in order (deliverPlaceMessages).
    if (channel === "world-reactions") await Promise.all(batch.messages.map(deliver));
    else for (const message of batch.messages) await deliver(message);
  },
  scheduled(controller: { readonly cron: string }, env: RuntimeEnvironment) {
    return withTrace({ traceId: databaseWork()?.traceId ?? freshTraceId() }, () =>
      scheduledWork(controller, env),
    );
  },
};

async function scheduledWork(controller: { readonly cron: string }, env: RuntimeEnvironment) {
  // Snapshot maintenance has its own trigger, so its own invocation and limits.
  if (controller.cron === runtimeBindingManifest.crons.snapshots) {
    const [snapshots, journals] = await Promise.allSettled([
      sweepPartitionSnapshots(env),
      auditJournals(env),
    ]);
    if (snapshots.status === "rejected") throw snapshots.reason;
    if (journals.status === "rejected") throw journals.reason;
    return { snapshots: snapshots.value, journals: journals.value };
  }
  // Independent recoveries: one failing does not stop the others.
  const [
    reactions,
    provisioning,
    catchUp,
    research,
    usageWebhooks,
    ingestion,
    embeddings,
    moderationRetention,
    deletedMedia,
    playerMedia,
    expiredWorlds,
    withdrawals,
    searchSweep,
    newsSignals,
    erasureWebhooks,
  ] = await Promise.allSettled([
    processWorldReactionDispatches(env),
    reconcileOpenWorldProvisioning(env),
    reconcileOpenWorldCatchUp(env),
    runResearchSweeps(composeRuntime(env).research?.sweep),
    deliverUsageWebhooks(env),
    reconcileOpenIngestion(env),
    reconcileCognitiveEmbeddings(env),
    retireModerationRecords(env),
    sweepDeletedMedia(env),
    recoverPlayerMedia(env),
    expireKeptWorlds(env),
    syncWithdrawals(env),
    syncMediaSearch(env),
    signalNews(env),
    deliverErasureWebhooks(env),
  ]);
  if (reactions.status === "rejected") throw reactions.reason;
  if (provisioning.status === "rejected") throw provisioning.reason;
  if (catchUp.status === "rejected") throw catchUp.reason;
  if (research.status === "rejected") throw research.reason;
  if (usageWebhooks.status === "rejected") throw usageWebhooks.reason;
  if (ingestion.status === "rejected") throw ingestion.reason;
  if (embeddings.status === "rejected") throw embeddings.reason;
  if (moderationRetention.status === "rejected") throw moderationRetention.reason;
  if (deletedMedia.status === "rejected") throw deletedMedia.reason;
  if (playerMedia.status === "rejected") throw playerMedia.reason;
  if (expiredWorlds.status === "rejected") throw expiredWorlds.reason;
  if (withdrawals.status === "rejected") throw withdrawals.reason;
  if (erasureWebhooks.status === "rejected") throw erasureWebhooks.reason;
  if (newsSignals.status === "rejected") throw newsSignals.reason;
  return {
    reactions: reactions.value,
    provisioning: provisioning.value,
    catchUp: catchUp.value,
    research: research.value,
    usageWebhooks: usageWebhooks.value,
    ingestion: ingestion.value,
    embeddings: embeddings.value,
    moderationRetention: moderationRetention.value,
    deletedMedia: deletedMedia.value,
    expiredWorlds: expiredWorlds.value,
    withdrawals: withdrawals.value,
    searchSweep: searchSweep.status,
    newsSignals: newsSignals.value,
  };
}

/**
 * Consumer retry delay: 1 s doubling per attempt, capped at 60 s. Decision: 60 s because the
 * database then answers within a minute of recovering, while a failover of minutes costs few retries.
 */
export function queueRetryDelaySeconds(attempt: number): number {
  return Math.min(60, 2 ** (attempt - 1));
}

/**
 * Every runtime Queue consumer's `max_retries` in `infra/wrangler/*.json`, which
 * `infra/check-configuration.mjs` pins to 30. Decision: 30 because the delays after attempts 1 to 30
 * total 1+2+4+8+16+32 = 63 s, then 24 x 60 s, 1503 s (about 25 minutes), which outlasts a
 * database or Hyperdrive failover of minutes. A failure of attempt 31 sends the message to the
 * dead-letter queue and records why. Malformed and inconsistent messages skip the retries.
 */
const QUEUE_MAX_RETRIES = 30;

/**
 * Records a dead-lettered world-reactions message's failure class on its source dispatch, where the
 * body names one; a malformed body names none. Diagnostic only, and best effort: the alert record is
 * already written, and a failure here (often the same outage) must not change the delivery's retry.
 */
async function recordDeadLetter(
  env: RuntimeEnvironment,
  body: unknown,
  failureClass: ReturnType<typeof queueFailureClass>,
): Promise<void> {
  let envelope: QueueEnvelope<unknown>;
  try {
    envelope = decodeQueueEnvelope(body, (payload) => payload);
  } catch {
    return;
  }
  await withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    new PostgreSqlDispatchStore(client).recordWorldReactionDeadLetter(
      envelope.tenantId,
      envelope.messageId,
      failureClass,
    ),
  ).catch(() => undefined);
}

/** The space owner's own state and the catch-up Workflow's native status, for the runtime state. */
function runtimeStatePorts(env: RuntimeEnvironment): RuntimeStatePorts {
  return {
    owner: async (scope, context) => {
      const name = await runtimeRouteName("space", scope);
      const owner = ownerObject(env, env.SPACE_DO, name);
      if (owner.runtimeState === undefined) throw new Error("space owner runtime state required");
      return owner.runtimeState(scope, context);
    },
    catchUpWorkflow: async (applicationRunId) => {
      const run = decodeOpaqueId(applicationRunId, "RunId");
      const instanceId = await stableWorkflowInstanceId("WorldCatchUpWorkflow", run);
      let status = "unavailable";
      try {
        const binding = env.WORLD_CATCH_UP_WORKFLOW;
        if (binding !== undefined) status = (await (await binding.get(instanceId)).status()).status;
      } catch {
        /* The provider did not answer: reported unavailable, never guessed. */
      }
      return { instanceId, status, observedAt: now() };
    },
  };
}

/** Shared world-reactions publication settings; only the claim page size differs per caller. */
export function sweepWorldReactions(
  env: RuntimeEnvironment,
  store: PostgreSqlDispatchStore,
  authorization: RuntimeAuthorizationContext,
  limit: number,
) {
  const queue = env.WORLD_REACTIONS_QUEUE;
  if (queue === undefined) throw new Error("world reactions Queue required");
  return sweepDispatches(
    {
      authorization,
      channel: "world-reactions",
      limit,
      leaseOwner: `world-reactions:${crypto.randomUUID()}`,
      // Existing reconciliation cadence: */5 cron in every environment manifest.
      leaseMs: 300_000,
      // No attempt bound: a Queues send outage leaves the row retrying until the Queue answers.
      // Decision: delays cap at the */5 reconciliation cadence, so a row publishes within one
      // cron after the Queue recovers.
      retryAfterMs: 1_000,
      maxRetryAfterMs: 300_000,
    },
    {
      store,
      publisher: {
        publish: (message) => queue.send(message),
        publishBatch: (messages) => publishQueuePage(queue, messages),
      },
      classify: (error) => (error instanceof MessageTooLargeError ? "permanent" : "retryable"),
      // Alert: a permanent failure; the row stays `failed` until an operator repairs it.
      failed: (dispatch, cause) =>
        logPublicationFailure(
          runtimeLogger(env),
          {
            tenantId: dispatch.tenantId,
            worldId: dispatch.worldId,
            timelineId: dispatch.timelineId,
            messageId: dispatch.dispatchId,
          },
          dispatch.attempt,
          cause instanceof MessageTooLargeError ? "too_large" : queueFailureClass(cause),
        ),
    },
  );
}

/**
 * Cloudflare Queues' per-message limit, 128 KB (https://developers.cloudflare.com/queues/platform/limits/),
 * counted in decimal kilobytes as the local Queue counts it (Miniflare's `MAX_MESSAGE_SIZE_BYTES`).
 */
const QUEUE_MESSAGE_MAX_BYTES = 128_000;

class MessageTooLargeError extends Error {}

// Cloudflare Queues batch limits, same source and decimal units as above.
const QUEUE_BATCH_MAX_BYTES = 256_000;
const QUEUE_BATCH_MAX_MESSAGES = 100;

async function publishQueuePage(queue: QueueBinding, messages: readonly QueueEnvelope<unknown>[]) {
  const results: PromiseSettledResult<void>[] = [];
  const encoder = new TextEncoder();
  let batch: { body: QueueEnvelope<unknown>; index: number }[] = [];
  let bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    if (queue.sendBatch) {
      try {
        await queue.sendBatch(batch.map(({ body }) => ({ body })));
        for (const { index } of batch) results[index] = { status: "fulfilled", value: undefined };
      } catch (reason) {
        for (const { index } of batch) results[index] = { status: "rejected", reason };
      }
    } else {
      const outcomes = await Promise.allSettled(batch.map(async ({ body }) => queue.send(body)));
      batch.forEach(({ index }, offset) => {
        results[index] = outcomes[offset]!;
      });
    }
    batch = [];
    bytes = 0;
  };
  for (const [index, body] of messages.entries()) {
    const size = encoder.encode(JSON.stringify(body)).byteLength;
    if (size > QUEUE_MESSAGE_MAX_BYTES) {
      results[index] = { status: "rejected", reason: new MessageTooLargeError() };
      continue;
    }
    if (batch.length === QUEUE_BATCH_MAX_MESSAGES || bytes + size > QUEUE_BATCH_MAX_BYTES)
      await flush();
    batch.push({ body, index });
    bytes += size;
  }
  await flush();
  return results;
}

/**
 * Scheduled recovery: each sweep owns its client and drains every due principal. One principal's
 * failure is logged and counted; the rest still run, and its rows stay due for the next cron.
 */
export async function processWorldReactionDispatches(env: RuntimeEnvironment) {
  if (env.WORLD_REACTIONS_QUEUE === undefined) throw new Error("world reactions Queue required");
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    sweepDueWorldReactions(env, client, async (error) => {
      logWorldReactionSweepFailure(runtimeLogger(env), "cron", queueFailureClass(error));
      // Every principal shares this client: once its session is gone the rest would each fail
      // and log in turn. One probe after a failure stops the run at the first broken session.
      await client.query("SELECT 1").catch(() => {
        throw error;
      });
    }),
  );
}

/**
 * The operator's `reconcile-publication`: the cron's world-reactions recovery above, now, for one
 * world only. It sweeps that world's system principal exactly when the cron would (the same due
 * list, the same claim size and lease), and no other world or channel. Its sweep's failure is thrown,
 * so the action answers it.
 */
export async function reconcileWorldReactions(
  env: RuntimeEnvironment,
  world: { readonly tenantId: string; readonly worldId: string },
): Promise<void> {
  if (env.WORLD_REACTIONS_QUEUE === undefined) throw new Error("world reactions Queue required");
  await withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
    sweepDueWorldReactions(
      env,
      client,
      (error) => {
        throw error;
      },
      world,
    ),
  );
}

/**
 * Sweeps each principal with due world-reactions rows, or with `world` only that world's system
 * principal (`system:world:<worldId>`, the tenant_principals CHECK) when it has any. `failed` hears
 * each principal's failure; when it throws, the run stops there.
 */
export async function sweepDueWorldReactions(
  env: RuntimeEnvironment,
  client: PostgreSqlClient,
  failed: (error: unknown) => Promise<void> | void,
  world?: { readonly tenantId: string; readonly worldId: string },
) {
  const store = new PostgreSqlDispatchStore(client, analyticsEngineMetrics(env.METRICS));
  const due = await store.listDueWorldReactionAuthorizations(
    world === undefined ? undefined : decodeOpaqueId(world.tenantId, "TenantId"),
  );
  const authorizations =
    world === undefined
      ? due
      : due.filter(({ principalId }) => principalId === `system:world:${world.worldId}`);
  const counts = { delivered: 0, retried: 0, failed: 0, stale: 0, principalFailures: 0 };
  for (const authorization of authorizations) {
    try {
      // Existing store maximum; scopes and claims each have this finite bound.
      const result = await sweepWorldReactions(env, store, authorization, 1_000);
      counts.delivered += result.delivered;
      counts.retried += result.retried;
      counts.failed += result.failed;
      counts.stale += result.stale;
    } catch (error) {
      counts.principalFailures += 1;
      await failed(error);
    }
  }
  return counts;
}

/**
 * Decision: a partition is due once its head is 2,000 events past its latest compatible snapshot, the
 * replay page (`REPLAY_PAGE`, partition-replay.ts), so replay from the latest snapshot reads about one
 * page of suffix. With no compatible snapshot, a partition is due at its first head or once its head
 * advances past all existing snapshots. Not exported: workerd accepts
 * only functions and handlers as the entry module's exports.
 */
const SNAPSHOT_INTERVAL_EVENTS = 2_000n;

/**
 * Decision: 4 partitions per cron run, one after another on one connection. Each costs an exact replay
 * of its whole journal from birth and one snapshot write, so a run stays a few replays long; a larger
 * backlog drains over later runs. The database selects partitions least recently attempted first and
 * stamps each pick, so partitions that keep failing take turns with the rest instead of every slot.
 */
const SNAPSHOT_SWEEP_LIMIT = 4;

/**
 * Decision: no partition starts once the run is 20 s old, two thirds of the 30 s CPU limit of a Cron
 * Trigger with an interval under an hour (https://developers.cloudflare.com/workers/platform/limits/).
 * Wall time bounds CPU time from above, so the run stops taking work while a third of the limit is
 * left. Partitions it did not start were stamped with the rest and rejoin the rotation.
 */
const SNAPSHOT_SWEEP_START_DEADLINE_MS = 20_000;

/** Drain the UTC night's checks on the snapshot schedule. Share its start
 * deadline. Unfinished timelines remain due on the next trigger. */
async function auditJournals(env: RuntimeEnvironment) {
  const deadline = now() + SNAPSHOT_SWEEP_START_DEADLINE_MS;
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", async (client) => {
    let checked = 0;
    while (now() < deadline) {
      // Autocommit the claim before starting the fallible full scan.
      const claim = await client.query("SELECT clockgrove.claim_journal_audit() AS token");
      const { token } = claim.rows[0] as { token: string | null };
      if (!token) break;
      const { rows } = await client.query("SELECT * FROM clockgrove.audit_next_journal($1)", [
        token,
      ]);
      const result = rows[0] as
        | { damaged_world: string | null; damaged_timeline: string | null }
        | undefined;
      if (!result) break;
      checked++;
      if (result.damaged_world !== null)
        console.error(
          JSON.stringify({
            event: "journal-integrity-failed",
            worldId: result.damaged_world,
            timelineId: result.damaged_timeline,
          }),
        );
    }
    return checked;
  });
}

/**
 * Scheduled snapshot maintenance, on its own Cron Trigger (`runtimeBindingManifest.crons`) so
 * its invocation limits are its own: a replay cut off at the CPU limit takes no recovery with it. For
 * each due partition, as its world's system principal, verify the live projection by exact replay and
 * then snapshot the verified head (`maintainPartitionSnapshot`). Never inside a journal transaction;
 * writes only snapshot rows, artifacts and the partition’s attempt stamp. Replay throughput and
 * mismatches, snapshot age, size, creation time and verification result, and artifact metrics go to
 * `METRICS`. A non-integrity failure of one partition is logged by class and counted, and the others
 * still run, unless the shared connection itself is gone.
 */
export async function sweepPartitionSnapshots(
  env: RuntimeEnvironment,
  interval: bigint = SNAPSHOT_INTERVAL_EVENTS,
) {
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", async (client) => {
    const snapshots = new PostgreSqlSnapshotStore(client);
    const shared = {
      snapshots,
      artifacts: composeArtifactStore(env, client),
      birth: new PostgreSqlWorldProvisioningStore(client),
      decodeResource,
      metrics: analyticsEngineMetrics(env.METRICS),
    };
    const counts = {
      written: 0,
      notQuiescent: 0,
      verificationFailures: 0,
      partitionFailures: 0,
      deferred: 0,
    };
    const logger = runtimeLogger(env);
    const started = now();
    const due = await snapshots.duePartitions(interval, SNAPSHOT_SWEEP_LIMIT);
    for (const { authorization, scope } of due) {
      if (now() - started >= SNAPSHOT_SWEEP_START_DEADLINE_MS) {
        counts.deferred += 1;
        continue;
      }
      const events = physicalRecoveryReader(client, authorization);
      const ports = { ...shared, events };
      try {
        const outcome = await maintainPartitionSnapshot(authorization, scope, ports, logger);
        if (outcome === "written") counts.written += 1;
        else if (outcome === "not-quiescent") counts.notQuiescent += 1;
        else counts.verificationFailures += 1;
      } catch (error) {
        counts.partitionFailures += 1;
        const { tenantId, worldId, timelineId, partitionId } = scope;
        logPartitionSnapshotFailure(
          logger,
          { tenantId, worldId, timelineId, partitionId },
          queueFailureClass(error),
        );
        await client.query("SELECT 1").catch(() => {
          throw error;
        });
      }
    }
    // Preserve the live snapshot pass even when an expired branch cannot yet drain.
    await client.query("SELECT clockgrove.expire_inspections()");
    await client.query("SELECT clockgrove.expire_preview_installation_denials()");
    await client.query("SELECT clockgrove.close_idle_copies(NULL,NULL)");
    await composeBranchTimelines(env, client).retireNextArchived();
    return counts;
  });
}

/**
 * Post-commit publication for the committing world only: each commit with events starts its own
 * claim-and-publish pass at once, scheduled with `waitUntil` and never awaited, so a command
 * returns without the pass's connection, claims or Queue sends, and its message never waits behind
 * another pass of the world. Concurrent passes lease disjoint rows (`SKIP LOCKED`). A lost, failed
 * or timed-out pass costs latency only: its rows stay due for the cron sweep.
 */
export function worldReactionNotifier(
  env: RuntimeEnvironment,
  waitUntil: (work: Promise<unknown>) => void,
): DispatchHintNotifier {
  return new DispatchHintNotifier((event) => {
    // No Queue binding means nothing can be published; the scheduled sweep refuses loudly instead.
    if (env.WORLD_REACTIONS_QUEUE === undefined) return;
    // The world's system principal: `system:world:<worldId>` is fixed by the tenant_principals
    // CHECK (0017), and claims still require that principal's world to match each dispatch.
    const authorization: RuntimeAuthorizationContext = {
      tenantId: event.tenantId,
      principalId: decodeOpaqueId(`system:world:${event.worldId}`, "PrincipalId"),
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      callerKind: "system",
      authentication: { method: "system" },
    };
    waitUntil(
      hintPassDeadline(() =>
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          // Decision: 16 per claim. A command adds one world-reactions dispatch; a larger backlog
          // keeps each lease transaction short and the pass drains only this world's due rows.
          sweepWorldReactions(env, new PostgreSqlDispatchStore(client), authorization, 16),
        ),
      ).catch((error: unknown) =>
        logWorldReactionSweepFailure(runtimeLogger(env), "hint", queueFailureClass(error)),
      ),
    );
  });
}

/**
 * One post-commit perception pass (issue 484) on its own connection: records the committed command's
 * perceptions, or one page of the partition's gap, as the world's system principal
 * (`recordCommittedPerceptions`). A pass that has not settled within `HINT_PASS_DEADLINE_MS` rejects
 * with `ETIMEDOUT`, so a hung connection never holds back the owner's later passes.
 */
export async function recordPerceptionPass(
  env: RuntimeEnvironment,
  result: JournalExecuteResult,
): Promise<{
  readonly continue: boolean;
  readonly recorded: boolean;
  readonly learned?: readonly string[];
  readonly beliefChecks?: readonly BeliefCheckSubject[];
  readonly salienceCandidates?: readonly SalienceScoringCandidate[];
}> {
  return hintPassDeadline(() =>
    withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
      recordCommittedPerceptions(
        client,
        composeArtifactStore(env, client),
        result,
        env.BELIEF_CHECK_SHADOW_CONFIG !== undefined,
        env.SALIENCE_SCORING_CONFIG !== undefined,
      ),
    ),
  );
}

export async function recordSalienceScoringPass(
  env: RuntimeEnvironment,
  route: SalienceScoringRoute,
  candidates: readonly SalienceScoringCandidate[],
  adapter?: DecisionAdapter,
): Promise<void> {
  await recordSalienceScores(
    (operation) =>
      withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation),
    env,
    route,
    candidates,
    (client) => composePrivateArtifactStore(env, client),
    adapter,
  );
}

export function recordBeliefCheckPass(
  env: RuntimeEnvironment,
  route: BeliefCheckRoute,
  subjects: readonly BeliefCheckSubject[],
  adapter?: DecisionAdapter,
): Promise<void> {
  return recordBeliefChecks(
    (operation) =>
      withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", operation),
    env,
    route,
    subjects,
    (client) => composePrivateArtifactStore(env, client),
    adapter,
  );
}

/**
 * One post-commit rule pass (issue 526) on its own connection, as the world's system principal
 * (`recordCommittedRuleFirings`): resumes the partition's pending firings, then records and submits the
 * firings of the next committed command. It has the perception pass's deadline, `HINT_PASS_DEADLINE_MS`;
 * a pass cut by it leaves its cursor or pending firings for the next.
 */
/** Whether this host may submit rule commands: on unless `RULE_EXECUTION` is `off`. */
export function ruleExecutionEnabled(env: Pick<RuntimeEnvironment, "RULE_EXECUTION">): boolean {
  const setting = env.RULE_EXECUTION ?? "on";
  if (setting !== "on" && setting !== "off")
    throw new TypeError("RULE_EXECUTION must be on or off");
  return setting === "on";
}

export async function recordRulePass(
  env: RuntimeEnvironment,
  target: RulePassTarget,
  owner: RulePassOwner,
): Promise<{ readonly continue: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error("rule pass deadline"), { code: "ETIMEDOUT" })),
      HINT_PASS_DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([
      retainWork(
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          recordCommittedRuleFirings(
            client,
            composeArtifactStore(env, client),
            target,
            owner,
            ruleExecutionEnabled(env),
          ),
        ),
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * After a perception pass recorded perceptions (issue 484), asks the owner of each actor with an
 * enabled perception configuration in the world timeline for a prompt scan; the owner reads the
 * actor's perceptions itself. Like the event hint, a lost hint costs latency only: the quiet poll
 * still scans. Bounded by `HINT_PASS_DEADLINE_MS`.
 */
export async function hintPerceivers(
  env: RuntimeEnvironment,
  scope: Pick<JournalExecuteResult["events"][number], "tenantId" | "worldId" | "timelineId">,
): Promise<void> {
  const authorization: RuntimeAuthorizationContext = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error("perception hint deadline"), { code: "ETIMEDOUT" })),
      HINT_PASS_DEADLINE_MS,
    );
  });
  const hint = async () => {
    const actors = await withHyperdrivePostgreSqlClient(
      env.HYPERDRIVE?.connectionString ?? "",
      (client) => activationPerceptionSubscribers(client, authorization, scope),
    );
    await Promise.allSettled(
      actors.map(async ({ actorId, spaceId }) => {
        const route = await runtimeRouteName(
          "actor-agent",
          {
            tenantId: scope.tenantId,
            worldId: scope.worldId,
            timelineId: scope.timelineId,
            spaceId: decodeOpaqueId(spaceId, "SpaceId"),
          },
          decodeOpaqueId(actorId, "SubjectId"),
        );
        await ownerObject(env, env.ACTOR_AGENT_DO, route).hintActivations();
      }),
    );
  };
  try {
    await Promise.race([retainWork(hint()), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * In-flight activation hint passes per world timeline in this isolate, with the event types still
 * to hint. An entry older than one pass deadline is stale and never blocks a hint.
 */
interface ActivationHints {
  types: Set<string>;
  passStartedAt: number;
  wake?: () => void;
  queued?: ReturnType<typeof hintPass>;
}

// A connection can serve many callers. Reserve the leading caller's work as
// soon as a pass is queued, and release it before the connection goes idle.
function hintPass() {
  const { promise, resolve } = Promise.withResolvers<void>();
  retainWork(promise);
  return { run: capturePlayMetrics(), finish: resolve };
}

const activationHints = new Map<string, ActivationHints>();
/**
 * How long a hint's connection waits for the next commit. Decision (issue 1968): 1 s, as a place's
 * write connection does, so a busy place does not sign in to the database at every batch.
 */
const HINT_CONNECTION_LINGER_MS = 1_000;

/**
 * Post-commit wake for the actors whose enabled subscription or threshold names an event type the
 * commit wrote (subscriptions wake on events). It reads only which actors those are
 * and asks each actor's owner for a prompt check; the owner reads the journal itself. It is
 * scheduled with `waitUntil` and never awaited. A lost or failed hint costs latency only: the
 * actor's quiet poll still reads the journal. Hints coalesce per world timeline: a commit during a
 * running pass, or within a second after it, adds its event types to one more pass on the same
 * connection. A failed pass
 * logs `activation_hint_failed`; one more pass, if a commit asked for it, also retries the failed
 * pass's types, as the world-reactions hint does. A timed-out pass ends the loop.
 */
export function activationHintNotifier(
  env: RuntimeEnvironment,
  waitUntil: (work: Promise<unknown>) => void,
): JournalPostCommitNotifier {
  return {
    async notify(result) {
      const [first] = result.events;
      if (result.outcome === "rejected" || first === undefined) return;
      const types = result.events.map((event) => event.type);
      const key = JSON.stringify([first.tenantId, first.worldId, first.timelineId]);
      const running = activationHints.get(key);
      if (running !== undefined && now() - running.passStartedAt < HINT_PASS_DEADLINE_MS) {
        // The first commit in each coalesced pass owns the work, even on a lingering connection.
        running.queued ??= hintPass();
        for (const type of types) running.types.add(type);
        running.wake?.();
        return;
      }
      const entry: ActivationHints = {
        queued: hintPass(),
        types: new Set(types),
        passStartedAt: now(),
      };
      activationHints.set(key, entry);
      const authorization: RuntimeAuthorizationContext = {
        tenantId: first.tenantId,
        principalId: decodeOpaqueId(`system:world:${first.worldId}`, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      };
      const pass = async (client: PostgreSqlClient, eventTypes: readonly string[]) => {
        const actors = await activationEventSubscribers(client, authorization, first, eventTypes);
        await Promise.allSettled(
          actors.map(async ({ actorId, spaceId }) => {
            const route = await runtimeRouteName(
              "actor-agent",
              {
                tenantId: first.tenantId,
                worldId: first.worldId,
                timelineId: first.timelineId,
                spaceId: decodeOpaqueId(spaceId, "SpaceId"),
              },
              decodeOpaqueId(actorId, "SubjectId"),
            );
            await ownerObject(env, env.ACTOR_AGENT_DO, route).hintActivations();
          }),
        );
      };
      const hint = async () => {
        const logger = runtimeLogger(env);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const pending = () => entry.types.size > 0 && activationHints.get(key) === entry;
        try {
          while (pending()) {
            let eventTypes: readonly string[] = [];
            const overdue = Promise.withResolvers<never>();
            /** Starts a pass over the types asked for so far, with its own deadline. */
            const start = () => {
              const current = entry.queued!;
              delete entry.queued;
              eventTypes = [...entry.types];
              entry.types.clear();
              entry.passStartedAt = now();
              clearTimeout(timer);
              timer = setTimeout(
                () =>
                  overdue.reject(Object.assign(new Error("hint deadline"), { code: "ETIMEDOUT" })),
                HINT_PASS_DEADLINE_MS,
              );
              return current;
            };
            let current = start();
            try {
              await Promise.race([
                withHyperdrivePostgreSqlClient(
                  env.HYPERDRIVE?.connectionString ?? "",
                  async (client) => {
                    for (;;) {
                      // A deadline can abandon the loop while the pass itself is still running.
                      await current.run(() => retainWork(pass(client, eventTypes)));
                      current.finish();
                      clearTimeout(timer);
                      if (!pending()) await nextHint(entry);
                      if (!pending()) return;
                      current = start();
                    }
                  },
                ),
                overdue.promise,
              ]);
            } catch (error) {
              logActivationHintFailure(
                logger,
                { tenantId: first.tenantId, worldId: first.worldId, timelineId: first.timelineId },
                queueFailureClass(error),
              );
              // A timed-out pass is abandoned, not retried: the database is likely unavailable.
              // The actors' quiet polls still read every event its types named.
              if ((error as { code?: unknown }).code === "ETIMEDOUT") break;
              // A commit during the failed pass asked for one more: it retries these types too.
              if (entry.types.size > 0) for (const type of eventTypes) entry.types.add(type);
            } finally {
              current.finish();
              clearTimeout(timer);
            }
          }
        } finally {
          entry.queued?.finish();
          if (activationHints.get(key) === entry) activationHints.delete(key);
        }
      };
      waitUntil(hint());
    },
  };
}

/** Waits for a commit to ask for another pass, at most `HINT_CONNECTION_LINGER_MS`. */
async function nextHint(entry: { passStartedAt: number; wake?: () => void }): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, HINT_CONNECTION_LINGER_MS);
  // Waiting is no pass that may have hung.
  entry.passStartedAt = now();
  entry.wake = resolve;
  await promise;
  clearTimeout(timer);
  delete entry.wake;
}

/** Death batches settle their perception cursor before durable disposition. */
export function worldReactionConsumers(env: RuntimeEnvironment): RuntimeQueueConsumers {
  return {
    ...refusingRuntimeQueueConsumers(),
    cognitiveIndexing: cognitiveEmbeddingConsumer(
      ingestionIndexConsumer((envelope, chunk) =>
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          new PostgreSqlIngestionStore(client).indexChunk(
            ingestionSystemAuthorization(envelope),
            envelope,
            chunk,
          ),
        ),
      ),
      (item) =>
        withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          new PostgreSqlCognitiveEmbeddings(client, embeddingSentence).index(
            embeddingSystemAuthorization(item.tenantId, item.worldId),
            item,
            memoryEmbeddingRoute(
              env,
              item.worldId,
              async (text) => modelPlayers(await playerMentions(client, item)).mask(text),
              item,
            ),
            new AbortController().signal,
          ),
        ).catch((error: unknown) => {
          // Its row stays pending, so the scheduled sweep sends it again.
          if (error instanceof UsageRefused) return "refused" as const;
          throw error;
        }),
    ),
    worldReactions: new TypedQueueConsumer("world-reactions", {
      async handle(message) {
        // What the batch means for the world's other places is recorded there before it is consumed.
        const read = (after?: bigint) =>
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            readPlaceMessages(
              client,
              decodeOpaqueId(message.tenantId, "TenantId"),
              message.messageId,
              after,
            ),
          );
        const undoLine = await deliverPlaceMessages(read, async (scope, message) => {
          const owner = ownerObject(env, env.SPACE_DO, await runtimeRouteName("space", scope));
          if (owner.answerPlace === undefined) throw new Error("place owner unavailable");
          // Workerd RPC needs plain records. Canonical events decode to null-prototype objects.
          return owner.answerPlace(scope, structuredClone(message));
        });
        const disposition = await withHyperdrivePostgreSqlClient(
          env.HYPERDRIVE?.connectionString ?? "",
          (client) =>
            new PostgreSqlDispatchStore(client).consumeWorldReaction(
              message,
              recoverDeathPages(
                (page) =>
                  withHyperdrivePostgreSqlClient(
                    env.HYPERDRIVE?.connectionString ?? "",
                    (connection) => page(connection, composeArtifactStore(env, connection)),
                  ),
                (scope) =>
                  hintPerceivers(env, scope).catch((error: unknown) =>
                    logActivationHintFailure(
                      runtimeLogger(env),
                      {
                        tenantId: scope.tenantId,
                        worldId: scope.worldId,
                        timelineId: scope.timelineId,
                      },
                      queueFailureClass(error),
                    ),
                  ),
              ),
              undoLine,
            ),
        );
        if (disposition === "invalid") throw new QueueMessageRefusedError("inconsistent");
      },
    }),
  };
}

/** Classification uses structured driver codes; exception text and payloads never enter logs. */
export function queueFailureClass(
  error: unknown,
): "malformed" | "inconsistent" | "transient" | "internal" {
  if (error instanceof QueueMessageRefusedError) return error.code;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    if (
      /^(08|40|53|57)/u.test(error.code) ||
      ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"].includes(error.code)
    )
      return "transient";
  }
  return "internal";
}

function embeddingSystemAuthorization(
  tenantId: string,
  worldId: string,
): RuntimeAuthorizationContext {
  return {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: {
      version: 1,
      allowedCategories: ["public_scene", "private_cognition", "conversation", "operator_evidence"],
    },
  };
}

type ModelGatewayBinding = "MODEL_GATEWAY" | "VERCEL_AI_GATEWAY_API_KEY" | "OPENROUTER_API_KEY";

function memoryEmbeddingRoute(
  env: Pick<RuntimeEnvironment, ModelGatewayBinding | "HYPERDRIVE" | "USAGE_WEBHOOK_SECRET">,
  worldId?: string,
  project?: (text: string) => Promise<string>,
  spender?: Omit<SpaceCaller["scope"], "spaceId"> & { readonly spaceId?: string },
): CognitiveEmbeddingRoute {
  const choice = worldModelGateway(env);
  const adapter = choice.key
    ? new AiSdkEmbeddingAdapter(choice.credentials, undefined, choice.name)
    : offlineEmbeddings;
  return {
    ...adapter.route,
    embed: ({ text, signal, safetyIdentifier, spaceId = spender?.spaceId }) => {
      const invoke = async () =>
        adapter.embed({
          text: project && adapter !== offlineEmbeddings ? await project(text) : text,
          ...(safetyIdentifier === undefined ? {} : { safetyIdentifier }),
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(WORLD_COMMAND_TIMEOUTS.statementTimeoutMs),
          ]),
        });
      // The offline route counts SHA-256 word buckets without a model call.
      return adapter === offlineEmbeddings
        ? invoke()
        : countedCall(
            {
              connect: runtimeConnection(env),
              scope: { ...spender!, spaceId: spaceId! },
              source: "embedding",
              usageSecret: env.USAGE_WEBHOOK_SECRET,
            },
            "embedding",
            adapter.route.model,
            () => observeAdapter("embeddings", adapter.route.model, invoke, worldId),
            ({ inputTokens }) => inputTokens,
          );
    },
  };
}

/** Canonical index rows without the selected projection version survive failed queue publication. */
export async function reconcileCognitiveEmbeddings(env: RuntimeEnvironment): Promise<number> {
  const route = memoryEmbeddingRoute(env);
  return withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", async (client) => {
    const scopes = await client.query(
      "SELECT tenant_id, world_id FROM clockgrove.next_embedding_sweeps()",
    );
    const projection = new PostgreSqlCognitiveEmbeddings(client);
    let published = 0;
    for (const { tenant_id, world_id } of scopes.rows as {
      tenant_id: string;
      world_id: string;
    }[]) {
      const pending = await projection.pending(
        embeddingSystemAuthorization(tenant_id, world_id),
        world_id,
        route.alias,
        route.version,
      );
      for (const item of pending)
        await env.COGNITIVE_INDEXING_QUEUE.send({
          schemaVersion: 2,
          channel: "cognitive-indexing",
          tenantId: item.tenantId,
          worldId: item.worldId,
          timelineId: item.timelineId,
          messageId: JSON.stringify([
            item.sourceKind,
            item.sourceId,
            item.revision,
            item.chunkOrdinal,
            item.sourceHash,
            route.alias,
            route.version,
          ]),
          correlationId: item.sourceId,
          attemptHint: 0,
          payload: {
            kind: "embedding",
            version: 1,
            sourceKind: item.sourceKind,
            sourceId: item.sourceId,
            revision: item.revision,
            chunkOrdinal: item.chunkOrdinal,
            sourceHash: item.sourceHash,
          },
        });
      published += pending.length;
    }
    return published;
  });
}

import { Agent } from "agents";
import * as runtimeEntries from "./cloudflare-entry.js";
import {
  countEntries,
  countedStub,
  databaseWork,
  retainWork,
  webhookRead,
} from "./database-work.js";

function waitUntil(work: Promise<unknown>) {
  platformWaitUntil(retainWork(work));
}

export function countRuntimeEntries(entries: Record<string, unknown>) {
  countEntries(
    entries,
    [DurableObject.prototype, WorkerEntrypoint.prototype, WorkflowEntrypoint.prototype],
    WorkflowEntrypoint.prototype,
    Agent.prototype,
  );
}
countRuntimeEntries(runtimeEntries);
