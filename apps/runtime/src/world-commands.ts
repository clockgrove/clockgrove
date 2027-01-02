import type { HeldWords, StoredJournalOutcome, WorldKernel } from "@clockgrove/application";
import {
  AuthorizationRefusedError,
  advanceDueWork,
  allowDecision,
  type BeliefPolicy,
  type BranchRefusalCode,
  BranchRefusedError,
  beliefPolicyOf,
  CanonicalNodeError,
  type CatchUpWorkflowEnvelope,
  type CatchUpWorkflowOperation,
  CLOCK_POLICY_CHANGED,
  type ClockCommand,
  callerDecisionInputs,
  canonicalBytes,
  catchUpWorkflowReference,
  clockEarnedSimulationTime,
  clockRunsOnItsOwn,
  clockTarget,
  continueWorldCommand,
  type DeclaredRule,
  decodeCanonicalNode,
  decodeClockCommand,
  decodeReadHoldings,
  decodeRuleControl,
  denyDecision,
  encodeCanonicalNode,
  executeEcologyControl,
  executeGameDeadline,
  executeMediaWithdrawal,
  executePlaceMessage,
  executeRuleCommand,
  executeStanceAnswer,
  executeWorldCommand,
  type InLine,
  type InstalledVisitorPolicy,
  installedWorldBehaviorPack,
  isClockCommand,
  isRuleControlCommand,
  isTrustedId,
  isVisitorCommand,
  type JournalPostCommitNotifier,
  JournalRevisionConflictError,
  type JournalRevisionConflictKind,
  JournalRouteNotFoundError,
  type ListedInvitations,
  type LockedPartitionState,
  NO_METRICS,
  NO_PRIVACY_CEILING,
  namesNothing,
  PartitionStateIntegrityError,
  type PartitionStateIntegrityReason,
  type PlaceMessage,
  perceptionPolicyOf,
  placeSpeedPercent,
  plainValue,
  READ_HOLDINGS,
  type RelationshipPolicy,
  type RuleFiringCommand,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationDenial,
  type RuntimeFailureClass,
  type RuntimeFailureSite,
  type RuntimeLogger,
  type RuntimeLogIds,
  type RuntimeMetrics,
  recordMetric,
  relationshipPolicyOf,
  restoreWorldCommandValue,
  runtimeLogRecord,
  SET_PLACE_SPEED,
  SpeechNeedsCheck,
  type StanceAsked,
  type TimelineClockPolicy,
  VISITOR_ANSWER,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_SENSE,
  VISITOR_SPEECH,
  VISITOR_WRITE,
  type VisitorSurroundings,
  type VisitorView,
  visitorCommandGrant,
  visitorKey,
  visitorStanding,
  visitorView,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldBehaviorPack,
  type WorldCommandJournal,
  type WorldCommandResult,
  type WorldCommandValue,
  WorldContinuationPendingError,
  type WorldPerceptionPolicy,
  WorldTimeWorkPendingError,
  wallMsUntil,
  watchesThing,
} from "@clockgrove/application";
import type { SimTimeMs } from "@clockgrove/contracts";
import {
  type CommandEnvelope,
  type CommandId,
  CommandIdempotencyInvariantError,
  ContractDecodeError,
  decodeBrowserScope,
  decodeCommandEnvelope,
  decodeOpaqueId,
  isAuthoringCommandType,
  type SceneCueKind,
  type SpaceId,
  type SpaceUsageAdmissionSource,
  type VoiceMode,
  type WorldModeState,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  CONTAINMENT_COMMAND_TYPES,
  gameEndingFor,
  gameFactOf,
  guestLabel,
  MOVEMENT_COMMAND_TYPES,
  materialWorldEvent,
  PORTAL_COMMAND_TYPES,
  type RuleDefinition,
  SPATIAL_MAX_TIME,
  type VisitorIdentity,
  WORLD_COMMAND_DEFINITIONS,
  type WorldState,
} from "@clockgrove/domain";
import {
  commonsVisitorMap,
  currentGameScore,
  executeWorldKernel,
  indexVisitorMap,
  isCharacterCommand,
  livingLook,
  lookAsVisitor,
  restoreTargets,
  returnBody,
  STANCE_ANSWER,
  sensesOf,
  sha256Hex,
  standingIn,
  type VisitorMap,
  visitorRoomSight,
  visitorsOf,
  withAmounts,
  worldContinuousAt,
} from "@clockgrove/kernel";
import {
  type ActInstallation,
  askForWorldAct,
  type BranchMember,
  type ClockOwnerState,
  clarificationWords,
  databaseFailureClass,
  guestScenePosition,
  type HydratedWorldOwner,
  mayRestore,
  mayUndo,
  type PlaceActGroup,
  type PlaceActOptions,
  PlaceAnswerRefusedError,
  PlaceBatchStaleError,
  type PlaceClockFacts,
  type PlaceGlance,
  PlaceTimeStaleError,
  PlayerElsewhereError,
  type PlayerRemoval,
  type PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlCatchUpWorkflowStore,
  type PostgreSqlClient,
  PostgreSqlClockAdmissionReader,
  PostgreSqlDueWorkReader,
  PostgreSqlJournal,
  PostgreSqlKeptWorldStore,
  type PostgreSqlPlaceJournal,
  PostgreSqlRuleFiringStore,
  PostgreSqlWaitingActs,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
  passedMedia,
  readEarlierPlaces,
  readMemberships,
  readTimelineClockPolicy,
  rememberVisitorLook,
  visitorsWhoMay,
  type WorldActAnswer,
  type WorldActQuestion,
  type WorldActResource,
  WorldModeRefusedError,
  withAtomicWorldCommands,
  withClientTransaction,
  withHistorySnapshot,
  worldMode,
  worldModeRefusesActions,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { type AnswerLine, answerFields } from "./answer-lines.js";
import { now, nowDate } from "./clock.js";
import { consoleRuntimeLogger } from "./cloudflare-logs.js";
import { crisisReferralWorldPolicyOf } from "./crisis-referral.js";
import type { UtilityDriver } from "./decision-shadow.js";
import { runEcologyInterventionPass } from "./ecology-interventions.js";
import type { EcologyMeasurementWindow } from "./ecology-measurements.js";
import { readAccountEvidence } from "./game-account.js";
import { readGuestPerceptions } from "./guest-perceptions.js";
import { offeredAct } from "./guest-tools/offered-words.js";
import { KeptLooks } from "./kept-looks.js";
import { OwnerMailboxError, type OwnerMailboxRefusal } from "./mailbox.js";
import { OwnerMovedError } from "./owner-object.js";
import { StoredRejectionError } from "./owners.js";
import type { PersonalDetailsSpace, PreparedJudgement } from "./personal-details.js";
import {
  CATCH_UP_BEHIND_MS,
  PACE_LOOK_MS,
  type PaceChange,
  simulationBehind,
  wallMsBehind,
} from "./place-pace.js";
import { placeWords } from "./place-words.js";
import { playChecks, playDestination, visitorQuestion } from "./play-caller.js";
import {
  includeOwnerMetrics,
  type OwnerMetrics,
  placeLoaded,
  placeRead,
  playWait,
} from "./play-metrics.js";
import { playerAssists } from "./player-assists.js";
import { type HistoryRequest, playerHistory, saveRefusal } from "./player-history.js";
import { OPEN_WITHIN_S } from "./player-media.js";
import {
  isPurchaseCommandId,
  mayHoldPurchaseGrant,
  PURCHASE_COMMAND_TYPES,
  PURCHASE_GRANT,
} from "./purchases.js";
import { quietPlayedRules, recordCommittedRuleFirings } from "./rule-firings.js";
import { authoredSensitiveValues } from "./sensitive-text.js";
import {
  RuntimeEpochConflictError,
  type RuntimeEpochs,
  RuntimeRouteNotFoundError,
  type RuntimeScope,
} from "./types.js";
import { type SpaceAdmissionGrant, spaceAdmission } from "./usage-admission.js";
import { choices } from "./visitor-looks/choices.js";
import type { ActsRead, SightedRead, Standing, VisitorLook } from "./visitor-looks/family.js";
import { peopleHere, recognitionHint, wordIntroductions } from "./visitor-looks/people.js";
import {
  glancedThings,
  lookFields,
  type OwnerReads,
  openActs,
  ownerReads,
  seenMap,
} from "./visitor-looks/registered.js";
import { dispatchVisitorReferee, type refereeModel } from "./visitor-referee.js";
import { refusalHistory } from "./visitor-refusal.js";
import {
  installedSpaces,
  installedVisitors,
  VISITOR_DENIED,
  visitorPlaces,
  visitorPolicyOf,
} from "./visitors.js";
import { worldCommandBytes } from "./world-command-bytes.js";
import { NEWS_BY_TIME, NEWS_BY_TIME_IN_ROUNDS, roundsWait } from "./world-news-kinds.js";

export type { VisitorLook } from "./visitor-looks/family.js";

export interface AddressedLine {
  readonly actorId: string;
  readonly voiceMode: VoiceMode;
}

export class AddressRefused extends Error {
  constructor(
    readonly code: "selection_unavailable" | "conversation_not_active" | "talk_unavailable",
  ) {
    super(code);
  }
}

function addressLine(
  locked: LockedPartitionState,
  caller: VisitorIdentity,
  actorId: string,
): AddressedLine {
  const visitors = locked.live?.visitors ?? visitorsOf(locked.document.state);
  const { anchor } = visitorStanding(visitors, caller);
  const actor = locked.live
    ? locked.live.thing(actorId)
    : locked.document.state.entities.find((item) => item.objectId === actorId);
  if (!anchor || !actor || actor.spaceId !== anchor)
    throw new AddressRefused("selection_unavailable");
  if (actor.lifecycle?.status === "dead") throw new AddressRefused("conversation_not_active");
  if (!actor.conversationMode) throw new AddressRefused("talk_unavailable");
  return { actorId, voiceMode: actor.conversationMode };
}

export interface WorldCommandInput {
  /** Only the guest talk route requests a listener alongside its private result. */
  readonly guestSpeech?: true;
  /** Only the worker can submit a resident answer. Its first command carries the rest. */
  readonly answerLines?: readonly AnswerLine[];
  readonly freshWords?: true;
  readonly wordHistory?: import("@clockgrove/persistence").WordHistory;
  readonly introductions?: readonly string[];
  readonly passed?: VisitorSurroundings["passed"];
  readonly resumeWords?: import("@clockgrove/persistence").PendingWords;
  readonly ask?: import("@clockgrove/persistence").PendingAsk & {
    readonly settledMode?: WorldModeState;
    readonly voice?: VoiceMode;
  };
  /** Only the worker supplies this act’s fresh installation. */
  readonly installation?: ActInstallation;
  /** Only a server-built leave can end another player's membership. */
  readonly removePlayer?: PlayerRemoval;
  /** Set only by the paired preview runner, never accepted by the public command decoder. */
  readonly previewStep?: import("@clockgrove/application").PreviewRunFence;
  /** Set by the captured observation workflow; the public transport decoder excludes it. */
  readonly capturedWeather?: true;
  readonly requireVisitorIdentity?: true;
  /** Set by the world owner for the proposal of the conversation's own actor, never the decoder. */
  readonly byActor?: true;
  readonly effect?: SceneCueKind;
  /** Verified credential client; set only by the trusted MCP composition, never the HTTP decoder. */
  readonly mcpClientId?: string;
  /**
   * The room an act chosen from a player's own words belongs to, set only by the worker that plays
   * it: the owner refuses the act, under its lock, once they stand in another.
   */
  readonly visitorSpaceId?: SpaceId;
  /** Roll back before anyone hears unchecked words. Only set by the worker. */
  readonly unheardOnly?: "watched" | "players";
  readonly audienceRevision?: bigint;
  /** The invitations such an act rewrites, refused in the same way once they have changed. */
  readonly visitorInvited?: ListedInvitations;
  /**
   * The checked words a writing or an attempt names by id, set only by the worker that checked them.
   * They are no part of the command: the owner keeps a writing's as it commits, and reads an attempt's.
   */
  readonly held?: HeldWords;
  /** Earlier referee commands in this same worker-driven attempt. */
  readonly earlierAsks?: readonly CommandId[];
  readonly pendingClarification?: { commandId: string; words: string };
  readonly clockCommand?: ClockCommand;
  /**
   * The room the request named and its caller was checked for, set only by the worker when `scope`
   * names instead the room its place's owner is named by.
   */
  readonly room?: SpaceId;
  readonly scope: RuntimeScope;
  readonly epochs: RuntimeEpochs;
  readonly command: CommandEnvelope<string, unknown>;
}

/** Strict transport boundary; domain payload validation belongs to the application kernel. */
export function decodeWorldCommandInput(value: unknown): WorldCommandInput {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError("request", "object required");
  const input = value as Record<string, unknown>;
  const kinds: readonly SceneCueKind[] = [
    "footstep",
    "splash",
    "particle",
    "sound",
    "emote",
    "hover_hint",
    "animation_transition",
  ];
  const effect = kinds.find((kind) => input.effect === kind);
  if ("effect" in input && effect === undefined)
    throw new ContractDecodeError("effect", "unknown scene cue kind");
  const keys = [
    ...(input.requireVisitorIdentity === true ? ["requireVisitorIdentity"] : []),
    ...(effect === undefined ? [] : ["effect"]),
    "schemaVersion",
    "tenantId",
    "worldId",
    "timelineId",
    "spaceId",
    "routingEpoch",
    "authorityEpoch",
    "command",
  ];
  if (
    Object.keys(input).length !== keys.length ||
    keys.some((key) => !(key in input)) ||
    Object.keys(input).some((key) => !keys.includes(key)) ||
    input.schemaVersion !== 1
  )
    throw new ContractDecodeError("request", "invalid envelope");
  const scope = decodeBrowserScope({
    tenantId: input.tenantId,
    worldId: input.worldId,
    timelineId: input.timelineId,
    spaceId: input.spaceId,
  });
  if (
    typeof input.routingEpoch !== "string" ||
    !/^(0|[1-9][0-9]*)$/u.test(input.routingEpoch) ||
    typeof input.authorityEpoch !== "string" ||
    !/^(0|[1-9][0-9]*)$/u.test(input.authorityEpoch)
  )
    throw new ContractDecodeError("epochs", "canonical decimal strings required");
  const command = decodeCommandEnvelope<string, unknown>(
    plainValue(decodeCanonicalNode(input.command)),
    {
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
      kind: "world",
      id: scope.worldId,
    },
    (payload) => payload,
  );
  if (JSON.stringify(encodeCanonicalNode(command)) !== JSON.stringify(input.command))
    throw new CanonicalNodeError("command node is not canonical");
  if (input.requireVisitorIdentity === true && !isVisitorCommand(command.type))
    throw new ContractDecodeError("requireVisitorIdentity", "expected a visitor command");
  if (isTrustedId(command.commandId))
    throw new ContractDecodeError("command.commandId", "reserved for trusted commands");
  // Only the purchase route builds a purchase's command (`POST /v1/runtime/purchases`).
  if (PURCHASE_COMMAND_TYPES.includes(command.type) || isPurchaseCommandId(command.commandId))
    throw new ContractDecodeError("command", "reserved for purchases");
  if (command.type === "confrontation.start" || command.type === "confrontation.act")
    throw new ContractDecodeError("command.type", "reserved for the local confrontation host");
  if (command.type === "object.give")
    throw new ContractDecodeError("command.type", "reserved for gifts");
  if (command.type === VISITOR_ANSWER)
    throw new ContractDecodeError("command.type", "reserved for a resident's own answer");
  if (isAuthoringCommandType(command.type))
    throw new ContractDecodeError("command.type", "reserved for branch changeset applications");
  if (isCharacterCommand(command.type) || command.type === STANCE_ANSWER)
    throw new ContractDecodeError("command.type", "reserved for characters' own rules");
  if (command.type === SET_PLACE_SPEED)
    throw new ContractDecodeError("command.type", "reserved for the place's owner");
  if (isRuleControlCommand(command.type)) decodeRuleControl(command.type, command.payload);
  if (command.type === READ_HOLDINGS) decodeReadHoldings(command.payload);
  // These proposals derive actor identity and authority through their own admission paths.
  if (
    command.type === "social.tell" ||
    command.type === "social.teach" ||
    command.type === "social.lead" ||
    command.type === "social.invite" ||
    command.type === "social.follow" ||
    command.type === "social.promise" ||
    command.type === "social.promise-keep" ||
    command.type === "social.promise-break" ||
    command.type === "social.wait" ||
    command.type === "social.refuse" ||
    command.type === "social.demonstrate" ||
    command.type === "actor.policy-propose" ||
    // A grower answers an offer and withdraws its own only through its own proposal.
    command.type === "shop.pay" ||
    command.type === "delivery.act" ||
    command.type === "trade.accept" ||
    command.type === "trade.decline" ||
    command.type === "trade.withdraw" ||
    // Whoever owns a thing says who else may do as they like with it.
    command.type === "object.allow" ||
    // Nor does a member make a grower offer its goods to a visitor: that is the grower's own work.
    (command.type === "trade.offer" &&
      typeof command.payload === "object" &&
      command.payload !== null &&
      "toPersonaId" in command.payload)
  )
    throw new ContractDecodeError("command", "reserved for actor capability proposals");
  return {
    scope,
    epochs: {
      routingEpoch: BigInt(input.routingEpoch),
      authorityEpoch: BigInt(input.authorityEpoch),
    },
    command,
    ...(input.requireVisitorIdentity === true ? { requireVisitorIdentity: true } : {}),
    ...(effect === undefined ? {} : { effect }),
    ...(isClockCommand(command.type)
      ? { clockCommand: decodeClockCommand(command.type, command.payload) }
      : {}),
  };
}

/** The fields a server-built command's server chooses; a retry reuses the first attempt's. */
export interface BuiltCommandFields {
  readonly epochs: RuntimeEpochs;
  readonly issuedAt?: string;
  readonly context?: { readonly correlationId: string; readonly requestId: string };
}

/** What `prepareBuilt` hands its builder: the server-chosen fields and the expected revision. */
export interface PreparedCommandFields extends BuiltCommandFields {
  /**
   * The revision the first attempt expected, or, when the caller asked for it (`revision`), the
   * space's now for a first attempt.
   */
  readonly expectedRevision?: bigint;
  /**
   * The principal the first attempt was sealed under, given only when the caller asked to match
   * the prior attempt whoever sent it (`priorPrincipal`): the builder seals the command as it.
   */
  readonly principalId?: import("@clockgrove/contracts").PrincipalId;
}

/** What screening an act's text needs of the database, asked with the act's own question. */
export interface ActScreening {
  /** The personal-details judge's call for it (`personalDetailsCall`). */
  readonly judgeCall?: string;
  /** It holds a sensitive-looking detail, which the pack may have written. */
  readonly sensitive?: boolean;
}

/** What a `prepareBuilt` caller asks for beyond the server-chosen fields. */
export interface PrepareBuiltOptions {
  readonly talkMessage?: string;
  readonly settledMode?: WorldModeState;
  readonly correlationId?: import("@clockgrove/contracts").CorrelationId;
  /** Read the space's revision for a first attempt (one more transaction; purchases only). */
  readonly revision?: true;
  /**
   * Match a prior attempt by its content, not by the principal that sent it: a prior attempt is
   * rebuilt and compared under its own sealing principal, so a second holder's same request
   * replays it rather than reusing its command ID (purchases).
   */
  readonly priorPrincipal?: true;
  readonly screening?: ActScreening;
  /**
   * A command this one needs committed (a refund's grant), matched to its receipt as a prior attempt
   * is: `needed` says whether it was.
   */
  readonly needs?: {
    readonly commandId: CommandId;
    readonly build: (fields: PreparedCommandFields) => WorldCommandInput;
  };
}

// Keep private receipt attribution local to preparation. It is never part of the wire result.
const privateRecipients = new WeakMap<
  WorldCommandResult,
  CommandEnvelope<string, unknown>["attribution"]
>();

export function privateVisitorReceipt(result: WorldCommandResult): boolean {
  const { value } = result;
  return (
    value.status === "committed" &&
    (value.elementOutcomes !== undefined ||
      value.found !== undefined ||
      value.soundChanges !== undefined ||
      value.sounds !== undefined ||
      // What a player's own words became is theirs until the act itself is seen.
      value.chosen !== undefined)
  );
}

/** A visitor may change the clock to record availability or to advance play. */
export const movedTheClock = ({ events }: WorldCommandResult) =>
  events.some(({ type }) => type === CLOCK_POLICY_CHANGED);

export function authorizeVisitorReceipt(
  result: WorldCommandResult,
  context: TrustedExecutionContext,
): void {
  if (!privateVisitorReceipt(result)) return;
  const recipient = privateRecipients.get(result);
  if (
    !context.worldMembershipId ||
    !context.personaId ||
    recipient?.principalId !== context.principalId ||
    recipient.worldMembershipId !== context.worldMembershipId ||
    recipient.personaId !== context.personaId
  )
    throw new AuthorizationRefusedError(VISITOR_DENIED);
}

export interface PreparedBuiltCommand {
  readonly wordHistory?: import("@clockgrove/persistence").WordHistory;
  readonly introductions?: readonly string[];
  readonly passed?: VisitorSurroundings["passed"];
  readonly resumeWords?: import("@clockgrove/persistence").PendingWords;
  readonly installation?: ActInstallation;
  readonly tenantMember: boolean;
  readonly ready: boolean;
  readonly input?: WorldCommandInput;
  readonly stored?: WorldCommandResult;
  readonly storedPersonaId?: WorldPersonaId;
  /** The space's mode, read for a command not yet decided (0085). */
  readonly mode?: WorldModeState;
  /** The act's own question found its live place, so its owner need not ask for it (issue 2051). */
  readonly placed?: true;
  /** On a branch whose rows for this place are there, who the caller is (`mayWriteBranch`). */
  readonly branchMember?: BranchMember;
  /** What was read and admitted for the judge of the act's text, when `screening` named its call. */
  readonly judgement?: PreparedJudgement;
  /** The sensitive-looking values the pack wrote, read when `screening` says the text holds one. */
  readonly authored?: () => ReadonlySet<string>;
  /** Whether the command `needs` names was committed; absent when none was named. */
  readonly needed?: boolean;
}

/** A decided receipt as its exact retry is answered, with the persona it was decided for. */
function replayedCommand(commandId: CommandId, stored: StoredJournalOutcome<WorldCommandValue>) {
  const result: WorldCommandResult = {
    commandId,
    outcome: stored.status,
    value: restoreWorldCommandValue(stored.result.value),
    events: stored.result.events,
  };
  if (privateVisitorReceipt(result) && stored.attribution)
    privateRecipients.set(result, stored.attribution);
  return { result, personaId: stored.attribution?.personaId };
}

/** The question's part for the text's screening. */
const screeningQuestion = ({ judgeCall, sensitive }: ActScreening = {}) => ({
  ...(judgeCall === undefined ? {} : { judgeCall }),
  // Every resource for a sensitive-looking detail; the judge reads the visitor policy alone.
  ...(sensitive === true
    ? { resourceKinds: [] }
    : judgeCall === undefined
      ? {}
      : { resourceKinds: ["policies"] }),
});

/** The sensitive-looking values among an installed pack's resources. */
function authoredValues(resources: readonly Pick<WorldActResource, "path" | "content">[]) {
  // The authored strings, decoded as the pack reader decodes them, so an escape never joins a value.
  return authoredSensitiveValues(
    resources.map((resource) => {
      try {
        return decodeResource(resource.content, resource.path);
      } catch {
        return resource.content;
      }
    }),
  );
}

function screeningPolicy(policies: readonly Pick<WorldActResource, "path" | "content">[]) {
  if (policies.length === 0) throw new Error("personal-details policies unavailable");
  return policies.map((resource) => decodeResource(resource.content, resource.path));
}

function judgedSpace(
  kind: string | undefined,
  invitedPlayers: boolean | undefined,
  policies: readonly Pick<WorldActResource, "path" | "content">[],
): PersonalDetailsSpace {
  if (kind !== "live" && kind !== "branch")
    throw new Error("personal-details timeline unavailable");
  const decoded = screeningPolicy(policies);
  const policy = visitorPolicyOf(decoded);
  return {
    crisis: crisisReferralWorldPolicyOf(decoded),
    names: policy?.entities.map((entity) => entity.name) ?? [],
    places: policy?.spaces.map((space) => space.name) ?? [],
    open: invitedPlayers !== true,
    branch: kind === "branch",
  };
}

/**
 * What an act without a stored answer goes on with. A live world's place is known this way; a
 * branch's only once its first write made the branch's rows, and only to who may write there.
 */
function undecidedAct(
  scope: RuntimeScope,
  asked: Extract<WorldActAnswer<unknown>, { tenantMember: true }>,
  { judgeCall, sensitive }: ActScreening = {},
) {
  const { ready, mode, place, timelineKind, branchMember, admission, resources } = asked;
  const branch = scope.timelineId.startsWith("branch:");
  return {
    tenantMember: true,
    ...(asked.installation && { installation: asked.installation }),
    ready,
    mode,
    ...(place === undefined || branch ? {} : { placed: true as const }),
    ...(place === undefined || !branch || branchMember === undefined ? {} : { branchMember }),
    ...(judgeCall === undefined || timelineKind === undefined
      ? {}
      : {
          judgement: {
            call: judgeCall,
            watchedEntry: asked.watchedEntry !== false,
            ...(place && { revision: place.revision }),
            ...(asked.players && { players: asked.players }),
            world: () =>
              judgedSpace(
                timelineKind,
                asked.invitedPlayers,
                resources?.filter(({ kind }) => kind === "policies") ?? [],
              ),
            ...(admission === undefined
              ? {}
              : { admission: spaceAdmission(scope, "personal_details", admission) }),
          },
        }),
    ...(sensitive !== true || resources === undefined
      ? {}
      : { authored: () => authoredValues(resources) }),
  };
}

/** Reads the server-chosen fields back out of a receipt's canonical command bytes. */
function builtFieldsOf(bytes: Uint8Array, commandId: CommandId): PreparedCommandFields {
  const field = (node: unknown, key: string): unknown => {
    if (!Array.isArray(node) || node[0] !== "record" || !Array.isArray(node[1]))
      throw new CommandIdempotencyInvariantError(commandId);
    return (node[1] as [string, unknown][]).find(([name]) => name === key)?.[1];
  };
  const leaf = (node: unknown, kind: "string" | "bigint"): string => {
    if (!Array.isArray(node) || node[0] !== kind || typeof node[1] !== "string")
      throw new CommandIdempotencyInvariantError(commandId);
    return node[1];
  };
  const [, root] = JSON.parse(new TextDecoder().decode(bytes)) as [string, unknown];
  const epochs = field(root, "epochs");
  const command = field(root, "command");
  const context = field(command, "context");
  const revision = field(field(command, "expected"), "partitionRevision");
  const principal = field(root, "principalId");
  return {
    ...(revision === undefined ? {} : { expectedRevision: BigInt(leaf(revision, "bigint")) }),
    ...(principal === undefined
      ? {}
      : { principalId: leaf(principal, "string") as import("@clockgrove/contracts").PrincipalId }),
    epochs: {
      routingEpoch: BigInt(leaf(field(epochs, "routingEpoch"), "bigint")),
      authorityEpoch: BigInt(leaf(field(epochs, "authorityEpoch"), "bigint")),
    },
    issuedAt: leaf(field(command, "issuedAt"), "string"),
    context: {
      correlationId: leaf(field(context, "correlationId"), "string"),
      requestId: leaf(field(context, "requestId"), "string"),
    },
  };
}

export { worldCommandBytes };

export function worldAuthorization(context: TrustedExecutionContext): RuntimeAuthorizationContext {
  return {
    tenantId: context.tenantId,
    correlationId: context.correlationId,
    principalId: context.principalId,
    privacyCeiling: context.privacyCeiling,
    callerKind: context.callerKind,
    authentication: context.authentication,
    ...(context.facts?.role === "owner" && { claimsOwner: true }),
  };
}

/** No partition exists on which to record the ordinary denied receipt. */
export function unplacedDenial(
  commandId: CommandId,
  denial: RuntimeAuthorizationDenial,
): WorldCommandResult {
  return {
    commandId,
    outcome: "rejected",
    value: { status: "denied", reasonCode: denial.reasonCode },
    events: [],
  };
}

class PreviewEventBudget extends Error {}
class PreviewNextDeadline extends Error {}

class PreviewKernelProbe extends Error {
  constructor(
    readonly firstMaterial: string | null,
    readonly budget = false,
  ) {
    super("bounded preview kernel probe");
  }
}

/** A caller invited only to watch a private world: they see it from where visitors enter, and act nowhere. */
export function isWorldWatcher(context: Pick<TrustedExecutionContext, "roles">) {
  return context.roles.map(String).includes("world-watcher");
}

/** A caller who only looks on: a watcher, or an owner of the town who oversees a private world uninvited. */
export function isWorldOnlooker(context: Pick<TrustedExecutionContext, "roles">) {
  return isWorldWatcher(context) || context.roles.map(String).includes("world-overseer");
}

/** Where a watcher stands: the place the pack lets visitors in by. */
export const watcherPlace = (policy: Pick<VisitorMap, "entrySpaceId">) =>
  decodeOpaqueId(policy.entrySpaceId, "SpaceId");

/** What a read for a visitor says of one who only watches: they never join, and still see from there. */
function watchingFrom(watching: boolean, policy: Pick<VisitorMap, "entrySpaceId">) {
  return { watching, ...(watching && { watchesFrom: watcherPlace(policy) }) };
}

/** Refuses a watcher an act that a member's right to observe otherwise admits. */
export function refuseWatcher(context: Pick<TrustedExecutionContext, "roles">): void {
  if (isWorldWatcher(context)) throw new AuthorizationRefusedError("a watcher takes no part");
}

/** Refuses an onlooker talk with those in the world, which the right to observe otherwise admits. */
export function refuseOnlooker(context: Pick<TrustedExecutionContext, "roles">): void {
  if (isWorldOnlooker(context)) throw new AuthorizationRefusedError("an onlooker takes no part");
}

/** A visitor as others see them: no account name, only the persona's public id. */
/**
 * A place's owner (issue 1968): the journal that keeps its partition in memory and writes its acts in
 * batches, and the signal that an act is stepped into that memory, so its owner may take the next.
 */
export interface OwnedPlace {
  readonly joining?: boolean;
  readonly freshAlarm?: boolean;
  readonly admission?: NonNullable<PlaceActOptions["admission"]>;
  readonly looks?: KeptLooks;
  readonly journal: PostgreSqlPlaceJournal;
  readonly stepped?: () => void;
  /** Counts the round trips the journal makes for this act or alarm (`OwnerActivation.counted`). */
  readonly meter?: (client: PostgreSqlClient) => PostgreSqlClient;
  /**
   * An alarm's or catch-up's: awaits a database wait while the owner lets client acts step on the
   * memory (`OwnerMailboxLane.beside`), so an act that arrives during a write goes into the next one.
   */
  readonly beside?: <T>(wait: Promise<T>) => Promise<T>;
  /** How a client act stands to the due steps before it and the memory its time was earned on. */
  readonly turn?: Pick<PlaceActOptions, "group" | "basis" | "alone" | "receiptOnly">;
}

/** The time a client act runs at (none: the stored time) and the clock policy it was decided under. */
type ClockRun = Readonly<{
  earned?: bigint;
  policyVersion: bigint;
  /** The place's memory it was earned on, if it was. */
  basis?: number;
}>;

/** The clock facts an alarm plan reads: the clock owner's row, or a place memory's. */
type AlarmFacts = Pick<
  ClockOwnerState,
  | "policy"
  | "horizon"
  | "gameDeadline"
  | "nextDueAt"
  | "continuation"
  | "simulationTime"
  | "previewStopped"
>;

/** An alarm's next time. */
export interface AlarmPlan {
  readonly gameDeadline?: bigint;
  readonly policyVersion: bigint;
  readonly nextAlarmAt: number | null;
  readonly previewStopped?: true;
  /** Set where time moves with play. */
  readonly played?: true;
  /** The place's time isn't the world's, so its owner keeps looking. */
  readonly paced?: true;
}

/** When the native alarm fires next, from the clock facts and the wall time. */
function alarmPlanOf(owner: AlarmFacts, wallTime: bigint): AlarmPlan {
  const plan = simulationAlarm(owner, wallTime);
  const deadline = owner.gameDeadline;
  if (!owner.policy.running || owner.previewStopped || owner.continuation || deadline == null)
    return plan;
  const at = Number(deadline < 8_640_000_000_000_000n ? deadline : 8_640_000_000_000_000n);
  return { ...plan, gameDeadline: deadline, nextAlarmAt: Math.min(plan.nextAlarmAt ?? at, at) };
}

function simulationAlarm(owner: AlarmFacts, wallTime: bigint): AlarmPlan {
  const { policy, nextDueAt } = owner;
  // Where time moves with play, only what the last act left to live through is ever due: all of it,
  // also the stretch after its last deadline (`livePlayed`).
  if (policy.time === "play")
    return {
      policyVersion: policy.version,
      // A game's ending may have stopped it for good.
      nextAlarmAt:
        !policy.running || clockAdvanceComplete(owner, policy.simulationAnchor) ? null : now(),
      played: true,
    };
  const paced = policy.pace !== undefined;
  if (!policy.running || (!owner.continuation && nextDueAt === null && !paced))
    return { policyVersion: policy.version, nextAlarmAt: null };
  // A running preview with pending work rechecks the recorded stop once per minute.
  // Keeping this wake allows a later world-wide resume to restart every such partition.
  if (owner.previewStopped)
    return {
      policyVersion: policy.version,
      nextAlarmAt: now() + 60_000,
      previewStopped: true as const,
    };
  const horizon = owedThrough(policy, owner.horizon, wallTime);
  const earned = clockEarnedSimulationTime(policy, wallTime);
  const immediate =
    owner.continuation ||
    (nextDueAt !== null && nextDueAt <= horizon) ||
    (nextDueAt !== null && nextDueAt <= earned && earned > horizon);
  const due = immediate
    ? 0n
    : nextDueAt === null
      ? undefined
      : wallMsUntil(policy, nextDueAt, wallTime);
  const look = BigInt(PACE_LOOK_MS);
  const delay = due === undefined || (paced && look < due) ? look : due;
  // Date's maximum timestamp is also within the integer-safe range used by native alarms.
  const deadline = BigInt(now()) + delay;
  return {
    policyVersion: policy.version,
    nextAlarmAt: Number(deadline < 8_640_000_000_000_000n ? deadline : 8_640_000_000_000_000n),
    ...(paced ? { paced: true as const } : {}),
  };
}

export function publicVisitor(
  state: WorldState,
  personaId: string,
  playerNames?: ReadonlyMap<string, string> | undefined,
) {
  const chosen = playerNames
    ? playerNames.get(personaId)
    : state.visitors?.find((body) => body.personaId === personaId)?.playerName;
  return {
    id: personaId,
    name: chosen ?? guestLabel(personaId) ?? "A visitor",
    kind: "visitor",
  } as const;
}

/** The parts of a clock policy that change nothing a player should be told. */
type UntoldClock =
  | "schemaVersion"
  | "version"
  | "simulationAnchor"
  | "wallAnchor"
  | "catchUpCapMs"
  | "forkPauseBoundMs"
  | "wait"
  | "agreement"
  | "slowestSpeedPercent"
  | "slowed"
  // A player is told their own of these, as `clockChanges`.
  | "reports"
  | "skip"
  | "shared";

/**
 * How a world's time moves, as its players are told. Every field of the policy is told or listed as
 * untold, so a new way for time to move does not compile until it is said here.
 */
function timeOf(policy: TimelineClockPolicy) {
  const {
    running,
    simulationMillisecondsPerWallMillisecond: speed,
    time,
    pace,
    ...untold
  } = policy;
  untold satisfies Record<Exclude<keyof typeof untold, UntoldClock>, never>;
  // Only as a player acts, by the length of each act: no speed, as the wall moves nothing.
  if (time === "play") return { moves: "play" as const, running };
  return {
    /** `own`: by itself, whether or not anyone acts. */
    moves: "own" as const,
    running,
    /** The world's milliseconds in each real one. */
    speed,
    /** How much of that speed the player's own place runs at, while it has a pace of its own. */
    ...(pace && { placeSpeedPercent: placeSpeedPercent(policy) }),
  };
}

/** Where the visitor stands, and what they know. */
function standingOf(
  { anchor, senses }: Pick<VisitorView, "anchor" | "senses">,
  personaId: WorldPersonaId,
): Standing {
  return {
    anchor,
    observer: { personaId, senses },
  };
}

/** The pack's map as this persona sees it, with what they know. */
export function sightOf(
  { policy: installed, facts, spaceDefinitions }: InstalledVisitorPolicy,
  state: WorldState,
  view: VisitorView,
  identity: Parameters<typeof seenMap>[1]["identity"],
  brought: PlaceGlance["brought"],
) {
  const standing = standingOf(view, identity.personaId);
  const { anchor, observer } = standing;
  const policy = seenMap(installed, {
    state,
    identity,
    anchor,
    senses: observer.senses,
    possessions: view.possessions,
    brought,
  });
  const { possessions, beside } = view;
  return {
    policy,
    facts: policy.facts ?? facts,
    spaceDefinitions,
    ...standing,
    possessions,
    beside,
    brought,
    act: view.body?.standing,
    moves: view.body?.moves ?? 0,
  };
}

/** Leaves the journal through rollback, carrying only what the visitor may hear. */
class VisitorPreview extends Error {
  constructor(
    readonly answer:
      | { status: "accepted" }
      | { status: "confirm" | "refused"; refusal: { code: string; reason: string | null } },
  ) {
    super("visitor preview");
  }

  static from(value: WorldCommandValue) {
    if (value.status === "refused") {
      const { code, reason } = value.refusal;
      return new VisitorPreview({
        status: code === "confirmation-required" ? "confirm" : "refused",
        refusal: { code, reason: reason ?? null },
      });
    }
    if (value.status === "denied")
      return new VisitorPreview({
        status: "refused",
        refusal: { code: value.reasonCode, reason: VISITOR_DENIED },
      });
    return new VisitorPreview({ status: "accepted" });
  }
}

interface LookDelivery {
  history?: { id: string; summary: Record<string, unknown>; recorded(): void };
  through: bigint;
  ready: "all" | "town" | "none";
  news?: import("./guest-citations.js").NewsRequest & {
    worldMedia?: string;
    present?: Parameters<typeof lookFields>[0]["present"];
    receive(value: Awaited<ReturnType<typeof readGuestPerceptions>>): void;
  };
}

/** The families' own reads, such as a plot's state, which `ownerReads` answers. */
export interface PostgreSqlCommandOwner extends OwnerReads {}

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: the constructor gives every one of them.
export class PostgreSqlCommandOwner {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly metrics: RuntimeMetrics = NO_METRICS,
    private readonly notifier?: JournalPostCommitNotifier,
    readonly reader = new PostgreSqlWorldOwnerReader(client),
    private readonly model?: ReturnType<typeof refereeModel>,
    private readonly utility?: UtilityDriver,
    private readonly historyArtifacts?: (client: PostgreSqlClient) => PostgreSqlArtifactStore,
  ) {
    Object.assign(
      this,
      ownerReads((scope, context, name, stored) => this.sightedRead(scope, context, name, stored)),
    );
  }
  /**
   * The visitors of a world with the pack's plain facts: what looking closely tells, what their loads
   * are weighed by when it is `carrying`, and what a thing does used on a character.
   */
  private factualVisitors({
    installed: resources,
    facts,
  }: Awaited<ReturnType<PostgreSqlWorldOwnerReader["actContent"]>>) {
    const installed = installedVisitors(resources, facts);
    if (!facts.length) return installed;
    indexVisitorMap({ ...installed.policy, facts });
    return { ...installed, facts };
  }
  /** Joining can claim unread news. Read the optional away report before
   * releasing that cut, and only after the place has passed its readiness check. */
  async returningLook<T>(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    look: (owner: PostgreSqlCommandOwner) => Promise<T>,
  ) {
    const checks = playChecks();
    if (!checks?.returning) return look(this);
    const { result, away } = await withHistorySnapshot(
      this.client,
      worldAuthorization(context),
      async (client, optional) => {
        const owner = new PostgreSqlCommandOwner(
          client,
          this.metrics,
          this.notifier,
          new PostgreSqlWorldOwnerReader(
            client,
            undefined,
            this.historyArtifacts?.(client),
            this.reader.playerKeys,
          ),
          this.model,
          this.utility,
          this.historyArtifacts,
        );
        const result = await look(owner);
        const away =
          typeof result === "string"
            ? undefined
            : await optional(() => owner.visitorAway(scope, context));
        return { result, away };
      },
    );
    if (typeof result !== "string") {
      checks.returning = false;
      checks.returned = { away };
    }
    return result;
  }

  private async visitorRead(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    name: string,
    purpose?: "look" | "hint",
    stored?: HydratedWorldOwner,
    keepRows = false,
    onPack?: (held: boolean) => void,
  ) {
    const watching = isWorldWatcher(context);
    assertWorldCommandContext(context, scope, watching ? "runtime:world-observe" : undefined);
    const { worldMembershipId, personaId } = context;
    if (!worldMembershipId || !personaId) throw new AuthorizationRefusedError(VISITOR_DENIED);
    const authorization = worldAuthorization(context);
    placeRead(name, !stored);
    // Read personal evidence and the physical head together. Branches retain their fork-aware reader.
    const question = name === "visitorMap" || name === "visitorHint" ? name : undefined;
    const snapshot =
      !stored &&
      !scope.timelineId.startsWith("branch:") &&
      (question || name === "visitorGames" || name === "visitorPlot" || name === "visitorAway")
        ? await this.reader.lookSnapshot(
            authorization,
            scope,
            { worldMembershipId, personaId },
            watching,
            true,
            KeptLooks.pack,
            false,
            false,
            undefined,
            undefined,
            undefined,
            question,
            visitorQuestion.getStore(),
          )
        : undefined;
    const state =
      stored ?? snapshot?.stored ?? (await this.reader.hydrate(authorization, scope, keepRows));
    const { installed: resources, facts } =
      snapshot ??
      (await this.reader.visitorContent(
        authorization,
        scope,
        purpose === "hint" || (purpose === "look" && !watching)
          ? ["policies", "spaces"]
          : "policies",
        onPack,
      ));
    const installed = installedVisitors(resources, facts);
    if (installed.contentHash !== state.packContentHash)
      throw new AuthorizationRefusedError(VISITOR_DENIED);
    return {
      reader: this.reader,
      ...(snapshot && { snapshot }),
      authorization,
      state,
      installed,
      resources,
      visitor: {
        ...scope,
        partitionId: state.partitionId,
        worldMembershipId,
        personaId,
        ...watchingFrom(watching, installed.policy),
      },
      watching,
    };
  }

  /** The installed pack's decoded policies, read once for a Settings read. */
  async installedPolicies(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<readonly unknown[]> {
    // Every installed pack has spaces (provisioning refuses NO_SPACES), so a pack without policies
    // reads as declaring nothing while a world that is not installed is still refused.
    const installed = await this.reader.installedResources(worldAuthorization(context), scope, [
      "policies",
      "spaces",
    ]);
    return installed.resources
      .filter(({ kind }) => kind === "policies")
      .map(({ content, path }) => decodeResource(content, path));
  }

  /** Who the caller is there and, unless `revision` is false, the state their next act starts from. */
  async visitorContext(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    revision = true,
    history?: HistoryRequest,
    forWords?: false | ((context: import("@clockgrove/persistence").WordContext) => void),
    confirm?: string,
    currentRevision?: bigint | "admitted",
  ) {
    assertWorldCommandContext(context, scope);
    const { worldMembershipId, personaId } = context;
    if (
      context.callerKind !== "person" ||
      !context.privacyCeiling.allowedCategories.includes("public_scene") ||
      !worldMembershipId ||
      !personaId
    )
      throw new AuthorizationRefusedError(VISITOR_DENIED);
    const authorization = worldAuthorization(context);
    placeRead("commandContext", false);
    const door = playDestination(scope, context.principalId);
    const prepared = door?.preparation;
    const refusal =
      history && "save" in history && history.save.outcome.status === "refused"
        ? history.save
        : undefined;
    const place =
      prepared?.tenantMember && (!playChecks()?.used || refusal) ? prepared.place : undefined;
    const known = forWords
      ? wordIntroductions(scope, { worldMembershipId, personaId }, authorization.principalId)
      : undefined;
    const words =
      confirm === undefined && door?.player === context.principalId ? door.words : undefined;
    const installation = prepared?.tenantMember && prepared.installation;
    if (forWords && words && place && installation) {
      // Names learned since arrival survive ordinary speech but never a new visit or undo.
      forWords({
        wordHistory: words.wordHistory,
        passed: words.passed,
        installation: { ...installation, principalId: context.principalId },
        revision: place.revision.toString(),
        ...(known &&
          known.partition === place.partitionId &&
          known.pack === installation.contentHash &&
          BigInt(known.sequence) <= words.covered &&
          (BigInt(known.sequence) === words.covered || BigInt(known.sequence) >= words.start) && {
            introductions: [...known.names],
          }),
      });
    }
    const route =
      place && (!forWords || (words && installation))
        ? place
        : await this.reader.route(
            authorization,
            scope,
            false,
            forWords,
            known,
            { worldMembershipId, personaId },
            confirm,
          );
    const localRevision =
      place && (currentRevision === "admitted" ? place.revision : currentRevision);
    const partitionId = route.partitionId;
    const sequence =
      refusal && !place
        ? ((
            await guestScenePosition(this.client, authorization, {
              ...scope,
              partitionId,
              personaId,
              worldMembershipId,
            })
          ).consumed ?? 0n)
        : 0n;
    return {
      ...(history &&
        (refusal && place
          ? await saveRefusal(
              this.client,
              authorization,
              scope,
              refusal,
              partitionId,
              personaId,
              worldMembershipId,
            )
          : await playerHistory(this.client, authorization, scope, history, {
              partitionId,
              sequence,
            }))),
      version: 1,
      ...scope,
      worldMembershipId,
      personaId,
      routingEpoch: route.routingEpoch.toString(),
      authorityEpoch: route.routingEpoch.toString(),
      ...(revision && {
        // Catch-up at the place can advance the partition after admission.
        partitionRevision: (
          localRevision ?? (await this.reader.revision(authorization, scope))
        ).toString(),
      }),
    };
  }

  /**
   * What every player is told of the world they are in: how its time moves, and the acts it has for
   * them beside those a look lists. Someone who left is told too, and may do nothing. One whose body
   * stepped out of the world is told what is open once they are back, as their next act brings them.
   */
  async visitorWorld(scope: RuntimeScope, context: TrustedExecutionContext) {
    const read = await this.visitorRead(scope, context, "visitorWorld", "look");
    return this.projectWorld(scope, context, read, () => this.visitorSight(read));
  }

  private async projectWorld(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    read: Awaited<ReturnType<PostgreSqlCommandOwner["visitorRead"]>>,
    getSight: () => Promise<ReturnType<typeof sightOf>>,
    requests?: Parameters<typeof lookFields>[0]["requests"],
  ) {
    const fresh = requests?.world;
    const { authorization, state, installed, visitor, watching, resources } = read;
    const { principalId } = authorization;
    const self = { ...visitor, principalId };
    const stored = state.document.state;
    const visitors = visitorsOf(stored);
    const body = visitors.body(self);
    const room = body?.spaceId;
    const targets =
      !watching && room && (stored.breaks || stored.structure || stored.elements)
        ? restoreTargets(
            withAmounts(
              { ...installed.policy, ...(installed.facts && { facts: installed.facts }) },
              installed.policy.amounts,
              stored,
            ),
            { state: stored, possessions: visitors.held() },
            { ...self, senses: sensesOf(visitors, self) },
            room,
          )
        : undefined;
    const { policy, undo, restore, assists } =
      fresh && state.clockPolicy
        ? {
            policy: state.clockPolicy,
            undo: fresh.undo,
            assists: fresh.assists,
            restore:
              !!targets?.size && (fresh.restore ?? context.roles.some((role) => role === "owner")),
          }
        : await withClientTransaction(
            this.client,
            { authorization, begin: "BEGIN READ ONLY" },
            async () => {
              const policy = await readTimelineClockPolicy(this.client, visitor);
              return {
                policy,
                assists: await playerAssists(this.client, scope),
                undo: await mayUndo(this.client, visitor, policy),
                restore: !!targets?.size && (await mayRestore(this.client, visitor, context.roles)),
              };
            },
          );

    const steppedOut = body?.steppedOut?.mode === "out";
    // Match standsNow under the undo lock, including someone taking back their death.
    const present =
      (body?.steppedOut?.returnTo ?? standingIn(body)) !== null || !!body?.needs?.diedBy;
    const current = steppedOut ? returnBody(stored, self) : stored;
    // More than one family may ask who is here, side by side: they share one read.
    let here: ReturnType<ActsRead["visitors"]> | undefined;
    const world: ActsRead = {
      resources,
      authorization,
      installed,
      state: current,
      visitor,
      roles: context.roles.map(String),
      timed: policy.time === "play",
      visitors: () => {
        const placed = visitorsOf(current).all();
        here ??= (
          fresh
            ? Promise.resolve(placed.filter((body) => fresh.admitted.has(body.placedBy)))
            : visitorsWhoMay(this.client, authorization, visitor, placed)
        ).then((able) =>
          able.flatMap(({ spaceId, ...who }) => (spaceId ? [{ ...who, spaceId }] : [])),
        );
        return here;
      },
    };
    const acts = watching ? [] : await openActs(world);
    const seen =
      assists && !watching && present && !body?.needs?.diedBy ? await getSight() : undefined;
    const sight =
      steppedOut && seen
        ? sightOf(installed, current, visitorView(current, self, seen.brought), self, seen.brought)
        : seen;
    const projected = !sight
      ? undefined
      : await choices(
          {
            ...read,
            client: this.client,
            scope,
            context,
            head: state.coveredHeadSequence,
            ...(requests && { requests }),
            stored:
              fresh && requests
                ? {
                    ...state,
                    ...fresh.roster(visitors),
                    visitorAnchor: standingIn(body),
                    visitorSenses: sensesOf(visitors, self),
                    holdings: { possessions: sight.possessions, presentPersonas: [] },
                    brought: sight.brought,
                    visitorRoles: Object.fromEntries(
                      visitors.all().flatMap((body) => {
                        const roles = fresh.roles.get(body.placedBy);
                        return roles ? [[visitorKey(body), roles]] : [];
                      }),
                    ),
                    ...(fresh.shared && { sharedWorld: true as const }),
                    ...(fresh.elsewhere && { elsewhere: fresh.elsewhere }),
                    deals: requests.shopDeeds,
                  }
                : state,
            state: current,
            sight,
            person: (id) => publicVisitor(current, id),
          },
          acts,
          restore && targets ? [...targets.keys()] : [],
          steppedOut,
        );
    // A returning player sees only unbound forms until their next act.
    const judged = steppedOut ? undefined : projected;
    return {
      version: 1,
      ...scope,
      ...(!watching && { gameScore: currentGameScore(installed.policy.games, stored.games, self) }),
      ...(!assists && { assists }),
      ready: judged?.ready ?? [],
      ...(judged?.needs.length && { needs: judged.needs }),
      ...(judged && { refused: judged.refused, withheld: judged.withheld }),
      ...(judged?.refusedSenses.length && { refusedSenses: judged.refusedSenses }),
      ...(judged?.useChoices.length && { useChoices: judged.useChoices }),
      ...(judged?.holdChoices.length && { holdChoices: judged.holdChoices }),
      time: timeOf(policy),
      undo: undo && !watching && present,
      // No act brings anyone back to a world its game's ending stopped.
      ...(steppedOut && current.games?.over === undefined && { steppedOut }),
      acts: watching
        ? []
        : [...acts, ...(projected?.forms ?? []), ...(restore ? [{ kind: "restore" }] : [])],
    };
  }

  async visitorMap(scope: RuntimeScope, context: TrustedExecutionContext) {
    const { authorization, state, installed, visitor, snapshot } = await this.visitorRead(
      scope,
      context,
      "visitorMap",
    );
    const earlier =
      snapshot?.earlier ?? (await readEarlierPlaces(this.client, authorization, visitor));
    const { principalId } = authorization;
    const visitors = visitorsOf(state.document.state);
    const body = visitors.body({ ...visitor, principalId });
    const { commons, simulationTime } = state.document.state;
    const policy = commonsVisitorMap(
      installed.policy,
      commons,
      visitor.personaId,
      simulationTime,
      body?.spaceId ?? undefined,
    );
    const senses = sensesOf(visitors, { ...visitor, principalId });
    const places = visitorPlaces(
      policy,
      state.document.state,
      body,
      {
        personaId: visitor.personaId,
        senses,
      },
      earlier,
    );
    return { version: 1, ...scope, places };
  }

  /** What a family's own read is answered from (`visitor-looks/families/`). */
  private async sightedRead(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    name: string,
    stored?: SightedRead["stored"],
  ): Promise<SightedRead> {
    const read = await this.visitorRead(
      scope,
      context,
      name,
      stored ? "look" : name === "visitorHint" ? "hint" : undefined,
      stored,
    );
    const { authorization, state, installed, resources, visitor } = read;
    return {
      hint: read.snapshot?.hint,
      roles: context.roles,
      client: this.client,
      scope,
      context,
      authorization,
      visitor,
      head: state.coveredHeadSequence,
      stored: state,
      state: state.document.state,
      resources,
      installed,
      sight: await this.visitorSight(read),
      person: (id) => publicVisitor(state.document.state, id),
      reader: read.reader,
    };
  }

  /** Only a look delivered to a visitor advances read progress. Internal looks and the
   * guest tools (which acknowledge the combined feed separately) leave it alone. */
  lookCheckpoint(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): ((partitionId: string, through: bigint) => Promise<void>) | undefined {
    if (
      isWorldWatcher(context) ||
      !context.grants.some((grant) => grant === "runtime:world-observe") ||
      !context.privacyCeiling.allowedCategories.includes("public_scene")
    )
      return undefined;
    return (partitionId, through) =>
      rememberVisitorLook(
        this.client,
        worldAuthorization(context),
        { ...scope, partitionId },
        through,
      );
  }

  /** With `kept`, the space owner's memory, a look reads the things in view rather than every row. */
  async look<T = never>(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    kept?: KeptLooks,
    play = true,
    onSeen?: (partitionId: string, through: bigint) => Promise<void>,
    /** Decide whether time must advance or a crossing must finish before acknowledging a look. */
    defer?: (readiness: {
      inTransit?: boolean;
      unattended: boolean | null;
      sealedDeadline: bigint | undefined;
    }) => T | undefined,
    /** Only a words menu needs the caller's passed media. */
    onUploads?: (items: readonly { item: string; kind: "photo" | "sound" }[]) => void,
    onWorld?: (
      world: Awaited<ReturnType<PostgreSqlCommandOwner["visitorWorld"]>>,
      choices?: import("./turn-radio.js").TurnChoices,
    ) => void,
    onLeader?: (leader: import("./private-worlds.js").Leader | null) => void,
    delivery?: LookDelivery,
  ): Promise<VisitorLook | T> {
    if (kept) {
      if (
        delivery?.news &&
        (!context.grants.some((g) => g === "runtime:world-observe") ||
          !context.privacyCeiling.allowedCategories.includes("public_scene") ||
          context.callerKind !== "person")
      )
        throw new AuthorizationRefusedError(VISITOR_DENIED);
      const starts = delivery?.news && kept.newsStarts(scope);
      const send = delivery && (delivery.news || onSeen) ? delivery : undefined;
      const forWords = !!onUploads;
      // Skip the probe on a cold owner. Only a failed fence warrants a second snapshot.
      const first = await this.glancedLook(
        scope,
        context,
        kept,
        !kept.holds(scope),
        forWords,
        !!onWorld,
        send,
        starts,
      );
      const glanced =
        first === "stale"
          ? await this.glancedLook(scope, context, kept, true, forWords, !!onWorld, send, starts)
          : first;
      if (glanced === "stale") throw new Error("Missing loaded place");
      KeptLooks.used(!!glanced && !glanced.loaded);
      if (glanced) {
        const { read, sight, whole } = glanced;
        const elsewhere = read.requests.world?.elsewhere;
        const pending = defer?.({
          ...glanced.readiness,
          inTransit: sight.anchor === null && !!elsewhere?.present && !elsewhere.at,
        });
        if (pending !== undefined) return pending;
        if (glanced.passed) onUploads?.(glanced.passed);
        onLeader?.(read.requests.leader);
        const look = await this.projectLook(
          read,
          context,
          sight,
          play,
          glanced.saved ? undefined : onSeen,
          onWorld && whole && !read.watching ? delivery?.news?.present : undefined,
        );
        if (onWorld && whole) {
          onWorld(
            await this.projectWorld(
              scope,
              context,
              { ...read, state: whole },
              async () => sight,
              read.requests,
            ),
            read.requests.world?.turnChoices,
          );
        }
        if (look.ok && whole && glanced.news && delivery?.news && starts) {
          const { entering, worldMedia, receive } = delivery.news;
          receive(
            await readGuestPerceptions(
              this.client,
              this.reader,
              this.reader.historyArtifacts,
              scope,
              context,
              entering ? { entering: true } : undefined,
              undefined,
              worldMedia,
              undefined,
              {
                stored: whole,
                resources: read.resources,
                requests: read.requests,
                news: glanced.news,
                starts,
              },
            ),
          );
        }
        // Join can consume its news separately. Keep its physical cut too, so the first
        // act can describe the intervening events without reloading a snapshot.
        if (look.ok && whole) kept.delivered(scope, whole);
        if (look.ok && glanced.saved) {
          const { premise: _, ...answer } = look;
          return { ...(glanced.opening && { opening: glanced.opening }), ...answer };
        }
        return look;
      }
    }
    // A branch or an unmaterialized route still needs the lineage-aware reader.
    const read = await this.visitorRead(
      scope,
      context,
      "look",
      "look",
      undefined,
      !!kept,
      KeptLooks.pack,
    );
    const sight = await this.visitorSight(read);
    kept?.looked(scope, read.state, sight.brought);
    return this.projectLook(read, context, sight, play, onSeen);
  }

  /** Name and care selection must never claim news or reveal another visitor's
   * presence from a speculative step. Any changed fence needs a normal look. */
  async targetLook(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    kept: KeptLooks,
  ): Promise<VisitorLook | undefined> {
    const { principalId, personaId, worldMembershipId } = context;
    const door = playDestination(scope, principalId);
    const prepared = door?.preparation;
    if (
      !door?.words?.present ||
      !door.clock ||
      door.player !== principalId ||
      playChecks()?.used ||
      !prepared?.tenantMember ||
      !prepared.place ||
      !prepared.installation ||
      !worldMembershipId ||
      !personaId ||
      context.callerKind !== "person" ||
      !context.privacyCeiling.allowedCategories.includes("public_scene") ||
      isWorldWatcher(context)
    )
      return;
    assertWorldCommandContext(context, scope);
    const { place, installation } = prepared;
    const visitor = { ...scope, partitionId: place.partitionId, worldMembershipId, personaId };
    const self = { ...visitor, principalId };
    const glance = kept.glance(scope, self, () => ({ personas: [personaId] }));
    if (
      !glance?.document ||
      glance.heldForAct ||
      glance.brought.length ||
      glance.revision !== place.revision ||
      glance.headSequence !== door.words.covered ||
      glance.packContentHash !== installation.contentHash ||
      glance.fence?.partitionId !== place.partitionId ||
      glance.fence.streamId !== place.streamId ||
      glance.fence.routingEpoch !== place.routingEpoch ||
      glance.fence.ownerGeneration !== door.clock.generation ||
      !(await kept.committed(glance))
    )
      return;
    const selected = this.reader.targetContent(installation, door.words.present);
    if (!selected) return;
    const { installed: resources, facts, present } = selected;
    const state = glance.document.state;
    const sight = sightOf(
      installedVisitors(resources, facts),
      state,
      visitorView(state, self, []),
      self,
      [],
    );
    const view = lookAsVisitor(
      sight.policy,
      sight.anchor,
      state,
      sight.possessions,
      sight.observer,
    );
    // Resolving a name in the dark needs the caller's introduction history.
    if (
      !view.ok ||
      !visitorRoomSight(sight.policy, view.spaceId, state, sight.observer.senses).visible
    )
      return;
    const look = {
      visitor,
      state,
      resources,
      sight,
      view,
      watching: false,
      client: this.client,
      authorization: worldAuthorization(context),
      head: glance.headSequence,
      clockPolicy: glance.clockPolicy,
      person: (id: string) => publicVisitor(state, id),
    };
    const people = await peopleHere(look, true, present);
    const scene = livingLook(look);
    return {
      ...view,
      entities: scene.view.entities,
      carried: scene.carried,
      people: people.map(look.person),
      ...(await lookFields({ ...look, play: true }, people)),
    };
  }

  private async glancedLook(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    kept: KeptLooks,
    load: boolean,
    forWords: boolean,
    withWorld: boolean,
    delivery?: LookDelivery,
    starts?: ReturnType<KeptLooks["newsStarts"]>,
  ) {
    const watching = isWorldWatcher(context);
    assertWorldCommandContext(context, scope, watching ? "runtime:world-observe" : undefined);
    const { worldMembershipId, personaId } = context;
    if (!worldMembershipId || !personaId) throw new AuthorizationRefusedError(VISITOR_DENIED);
    const authorization = worldAuthorization(context);
    // Capture before the statement can acknowledge anything. A pending
    // write must settle before PostgreSQL can use this head as its fence.
    const captured =
      delivery && !load
        ? kept.glance(
            scope,
            { principalId: authorization.principalId, worldMembershipId, personaId },
            () => ({ personas: [personaId] }),
          )
        : undefined;
    if (
      delivery &&
      !load &&
      (!captured?.fence || !captured.document || !(await kept.committed(captured)))
    )
      return "stale" as const;
    const history = withWorld && !watching ? delivery?.history : undefined;
    const snapshot = () =>
      this.reader.lookSnapshot(
        authorization,
        scope,
        { worldMembershipId, personaId },
        watching,
        load,
        KeptLooks.pack,
        forWords,
        withWorld,
        kept.known,
        watching
          ? undefined
          : recognitionHint(scope, { worldMembershipId, personaId }, authorization.principalId),
        delivery && {
          ...(history && { history }),
          ready: delivery.ready,
          through: delivery.through,
          ...(captured && { memory: captured }),
          ...(delivery.news && {
            news: {
              entering: delivery.news.entering,
              ...(delivery.news.placeId !== undefined && { placeId: delivery.news.placeId }),
              within: OPEN_WITHIN_S,
              starts: Array.from(starts ?? [], ([sequence, { partitionId, packContentHash }]) => ({
                sequence: String(sequence),
                partition: partitionId,
                pack: packContentHash,
              })),
            },
          }),
        },
      );
    const head = await snapshot();
    if (!head) return undefined;
    if (head.recorded) history?.recorded();
    const { installed: resources, facts } = head;
    const { installed, named } = kept.forGlance(resources, facts);
    const { partitionId } = head;
    const visitor = {
      ...scope,
      partitionId,
      worldMembershipId,
      personaId,
      ...watchingFrom(watching, installed.policy),
    };
    const self = { ...visitor, principalId: authorization.principalId };
    if (
      captured?.document &&
      (captured.headSequence !== head.headSequence ||
        captured.revision !== head.revision ||
        captured.packContentHash !== resources.contentHash ||
        captured.fence?.partitionId !== head.partitionId ||
        captured.fence.streamId !== head.streamId ||
        captured.fence.routingEpoch !== head.routingEpoch ||
        captured.fence.ownerGeneration !== head.ownerGeneration)
    )
      return "stale" as const;
    const full = head.stored ?? (captured && kept.whole(head, captured));
    if (full) {
      const state = full;
      const view = head.stored
        ? kept.loaded(scope, state, head.brought, self)
        : visitorView(state.document.state, self, head.brought);
      return {
        loaded: !!head.stored,
        news: head.news,
        saved: head.saved,
        opening: head.opening,
        whole: state,
        passed: head.passed,
        readiness: head.readiness,
        read: {
          installed,
          requests: head.requests,
          authorization,
          reader: this.reader,
          state,
          resources,
          visitor,
          watching,
        },
        sight: sightOf(installed, state.document.state, view, self, head.brought),
      };
    }
    const glance = kept.glance(scope, self, (visitors) => {
      const standing = standingOf(visitorStanding(visitors, self), personaId);
      return {
        spaces: standing.anchor === null ? [] : [standing.anchor],
        // Whoever is in the room, for what they lift together.
        personas: [
          personaId,
          ...visitors
            .all()
            .flatMap((one) => (one.spaceId === standing.anchor ? [one.personaId] : [])),
        ],
        fastenings: installed.policy.fastenings,
        referenced: [...named, ...glancedThings(standing), `scene:${personaId}`],
        localInteraction: true,
        flames: true,
      };
    });
    // A typed act needs its menu before it can follow a held clock step. Read the
    // saved place instead of waiting for that act or releasing a speculative boundary.
    if (!glance?.fence || (forWords && glance.heldForAct)) return "stale" as const;
    const { fence, state, headSequence } = glance;
    const samePlace = (at: typeof head) =>
      fence.ownerGeneration === at.ownerGeneration &&
      fence.partitionId === at.partitionId &&
      fence.streamId === at.streamId &&
      fence.routingEpoch === at.routingEpoch &&
      glance.packContentHash === at.installed.contentHash &&
      resources.shopQuoteSalt === at.installed.shopQuoteSalt;
    if (!samePlace(head) || headSequence < head.headSequence || !(await kept.committed(glance)))
      return "stale" as const;

    // A buffered act can change the clock and settle a waiting request. After its save,
    // fence the original glance again without waiting for any later buffered acts.
    const current = headSequence === head.headSequence ? head : await snapshot();
    if (
      !current ||
      !samePlace(current) ||
      current.headSequence !== headSequence ||
      current.revision !== glance.revision
    )
      return "stale" as const;
    const { clockPolicy, brought, requests } = current;
    // Withdrawal can remove a brought possession without changing this place's head.
    const available = new Set(brought.map((item) => item.objectId));
    const withdrawn = new Set(
      glance.brought.filter((item) => !available.has(item.objectId)).map((item) => item.objectId),
    );
    const view = withdrawn.size
      ? {
          ...glance.view,
          possessions: glance.view.possessions.filter((item) => !withdrawn.has(item.objectId)),
        }
      : glance.view;
    const whole = withWorld ? kept.whole(current, glance) : undefined;
    return {
      loaded: false,
      news: undefined,
      saved: false,
      opening: undefined,
      whole,
      passed: current.passed,
      readiness: current.readiness,
      read: {
        authorization,
        reader: this.reader,
        requests,
        installed,
        playerNames: glance.playerNames,
        state: { document: { state }, coveredHeadSequence: headSequence, clockPolicy },
        resources,
        visitor,
        watching,
      },
      sight: sightOf(installed, state, view, self, brought),
    };
  }

  /**
   * What a player's words may name that the locked state does not say: whom their look shows, and
   * what they successfully uploaded. The act chosen is judged again when it is played.
   */
  async surroundings(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    kept?: KeptLooks,
  ): Promise<VisitorSurroundings> {
    let passed: VisitorSurroundings["passed"] | undefined;
    const look = await this.look(scope, context, kept, true, undefined, undefined, (items) => {
      passed = items;
    });
    const { people = [], residents = [] } = look.ok ? look : {};
    return {
      people: people.map(({ id, name }) => ({ id, name })),
      residents: residents.filter(({ silent }) => !silent),
      passed: passed ?? (await passedMedia(this.client, worldAuthorization(context), scope)),
    };
  }

  /** Keep the scene feed and the visitor's view on the same partition head. */
  async lookWithState(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    play = true,
  ): Promise<{ look: VisitorLook; stored: HydratedWorldOwner }> {
    const read = await this.visitorRead(scope, context, "lookWithState", "look");
    const look = await this.projectLook(read, context, await this.visitorSight(read), play);
    return { look, stored: read.state };
  }

  /** Where the visitor is, what they hold and what they have found, at the read's partition head. */
  private async visitorSight(read: Awaited<ReturnType<PostgreSqlCommandOwner["visitorRead"]>>) {
    const { authorization, state, installed, visitor } = read;
    const self = { ...visitor, principalId: authorization.principalId };
    const view =
      read.snapshot?.viewFor(visitor) ??
      (await this.reader.visitorView(authorization, visitor, state));
    return sightOf(installed, state.document.state, view, self, view.brought);
  }

  private async projectLook(
    read: Pick<
      Awaited<ReturnType<PostgreSqlCommandOwner["visitorRead"]>>,
      "reader" | "authorization" | "resources" | "visitor" | "watching"
    > & {
      readonly requests?: NonNullable<Parameters<typeof lookFields>[0]["requests"]>;
      readonly playerNames?: ReadonlyMap<string, string> | undefined;
      readonly state:
        | Awaited<ReturnType<PostgreSqlCommandOwner["visitorRead"]>>["state"]
        | {
            readonly document: { readonly state: WorldState };
            readonly coveredHeadSequence: bigint;
            readonly clockPolicy?:
              | Awaited<ReturnType<PostgreSqlCommandOwner["visitorRead"]>>["state"]["clockPolicy"]
              | undefined;
          };
    },
    context: TrustedExecutionContext,
    sight: ReturnType<typeof sightOf>,
    play: boolean,
    onSeen?: (partitionId: string, through: bigint) => Promise<void>,
    present?: Parameters<typeof lookFields>[0]["present"],
  ): Promise<VisitorLook> {
    const { authorization, state, resources, visitor, watching } = read;
    const world = state.document.state;
    const view = lookAsVisitor(
      sight.policy,
      sight.anchor,
      world,
      sight.possessions,
      sight.observer,
    );
    if (!view.ok) return view;

    const fields = await lookFields({
      ...(present && { present }),
      waits: this,
      ...(read.requests && { requests: read.requests }),
      play,
      client: this.client,
      authorization,
      visitor,
      head: state.coveredHeadSequence,
      state: world,
      resources,
      sight,
      person: (id) => publicVisitor(world, id, read.playerNames),
      view,
      ...(!watching && {
        roles: context.roles,
        history: {
          reader: read.reader,
          context,
          ...("partitionId" in state && { stored: state }),
        },
      }),
      watching,
      clockPolicy: state.clockPolicy,
    });
    await onSeen?.(visitor.partitionId, state.coveredHeadSequence);
    return {
      ...view,
      moves: sight.moves,
      ...fields,
      ...(!watching &&
        "opening" in sight.policy &&
        typeof sight.policy.opening === "string" && { premise: sight.policy.opening }),
    };
  }

  async stored(input: WorldCommandInput, principalId: import("@clockgrove/contracts").PrincipalId) {
    const { commandId, context } = input.command;
    const stored = await new PostgreSqlJournal(this.client).storedOutcome<WorldCommandValue>(
      {
        tenantId: input.scope.tenantId,
        principalId,
        correlationId: context.correlationId,
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      commandId,
      worldCommandBytes(input, principalId),
    );
    return stored && replayedCommand(commandId, stored).result;
  }
  /**
   * What an act from outside asks before it is authorized (issue 2051), in one round trip: whether
   * the caller is a tenant member, the act's stored answer, or whether the world is
   * ready, its mode and whether its place is known. An owner's read of the hands is not asked for a
   * stored answer: who may read them is decided before one is looked up (issue 2184).
   */
  async prepare(
    input: WorldCommandInput,
    principalId: import("@clockgrove/contracts").PrincipalId,
    screening?: ActScreening,
    fresh?: import("@clockgrove/persistence").WordContext,
    playerAccess?: WorldActQuestion["playerAccess"],
  ): Promise<Omit<PreparedBuiltCommand, "input" | "storedPersonaId">> {
    const { commandId, context } = input.command;
    const words = input.command.type === VISITOR_REFEREE;
    const confirm = words
      ? (input.command.payload as { confirmCommandId?: unknown }).confirmCommandId
      : undefined;
    const checks = playChecks();
    const door = playDestination(input.scope, principalId);
    // Only the first fresh ID allocated by this exchange was checked. Replays, retries
    // and text requiring a judge or resources must ask their own questions.
    const prior =
      checks &&
      !checks.used &&
      !words &&
      door?.commandId === commandId &&
      !screening?.judgeCall &&
      !screening?.sensitive
        ? door.preparation
        : undefined;
    // Screening a fresh attempt leaves the exchange’s prepared act for the referee’s pick.
    if (checks && !fresh) checks.used = true;
    const asked =
      prior ??
      (await askForWorldAct<WorldCommandValue>(this.client, {
        playerAccess,
        scope: input.scope,
        principalId,
        correlationId: context.correlationId,
        words,
        ...(typeof confirm === "string" && { confirm }),
        ...(input.command.type === READ_HOLDINGS
          ? {}
          : { commandId, commandBytes: worldCommandBytes(input, principalId) }),
        ...screeningQuestion(screening),
      }));
    if (!asked.tenantMember) return { tenantMember: false, ready: false };
    const outcome = asked.receipt?.outcome;
    if (outcome !== undefined) {
      const { result: stored } = replayedCommand(commandId, outcome);
      return { tenantMember: true, ready: true, stored };
    }
    return {
      ...fresh,
      ...undecidedAct(
        input.scope,
        await this.placeAsked(input.scope, principalId, asked),
        screening,
      ),
      ...(asked.pendingWords && { resumeWords: asked.pendingWords }),
    };
  }
  /**
   * What was asked of a room that is run with others of its place, whose mode stops its acts too. The
   * act is still unplaced: its submission finds the place's owner.
   */
  private async placeAsked<Asked extends Extract<WorldActAnswer<unknown>, { tenantMember: true }>>(
    scope: RuntimeScope,
    principalId: import("@clockgrove/contracts").PrincipalId,
    asked: Asked,
  ): Promise<Asked> {
    if (
      asked.place !== undefined ||
      !asked.ready ||
      worldModeRefusesActions(asked.mode) ||
      scope.timelineId.startsWith("branch:")
    )
      return asked;
    const authorization = {
      tenantId: scope.tenantId,
      principalId,
      privacyCeiling: NO_PRIVACY_CEILING,
    };
    const home = await this.reader.home(authorization, scope);
    if (home === undefined || home === scope.spaceId) return asked;
    return { ...asked, mode: await this.mode({ ...scope, spaceId: home }, authorization) };
  }
  /**
   * Prepares a command the server builds (an Influence intent, issue 811) in one round trip:
   * membership, then either the prior attempt's server-chosen fields or the space's epochs, then
   * the stored receipt or readiness. A retry of the same intent rebuilds the same accepted bytes,
   * so it replays; different bytes under the same command ID are a reuse.
   */
  async prepareBuilt(
    scope: RuntimeScope,
    principalId: import("@clockgrove/contracts").PrincipalId,
    commandId: CommandId,
    buildCommand: (fields: PreparedCommandFields) => WorldCommandInput,
    options: PrepareBuiltOptions = {},
    playerAccess?: WorldActQuestion["playerAccess"],
  ): Promise<PreparedBuiltCommand> {
    const { correlationId, needs, screening } = options;
    const checks = playChecks();
    const door = playDestination(scope, principalId);
    // A fresh pick uses the exchange's ID with the worker's child suffix.
    const picked =
      checks &&
      !checks.used &&
      checks.picked?.commandId === commandId &&
      door &&
      commandId === `${door.commandId}:act`;
    // A 5xx can restart the talk inside this exchange. Repeating the player's
    // line consumes any outstanding answer slot and reads receipts for both sides.
    let freshTalk = false;
    if (
      checks &&
      door &&
      options.talkMessage === door.commandId &&
      options.talkMessage !== undefined
    ) {
      if (!checks.used && commandId.endsWith(":said")) {
        freshTalk = true;
        checks.answerFor = commandId.slice(0, -":said".length);
      } else {
        freshTalk =
          checks.answerFor !== undefined &&
          (commandId === `${checks.answerFor}:answer-0` ||
            commandId === `${checks.answerFor}:plain`);
        delete checks.answerFor;
      }
      checks.used = true;
    }
    if (picked) checks.used = true;
    const prior =
      door &&
      (picked || freshTalk) &&
      !needs &&
      !options.priorPrincipal &&
      !screening?.judgeCall &&
      !screening?.sensitive
        ? door.preparation
        : undefined;
    const asked =
      prior ??
      (await askForWorldAct<WorldCommandValue>(this.client, {
        playerAccess,
        scope,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        commandId,
        ...(needs === undefined ? {} : { neededCommandId: needs.commandId }),
        ...screeningQuestion(screening),
      }));
    if (!asked.tenantMember) return { tenantMember: false, ready: false };
    /** The input a prior attempt was accepted as, when it is this same command. */
    const rebuilt = (id: CommandId, prior: Uint8Array, build: typeof buildCommand) => {
      const { principalId: sealedBy, ...fields } = builtFieldsOf(prior, id);
      const sealer = options.priorPrincipal === true ? (sealedBy ?? principalId) : principalId;
      const input = build(
        options.priorPrincipal === true ? { ...fields, principalId: sealer } : fields,
      );
      const bytes = worldCommandBytes(input, sealer);
      if (bytes.length !== prior.length || bytes.some((octet, index) => octet !== prior[index]))
        throw new CommandIdempotencyInvariantError(id);
      return input;
    };
    const committed = () => {
      if (needs === undefined || asked.needed?.committed !== true) return false;
      try {
        rebuilt(needs.commandId, asked.needed.commandBytes, needs.build);
        return true;
      } catch (error) {
        if (error instanceof CommandIdempotencyInvariantError) return false;
        throw error;
      }
    };
    const needed = needs === undefined ? {} : { needed: committed() };
    if (asked.receipt !== undefined) {
      const { commandBytes, outcome } = asked.receipt;
      const input = rebuilt(commandId, commandBytes, buildCommand);
      if (outcome !== undefined) {
        const { personaId, result } = replayedCommand(commandId, outcome);
        return {
          tenantMember: true,
          ready: true,
          input,
          stored: result,
          ...(personaId === undefined ? {} : { storedPersonaId: personaId }),
          ...needed,
        };
      }
      const placed = await this.placeAsked(scope, principalId, asked);
      return { ...undecidedAct(scope, placed, screening), input, ...needed };
    }
    const authorization = {
      tenantId: scope.tenantId,
      principalId,
      ...(correlationId === undefined ? {} : { correlationId }),
      privacyCeiling: NO_PRIVACY_CEILING,
    };
    // A branch not yet written has no place of its own: the reader answers from what it forked. Nor
    // has a room run with others: the reader answers from its place.
    const { routingEpoch } = asked.place ?? (await this.reader.route(authorization, scope));
    const input = buildCommand({
      epochs: { routingEpoch, authorityEpoch: routingEpoch },
      ...(options.revision === true
        ? {
            expectedRevision:
              // Catch-up or another visitor can advance the place while the model answers.
              (prior ? checks?.picked?.revision : asked.place?.revision) ??
              (await this.reader.revision(authorization, scope)),
          }
        : {}),
    });
    const placed = await this.placeAsked(scope, principalId, asked);
    // Only reused admission predates the model. A fresh preparation already read the mode.
    return {
      ...undecidedAct(scope, placed, screening),
      ...(prior && options.settledMode && { mode: options.settledMode }),
      input,
      ...needed,
    };
  }
  /** The space's mode (0085): a `read_only` or `paused` space takes no command but the clock's. */
  mode(scope: RuntimeScope, authorization?: RuntimeAuthorizationContext): Promise<WorldModeState> {
    return authorization === undefined
      ? worldMode(this.client, scope)
      : withClientTransaction(this.client, { authorization, begin: "BEGIN READ ONLY" }, () =>
          worldMode(this.client, scope),
        );
  }
  async deny(
    input: WorldCommandInput,
    principalId: import("@clockgrove/contracts").PrincipalId,
    denial: RuntimeAuthorizationDenial,
  ): Promise<WorldCommandResult> {
    const authorization = {
      tenantId: input.scope.tenantId,
      principalId,
      correlationId: input.command.context.correlationId,
      privacyCeiling: NO_PRIVACY_CEILING,
      ...(denial.inputs.callerKind === undefined ? {} : { callerKind: denial.inputs.callerKind }),
      ...(denial.inputs.authentication === undefined
        ? {}
        : { authentication: denial.inputs.authentication }),
    };
    let canonical: Awaited<ReturnType<PostgreSqlWorldOwnerReader["route"]>>;
    try {
      canonical = await this.reader.route(authorization, input.scope);
    } catch (error) {
      // An unauthorized caller learns nothing about placement: an unknown space answers exactly
      // like a recorded denial, without a durable effect.
      if (!(error instanceof JournalRouteNotFoundError)) throw error;
      return unplacedDenial(input.command.commandId, denial);
    }
    const command: CommandEnvelope<string, unknown> = {
      ...input.command,
      attribution: {
        effectiveActorId:
          isVisitorCommand(input.command.type) || input.command.type === "object.move_within_space"
            ? (denial.inputs.personaId ?? principalId)
            : input.command.attribution.effectiveActorId,
        causalRootActionId: input.command.attribution.causalRootActionId,
        principalId,
        ...(input.mcpClientId === undefined
          ? {}
          : {
              initiatorId: denial.inputs.personaId ?? principalId,
              effectiveActorId: denial.inputs.personaId ?? principalId,
              channel: `mcp:${input.mcpClientId}`,
            }),
        ...(denial.inputs.worldMembershipId === undefined
          ? {}
          : { worldMembershipId: denial.inputs.worldMembershipId }),
        ...(denial.inputs.personaId === undefined ? {} : { personaId: denial.inputs.personaId }),
      },
    };
    return executeWorldCommand(
      {
        authorization,
        command,
        ...(input.clockCommand === undefined
          ? {}
          : { clockCommand: input.clockCommand, trustedWallTime: () => BigInt(now()) }),
        commandBytes: worldCommandBytes(input, principalId),
        route: {
          partitionId: canonical.partitionId,
          spaceId: canonical.spaceId,
          streamId: canonical.streamId,
        },
        authorityDecision: denyDecision(
          {
            ...input.scope,
            commandId: command.commandId,
            attribution: command.attribution,
            inputs: denial.inputs,
          },
          denial.reasonCode,
        ),
      },
      {
        journal: new PostgreSqlWorldCommandJournal(
          this.client,
          this.notifier,
          {},
          undefined,
          input.epochs,
          undefined,
          undefined,
          this.metrics,
        ),
        ...this.behaviorPorts(authorization, input.scope),
      },
      { capturedWeather: input.capturedWeather === true },
    );
  }
  async submit(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    trustedWallTime = () => BigInt(now()),
    ownerGeneration?: bigint,
    /** The place's owner, when it keeps the place in memory; its act then goes into a batch. */
    place?: OwnedPlace,
    /** Where a visitor's act stands among theirs, as the place's owner keeps them (`WaitingActs`). */
    inLine?: InLine,
  ): Promise<WorldCommandResult> {
    // Work that writes outside a batch runs once every queued act is written, and the place's
    // memory is checked afterwards.
    if (input.previewStep) {
      const preview = () => this.submitAt(input, context, trustedWallTime, ownerGeneration);
      return place ? place.journal.exclusive(preview) : preview();
    }
    if (
      place &&
      isVisitorCommand(input.command.type) &&
      place.journal.saved(input.command.commandId)
    ) {
      assertWorldCommandContext(context, input.scope, worldCommandGrant(input));
      const { stored: replay } = await this.prepare(input, context.principalId);
      if (replay) {
        authorizeVisitorReceipt(replay, context);
        return replay;
      }
    }
    // A clock or rule control, or a read of the hands, needs no catch-up before it, and goes into the
    // next batch.
    if (
      input.clockCommand !== undefined ||
      isClockCommand(input.command.type) ||
      isRuleControlCommand(input.command.type) ||
      input.command.type === READ_HOLDINGS
    )
      return this.submitAt(
        input,
        context,
        trustedWallTime,
        ownerGeneration,
        undefined,
        undefined,
        undefined,
        undefined,
        place,
      );
    if (place?.joining && input.installation)
      await this.placeContent(
        worldAuthorization(context),
        input.scope,
        place.journal,
        input.installation,
      );
    return this.withEarnedClock(
      input.scope,
      trustedWallTime,
      ownerGeneration,
      context.correlationId,
      place,
      (run, place) =>
        input.command.type === VISITOR_ANSWER && input.answerLines
          ? this.submitAnswer(input, context, trustedWallTime, ownerGeneration, run, place)
          : this.submitAt(
              input,
              context,
              trustedWallTime,
              ownerGeneration,
              run,
              undefined,
              undefined,
              undefined,
              place,
              inLine,
            ),
      (place) =>
        this.submitAt(
          input,
          context,
          trustedWallTime,
          ownerGeneration,
          undefined,
          undefined,
          undefined,
          undefined,
          { ...place, turn: { receiptOnly: true } },
        ),
      !isVisitorCommand(input.command.type),
    );
  }

  /** Earn time once. All later lines use this same caller and stand or fall with the first. */
  private async submitAnswer(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    wall: () => bigint,
    generation: bigint | undefined,
    run: ClockRun | undefined,
    place?: OwnedPlace,
  ): Promise<WorldCommandResult> {
    const { answerLines = [], ...first } = input;
    const { ask: _ask, visitorSpaceId: _standing, ...following } = first;
    const lines = [
      () => first,
      ...answerLines.map((line) => (previous: readonly string[]): WorldCommandInput => {
        const commandId = decodeOpaqueId(line.id, "CommandId");
        return {
          ...following,
          command: {
            ...first.command,
            commandId,
            attribution: {
              ...first.command.attribution,
              causalRootActionId: decodeOpaqueId(`action-${commandId}`, "ActionId"),
            },
            payload: { schemaVersion: 1, ...answerFields(line, previous) },
          },
        };
      }),
    ];
    const authorization = worldAuthorization(context);
    try {
      if (place && !place.turn?.alone) {
        const group = place.turn?.group;
        if (group?.speculative) throw new PlaceTimeStaleError(true);
        if (group) place.journal.release(group);
        const results = await place.journal.answer(
          lines.map(
            (build) => (previous: readonly string[]) =>
              this.submitAt(
                build(previous),
                context,
                wall,
                generation,
                run,
                undefined,
                undefined,
                undefined,
                place,
              ),
          ),
        );
        return results[0]!;
      }
      const save = () =>
        withAtomicWorldCommands(this.client, authorization, async (scoped) => {
          const owner = new PostgreSqlCommandOwner(scoped, this.metrics, this.notifier);
          const previous: string[] = [];
          let result: WorldCommandResult | undefined;
          for (const build of lines) {
            const answer = await owner.submitAt(build(previous), context, wall, generation, run);
            const speech = answer.events.find((event) => event.type === VISITOR_SPEECH);
            if (answer.outcome === "rejected" || !speech) throw new PlaceAnswerRefusedError();
            previous.push(speech.eventId);
            result ??= answer;
          }
          return result!;
        });
      return await (place ? place.journal.exclusive(save) : save());
    } catch (error) {
      if (!(error instanceof PlaceAnswerRefusedError || error instanceof WorldModeRefusedError))
        throw error;
      return {
        commandId: first.command.commandId,
        outcome: "rejected",
        events: [],
        value: {
          status: "refused",
          refusal: { path: "payload.recipient", code: "absent", reason: "They did not answer." },
        },
      };
    }
  }

  /**
   * Runs a client act at earned time: the due work before it first, then `act` under the time and
   * clock policy it earned, again after any boundary it meets or a clock change since. With `place`,
   * the due work steps on the place's memory and goes into its batches before the act.
   *
   * On the memory the act, its due steps and its time stand or fall together: when the memory they
   * were stepped on is lost, all of it is earned again. The second time, or when a boundary cannot
   * be stepped there, the act runs as without a place: alone, its receipt first, then the boundary.
   * With `place`, a refusal for time comes only once the due steps it stands on are written and
   * `answered` found no receipt.
   *
   * After its boundary step the act runs at that step's time, or where the place has moved on to
   * since. Time read again then would owe another step: a water holder integrates over any span.
   */
  private async withEarnedClock<T>(
    scope: RuntimeScope,
    trustedWallTime: () => bigint,
    ownerGeneration: bigint | undefined,
    correlationId: RuntimeAuthorizationContext["correlationId"] | undefined,
    place: OwnedPlace | undefined,
    act: (run: ClockRun | undefined, place: OwnedPlace | undefined) => Promise<T>,
    /** Looks for the act's first answer on committed rows; `PlaceTimeStaleError` when it has none. */
    answered?: (place: OwnedPlace) => Promise<T>,
    /** Not a player's: where time moves with play, it runs between the steps of theirs. */
    between = false,
  ): Promise<T> {
    /** Refuses the act for time, unless it was answered before. */
    const refuse = async (place: OwnedPlace): Promise<T> => {
      try {
        if (answered) return await answered(place);
      } catch (error) {
        if (!(error instanceof PlaceTimeStaleError)) throw error;
      }
      throw new WorldCatchingUpError();
    };
    const apart = <R>(work: () => Promise<R>) => (place ? place.journal.exclusive(work) : work());
    const budget: CatchUpBudget = { ...newCatchUpBudget(place?.journal.staleBatches), between };
    const group: PlaceActGroup = { speculative: false, dropped: false };
    let alone = false;
    let lost = 0;
    let settledAt: bigint | undefined;
    /** What the act was stepped on is gone: earn its time again, `apart` or the second time alone. */
    const again = (apart: boolean) => {
      alone = apart || ++lost > 1;
      group.speculative = false;
      settledAt = undefined;
    };
    const wallTime = () => settledAt ?? trustedWallTime();
    try {
      for (;;) {
        let run: ClockRun | undefined;
        let attempted: number | undefined;
        try {
          // A running town starts the new clock using the same two system commands
          // as HTTP entry. Hold those steps with the first act under its owner fence.
          const townClock = place?.joining && playChecks()?.townClock;
          if (townClock && place && ownerGeneration !== undefined && !alone)
            await this.startClock(scope, townClock, { place, ownerGeneration, group });
          if (place && !alone)
            run = await this.earnedInPlace(place, scope, wallTime, budget, group);
          run ??= await apart(async () => {
            // The writes before this are done, and steps still held were dropped.
            if (place) this.movedOn(place, budget, group, alone);
            if (alone && townClock) await this.startClock(scope, townClock);
            return this.catchUpToEarned(scope, wallTime(), ownerGeneration, budget, correlationId);
          });
          const clock = budget.authorization;
          if (place && clock) place.journal.remember("clock-authorization", async () => clock);
          attempted = performance.now();
          const basis = run?.basis;
          return await act(
            run,
            place && {
              ...place,
              turn: alone ? { alone } : { group, ...(basis === undefined ? {} : { basis }) },
            },
          );
        } catch (error) {
          // The act's own attempt is no catch-up work: on the place's memory, the time it took was
          // spent waiting for the database (a lone try that met a boundary and rolled back).
          if (run?.basis !== undefined && attempted !== undefined)
            budget.uncountedMs += performance.now() - attempted;
          if (error instanceof WorldCatchingUpError && place) {
            if (!group.speculative) return await refuse(place);
            // Its own boundary is unwritten: that is dropped, and the act runs alone.
            again(true);
            this.retried(scope);
            continue;
          }
          if (place) this.movedOn(place, budget, group);
          if (error instanceof PlaceTimeStaleError) {
            again(error.apart);
            this.retried(scope);
            continue;
          }
          if (run === undefined) throw error;
          if (error instanceof WorldTimeWorkPendingError) {
            if (run.earned === undefined) throw error;
            // The boundaries ran as their own step; the command's transaction runs again after them.
            // On a place's memory that step goes into the act's batch, and the memory stays.
            const boundaryAt = trustedWallTime();
            settledAt = boundaryAt;
            if (place === undefined || alone)
              await apart(() =>
                this.boundaryStep(scope, boundaryAt, ownerGeneration, budget, correlationId),
              );
            else if (!group.speculative && spent({ ...budget })) {
              // Refused for time, once its due steps are written.
              const stale = await this.heldWritten(place, budget, group);
              const moved = this.movedOn(place, budget, group);
              if (stale) again(stale.apart);
              else if (moved) settledAt = undefined;
              else return await refuse(place);
            } else if (!(await this.boundaryInPlace(place, scope, boundaryAt, budget, group)))
              again(true);
            this.retried(scope, "catching_up");
          }
          // A pause or speed change between catch-up and the command: catch up again.
          else if (
            !(error instanceof JournalRevisionConflictError && error.kind === "clock-policy") ||
            ++budget.used > OVERDUE_DEADLINE_LIMIT
          )
            throw error;
          else {
            // Time under the new policy is read afresh.
            settledAt = undefined;
            this.retried(scope);
          }
        }
      }
    } finally {
      place?.journal.release(group);
    }
  }

  /** A paired step and all its ordinary rule consequences share the declared event allowance.
   * Rollback also discards deferred commit notifications, so no projection or provider sees a probe. */
  async submitPreview(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    artifacts: (client: PostgreSqlClient, locked?: boolean) => PostgreSqlArtifactStore,
    executionEnabled: boolean,
    trustedWallTime = () => BigInt(now()),
    ownerGeneration?: bigint,
  ): Promise<WorldCommandResult> {
    await this.preloadPreviewRules(input.scope, artifacts(this.client), context.correlationId);
    try {
      return await withAtomicWorldCommands(
        this.client,
        worldAuthorization(context),
        async (scoped) => {
          const owner = new PostgreSqlCommandOwner(scoped, this.metrics, this.notifier);
          const payload = input.command.payload as {
            targetTime: bigint;
            maxInputs: number;
            maxEvents: number;
          };
          const roots = [input.command.commandId];
          const artifactStore = artifacts(scoped, true);
          let prefixed = false;
          const prefix: unknown[] = [];
          let usedInputs = 0;
          const kernel: WorldKernel = (kernelInput) => {
            const outcome = executeWorldKernel({
              ...kernelInput,
              input:
                kernelInput.input.kind === "command"
                  ? {
                      ...kernelInput.input,
                      command: {
                        ...kernelInput.input.command,
                        expected: { partitionRevision: kernelInput.partition.revision },
                        payload: {
                          ...(kernelInput.input.command.payload as object),
                          maxInputs: Math.max(1, payload.maxInputs - usedInputs),
                        },
                      },
                    }
                  : kernelInput.input,
            } as Parameters<WorldKernel>[0]);
            if (outcome.ok) {
              usedInputs += outcome.result.decisionDrafts.filter(
                (draft) => draft.kind === "routine",
              ).length;
              if (usedInputs > payload.maxInputs) throw new PreviewEventBudget();
            }
            return outcome;
          };
          const existing = await scoped.query(
            "SELECT 1 FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2",
            [input.scope.tenantId, input.command.commandId],
          );
          if (
            executionEnabled &&
            input.command.type === "world.advance" &&
            existing.rows.length === 0
          ) {
            await scoped.query(
              "SELECT 1 FROM clockgrove.timeline_partitions WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 FOR UPDATE",
              [
                input.scope.tenantId,
                input.scope.worldId,
                input.scope.timelineId,
                input.scope.spaceId,
              ],
            );
            const opening = await owner.reader.clockOwner(input.scope, ownerGeneration);
            if (!opening) throw new AuthorizationRefusedError("ready clock scope required");
            const expected = input.command.expected.partitionRevision;
            if (expected !== undefined && expected !== opening.revision)
              throw new JournalRevisionConflictError("partition", expected, opening.revision);
            const initial = await owner.settlePreviewRules(
              input.scope,
              artifactStore,
              executionEnabled,
              ownerGeneration,
              payload.maxEvents,
            );
            roots.push(...new Set(initial.map((event) => event.commandId)));
            prefixed = initial.length > 0;
            for (let steps = 0; ; steps++) {
              const head = await owner.reader.clockOwner(input.scope, ownerGeneration, {
                executionEnabled,
              });
              if (!head) throw new AuthorizationRefusedError("ready clock scope required");
              const rules = await owner.previewRules(
                { ...input.scope, partitionId: head.partitionId },
                head,
                artifactStore,
              );
              let boundary = payload.targetTime;
              for (const rule of rules) {
                if (rule.trigger.kind !== "schedule") continue;
                const { everyMs, offsetMs } = rule.trigger;
                const from = head.simulationTime;
                const next =
                  offsetMs + (from < offsetMs ? 0n : (from - offsetMs) / everyMs + 1n) * everyMs;
                if (next < boundary) boundary = next;
              }
              if (boundary === payload.targetTime) break;
              if (steps >= Math.min(payload.maxInputs, OVERDUE_DEADLINE_LIMIT))
                throw new PreviewEventBudget();
              const commandId = decodeOpaqueId(
                "preview-boundary:" +
                  sha256Hex(canonicalBytes(input.command.commandId)) +
                  ":" +
                  boundary.toString(),
                "CommandId",
              );
              const { previewStep: _fence, ...ordinary } = input;
              const step = await owner.submitAt(
                {
                  ...ordinary,
                  command: {
                    ...input.command,
                    commandId,
                    attribution: {
                      ...input.command.attribution,
                      immediateCauseId: input.command.commandId,
                    },
                    expected: { partitionRevision: head.revision },
                    payload: { ...payload, targetTime: boundary },
                  },
                },
                context,
                trustedWallTime,
                ownerGeneration,
                undefined,
                kernel,
                [],
              );
              if (step.value.status !== "committed" || !step.value.complete)
                throw new PreviewEventBudget();
              const saved = await scoped.query(
                "SELECT result->'projectionDelta' AS delta FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2",
                [input.scope.tenantId, commandId],
              );
              prefix.push((saved.rows[0] as { delta: unknown }).delta);
              roots.push(commandId);
              const count = await owner.previewEventCount(input, roots);
              if (count > payload.maxEvents) throw new PreviewEventBudget();
              await owner.settlePreviewRules(
                input.scope,
                artifactStore,
                executionEnabled,
                ownerGeneration,
                payload.maxEvents - count,
              );
              prefixed = true;
            }
          }
          const result = await owner.submitAt(
            input,
            context,
            trustedWallTime,
            ownerGeneration,
            undefined,
            prefixed ? kernel : undefined,
            prefixed ? prefix : undefined,
            roots,
          );
          if (result.value.status !== "committed") {
            if (prefixed) throw new PreviewEventBudget();
            return result;
          }
          const maxEvents = (input.command.payload as { maxEvents: number }).maxEvents;
          const prior = await owner.previewEventCount(input, roots);
          if (prior > maxEvents) throw new PreviewEventBudget();
          await owner.settlePreviewRules(
            input.scope,
            artifacts(scoped, true),
            executionEnabled,
            ownerGeneration,
            maxEvents - prior,
          );
          return {
            ...result,
            value: { ...result.value, eventCount: await owner.previewEventCount(input, roots) },
          };
        },
      );
    } catch (error) {
      if (!(error instanceof PreviewEventBudget)) throw error;
      // Record a stable refusal only after the over-budget physical transaction rolled back.
      return this.submitAt(input, context, trustedWallTime, ownerGeneration, undefined, () => ({
        ok: false,
        error: { code: "invalid-input", path: "payload.maxEvents" },
      }));
    }
  }

  private async preloadPreviewRules(
    scope: RuntimeScope,
    artifacts: PostgreSqlArtifactStore,
    correlationId: TrustedExecutionContext["correlationId"],
  ) {
    const head = await this.reader.clockOwner(scope, undefined, undefined, correlationId);
    if (!head) throw new AuthorizationRefusedError("ready clock scope required");
    const target = { ...scope, partitionId: head.partitionId };
    const source = await new PostgreSqlBranchTimelines(this.client, {
      artifacts,
      decodeResource,
    }).ruleSources(head.authorization, target);
    // The exact branch base is immutable; the rule pipeline never reads a later snapshot.
    if (source.branch)
      await source.branch.replay(
        BigInt(
          source.branch.parentCut.heads.find((h) => h.partitionId === head.partitionId)!
            .headSequence,
        ),
        source.branch.packHash,
      );
  }

  private async previewRules(
    scope: RuntimeScope & { partitionId: ClockOwnerState["partitionId"] },
    head: ClockOwnerState,
    artifacts: PostgreSqlArtifactStore,
  ) {
    const authorization = head.authorization;
    const sources = await new PostgreSqlBranchTimelines(this.client, {
      artifacts,
      decodeResource,
    }).ruleSources(authorization, scope);
    const installed = await this.reader.installedResources(authorization, scope, "rules");
    const store = new PostgreSqlRuleFiringStore(this.client);
    const inherited =
      sources.authored && sources.branch
        ? await store.authoredRulesAtCut(
            authorization,
            { ...scope, timelineId: sources.branch.parentCut.timelineId },
            sources.branch.parentCut.heads,
          )
        : [];
    const currentHead = await this.client.query(
      `SELECT head_sequence::text AS sequence FROM clockgrove.timeline_partitions WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4`,
      [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId],
    );
    const authored = sources.authored
      ? await store.authoredRulesAtCut(authorization, scope, [
          {
            partitionId: scope.partitionId,
            headSequence: (currentHead.rows[0] as { sequence: string }).sequence,
          },
        ])
      : [];
    const overrides = new Map(
      [...inherited, ...authored].map((change) => [change.ruleId, change.rule]),
    );
    const rules = [
      ...installed.resources
        .map((r) => decodeResource(r.content, r.path) as RuleDefinition)
        .filter((r) => !overrides.has(r.id)),
      ...[...overrides.values()].filter((r): r is RuleDefinition => r !== null),
    ];
    return rules;
  }

  private async previewEventCount(input: WorldCommandInput, roots = [input.command.commandId]) {
    const result = await this.client.query(
      `WITH RECURSIVE causes(id) AS (
      SELECT DISTINCT command_id FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND (command_id=ANY($4::text[]) OR command_id LIKE $5 OR command_id IN (SELECT jsonb_array_elements_text(coalesce(result#>'{projectionDelta,previewRootCommands}','[]'::jsonb)) FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=ANY($4::text[]))) UNION SELECT f.command_id FROM clockgrove.rule_firings f JOIN causes c ON f.trigger_command_id=c.id
      WHERE f.tenant_id=$1 AND f.world_id=$2 AND f.timeline_id=$3 AND f.command_id IS NOT NULL
    ) SELECT count(*)::integer AS count FROM clockgrove.events e JOIN causes c ON c.id=e.command_id
      WHERE e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3`,
      [
        input.scope.tenantId,
        input.scope.worldId,
        input.scope.timelineId,
        roots,
        `preview-boundary:${sha256Hex(canonicalBytes(input.command.commandId))}:%`,
      ],
    );
    return (result.rows[0] as { count: number }).count;
  }

  /** Durable coverage, rather than a resolved in-memory queue promise, certifies completion. */
  private async settlePreviewRules(
    scope: RuntimeScope,
    artifacts: PostgreSqlArtifactStore,
    executionEnabled: boolean,
    ownerGeneration?: bigint,
    maxEvents = Number.POSITIVE_INFINITY,
  ) {
    const events: WorldCommandResult["events"][number][] = [];
    let previous: bigint | undefined;
    for (;;) {
      const head = await this.reader.clockOwner(scope, ownerGeneration, { executionEnabled });
      if (!head) throw new AuthorizationRefusedError("ready clock scope required");
      if (head.unsettledRuleHead === undefined) return events;
      if (previous === head.unsettledRuleHead) throw new WorldCatchingUpError();
      previous = head.unsettledRuleHead;
      const target = {
        scope: { ...scope, partitionId: head.partitionId },
        partitionSequence: previous,
      };
      const store = new PostgreSqlRuleFiringStore(this.client);
      const progress = async () => {
        const cursor = await store.cursor(head.authorization, target.scope);
        const pending = executionEnabled
          ? await store.pending(head.authorization, target.scope, 1)
          : [];
        return JSON.stringify([
          cursor?.coveredSequence.toString(),
          cursor?.carry,
          pending[0]?.firingId,
        ]);
      };
      for (;;) {
        const before = await progress();
        const pass = await recordCommittedRuleFirings(
          this.client,
          artifacts,
          target,
          {
            submit: async (space, firing) => {
              const result = await this.submitRule(space, firing, ownerGeneration);
              events.push(...result.events);
              if (events.length > maxEvents) throw new PreviewEventBudget();
              return result;
            },
          },
          executionEnabled,
        );
        if (!pass.continue) break;
        // Each bounded rule pass must consume a cursor cut or pending firing page. The fixed
        // target bounds uncovered cuts; the evaluator bounds each firing set, and maxEvents
        // bounds consequences. OVERDUE_DEADLINE_LIMIT still governs each physical advance.
        if ((await progress()) === before) throw new WorldCatchingUpError();
      }
    }
  }

  /** Probe the production kernel and rule pipeline. Every candidate rolls back its entire suffix. */
  async firstPreviewMaterial(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    artifacts: (client: PostgreSqlClient, locked?: boolean) => PostgreSqlArtifactStore,
    executionEnabled: boolean,
  ): Promise<{ time: string | null; budget: boolean }> {
    if (!input.previewStep || input.command.type !== "world.advance")
      throw new TypeError("fenced branch advance required");
    await this.preloadPreviewRules(input.scope, artifacts(this.client), context.correlationId);
    const payload = input.command.payload as {
      targetTime: bigint;
      maxInputs: number;
      maxEvents: number;
    };
    let after: bigint | undefined;
    // Schedule probes share the caller's input allowance; no unbounded scan across a long cadence.
    for (let probes = 0; probes < payload.maxInputs; probes++) {
      try {
        await withAtomicWorldCommands(this.client, worldAuthorization(context), async (scoped) => {
          const owner = new PostgreSqlCommandOwner(scoped);
          const artifactStore = artifacts(scoped, true);
          const head = await owner.reader.clockOwner(input.scope, undefined, { executionEnabled });
          if (!head) throw new AuthorizationRefusedError("ready clock scope required");
          const scope = { ...input.scope, partitionId: head.partitionId };
          const rules = await owner.previewRules(scope, head, artifactStore);
          const from = after ?? head.simulationTime;
          let through = payload.targetTime;
          if (executionEnabled)
            for (const rule of rules) {
              if (rule.trigger.kind !== "schedule") continue;
              const { everyMs, offsetMs } = rule.trigger;
              const next =
                offsetMs + (from < offsetMs ? 0n : (from - offsetMs) / everyMs + 1n) * everyMs;
              if (next < through) through = next;
            }
          const probe = {
            ...input,
            command: { ...input.command, payload: { ...payload, targetTime: through } },
          };
          const result = await owner.submitAt(probe, context, () => BigInt(now()), undefined);
          if (result.value.status !== "committed") throw new PreviewKernelProbe(null, true);
          const consequences = await owner.settlePreviewRules(
            input.scope,
            artifactStore,
            executionEnabled,
            undefined,
            payload.maxEvents - result.events.length,
          );
          const events = [...result.events, ...consequences];
          if (events.length > payload.maxEvents) throw new PreviewKernelProbe(null, true);
          const first = events
            .sort((a, b) =>
              a.simulationTime < b.simulationTime
                ? -1
                : a.simulationTime > b.simulationTime
                  ? 1
                  : 0,
            )
            .find((event) =>
              materialWorldEvent(
                decodeCanonicalNode((event.payload as { kernelEvent: unknown }).kernelEvent) as {
                  type: string;
                  payload: unknown;
                },
              ),
            );
          if (first) throw new PreviewKernelProbe(first.simulationTime.toString());
          if (through === payload.targetTime) throw new PreviewKernelProbe(null);
          after = through;
          throw new PreviewNextDeadline();
        });
      } catch (error) {
        if (error instanceof PreviewEventBudget) return { time: null, budget: true };
        if (error instanceof PreviewKernelProbe)
          return { time: error.firstMaterial, budget: error.budget };
        if (!(error instanceof PreviewNextDeadline)) throw error;
      }
    }
    return { time: null, budget: true };
  }
  async removePlayer(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    personId: string,
    /** Who that is, when the place asked first has said they are in this one. */
    principalId?: string,
  ): Promise<boolean> {
    const { tenantId, worldId, timelineId } = scope;
    const { routingEpoch, spaceId } = await this.reader.route(worldAuthorization(context), scope);
    const commandId = decodeOpaqueId(crypto.randomUUID(), "CommandId");
    try {
      const result = await this.submitAt(
        {
          scope: { ...scope, spaceId },
          ...(spaceId !== scope.spaceId && { room: scope.spaceId }),
          removePlayer: { personaId: personId, ...(principalId && { principalId }) },
          epochs: { routingEpoch, authorityEpoch: routingEpoch },
          command: {
            schemaVersion: 1,
            type: "visitor.leave",
            commandId,
            target: { version: 1, kind: "world", id: worldId, tenantId, worldId, timelineId },
            expected: {},
            issuedAt: nowDate().toISOString(),
            context: {
              version: 1,
              correlationId: context.correlationId,
              requestId: context.requestId,
            },
            attribution: {
              effectiveActorId: context.personaId ?? context.principalId,
              causalRootActionId: decodeOpaqueId(commandId, "ActionId"),
            },
            payload: { schemaVersion: 1 },
          },
        },
        { ...context, spaceId },
        () => BigInt(now()),
        undefined,
      );
      return result.value.status === "committed";
    } catch (error) {
      if (error instanceof AuthorizationRefusedError) return false;
      if (!(error instanceof PlayerElsewhereError)) throw error;
      // They walked to another place. Whoever removes them does it there, by their own right in it, and
      // the person goes, whom a room there may know by the persona another has elsewhere.
      if (principalId !== undefined) return false;
      const own = await withClientTransaction(
        this.client,
        { authorization: worldAuthorization(context) },
        () => readMemberships(this.client, scope, context.principalId),
      );
      for (const { spaceId, personaId } of error.rooms) {
        const mine = own.find((one) => one.spaceId === spaceId);
        if (
          mine !== undefined &&
          (await this.removePlayer(
            { ...scope, spaceId },
            { ...context, ...mine },
            personaId,
            error.principalId,
          ))
        )
          return true;
      }
      return false;
    }
  }

  /** Judge a fresh act at stored time. No catch-up, model ports, queue, notifications or append.
   * Even begin_command and any early journal refusal must leave no receipt. */
  async previewVisitor(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    historyArtifacts = this.historyArtifacts,
  ) {
    if (!isVisitorCommand(input.command.type))
      throw new ContractDecodeError("command.type", "expected visitor act");
    const history = refusalHistory(
      this.client,
      this.reader,
      input.scope,
      context,
      historyArtifacts,
    );
    try {
      return await withAtomicWorldCommands(
        this.client,
        worldAuthorization(context),
        async (scoped): Promise<never> => {
          const owner = new PostgreSqlCommandOwner(scoped);
          const journal = new PostgreSqlWorldCommandJournal(
            scoped,
            undefined,
            {},
            undefined,
            input.epochs,
          );
          const probe: WorldCommandJournal = {
            executeWorldCommand(request, step, ...rest) {
              return journal.executeWorldCommand(
                request,
                (locked) => {
                  const answer = step(locked);
                  throw VisitorPreview.from(restoreWorldCommandValue(answer.stableResult));
                },
                ...rest,
              );
            },
          };
          const result = await owner.submitAt(
            { ...input, probe, history },
            context,
            () => BigInt(now()),
            undefined,
          );
          throw VisitorPreview.from(result.value);
        },
      );
    } catch (error) {
      if (error instanceof VisitorPreview) {
        const answer = error.answer;
        if (answer.status === "refused" && answer.refusal.reason)
          answer.refusal.reason = await history.explain(answer.refusal.reason);
        return answer;
      }
      throw error;
    }
  }

  private async submitAt(
    input: WorldCommandInput & {
      readonly probe?: WorldCommandJournal;
      readonly history?: ReturnType<typeof refusalHistory>;
    },
    context: TrustedExecutionContext,
    trustedWallTime: () => bigint,
    ownerGeneration: bigint | undefined,
    run?: ClockRun,
    kernel?: WorldKernel,
    previewPrefix?: readonly unknown[],
    previewRoots?: readonly CommandId[],
    place?: OwnedPlace,
    inLine?: InLine,
  ): Promise<WorldCommandResult> {
    assertWorldCommandContext(context, input.scope, worldCommandGrant(input));
    if (input.command.type === READ_HOLDINGS) assertReadsHoldings(context);
    const authorization = worldAuthorization(context);
    // A waiting turn follows any move since it was queued. For a new act the batch
    // checks both the placement held by this memory and the visitor's membership.
    const turn = inLine !== undefined && "turn" in inLine;
    const held =
      !turn && isVisitorCommand(input.command.type) && place?.journal.clockFacts(input.scope);
    const route = () => this.reader.route(authorization, input.scope);
    const canonical = held
      ? {
          partitionId: decodeOpaqueId(held.partitionId, "PartitionId"),
          streamId: decodeOpaqueId(held.streamId, "StreamId"),
          routingEpoch: held.routingEpoch,
        }
      : await ((turn
          ? undefined
          : place?.journal.remember(
              `route:${input.scope.spaceId}:${authorization.principalId}`,
              route,
            )) ?? route());
    const fence = turn
      ? { routingEpoch: canonical.routingEpoch, authorityEpoch: canonical.routingEpoch }
      : input.epochs;
    let content: ReturnType<PostgreSqlWorldOwnerReader["actContent"]> | undefined;
    const readContent = () =>
      (content ??= this.placeContent(
        authorization,
        input.scope,
        place?.journal,
        input.installation,
      ));
    const previewHead = previewPrefix
      ? await this.reader.clockOwner(input.scope, ownerGeneration, undefined, context.correlationId)
      : undefined;
    const command: CommandEnvelope<string, unknown> = {
      ...input.command,
      ...(previewHead ? { expected: { partitionRevision: previewHead.revision } } : {}),
      ...(turn ? { expected: {} } : {}),
      attribution: {
        effectiveActorId:
          isVisitorCommand(input.command.type) || input.command.type === "object.move_within_space"
            ? (context.personaId ?? context.principalId)
            : input.command.attribution.effectiveActorId,
        causalRootActionId: input.command.attribution.causalRootActionId,
        principalId: context.principalId,
        ...(previewPrefix && !input.previewStep && input.command.attribution.immediateCauseId
          ? { immediateCauseId: input.command.attribution.immediateCauseId }
          : {}),
        ...(input.mcpClientId === undefined
          ? {}
          : {
              initiatorId: context.personaId ?? context.principalId,
              effectiveActorId: context.personaId ?? context.principalId,
              channel: `mcp:${input.mcpClientId}`,
            }),
        ...(context.worldMembershipId === undefined
          ? {}
          : { worldMembershipId: context.worldMembershipId }),
        ...(context.personaId === undefined ? {} : { personaId: context.personaId }),
      },
    };
    const accountEvidence =
      command.type === "visitor.commons"
        ? await readAccountEvidence(this.client, this.reader, input.scope, context, command.payload)
        : undefined;
    const settlement = input.ask && playChecks()?.settlement;
    // A visitor-only transition can fire perception and thing rules. Kernel events
    // open the full rule set. In either case let the pass run at the original time.
    const canAdvance: NonNullable<PlaceActOptions["canAdvance"]> = (pack, events) => {
      if (!pack) return false;
      const handled = events.some(
        ({ type }) => type === VISITOR_MOBILITY || type === VISITOR_SENSE,
      );
      const physical = events.some(({ type }) => WORLD_KERNEL_EVENT_TYPES.includes(type));
      return !pack.resources.some(({ kind, content, path }) => {
        if (kind !== "rules") return false;
        if (physical) return true;
        const rule = decodeResource(content, path) as DeclaredRule;
        return rule.trigger.kind === "perception" || (handled && watchesThing(rule));
      });
    };
    // A confirmation reads the original warning in the single-command journal,
    // including when a referee pick becomes a separate act.
    const playerKeys =
      isVisitorCommand(command.type) &&
      typeof (command.payload as { confirmCommandId?: unknown } | null)?.confirmCommandId ===
        "string"
        ? await this.reader.playerKeys?.()
        : undefined;
    const placeAct = {
      ...(playerKeys && { playerKeys }),
      ...(settlement && command.commandId === `${settlement.commandId}:act` && { settlement }),
      fence,
      ...(input.audienceRevision !== undefined && { audienceRevision: input.audienceRevision }),
      ...(input.ask && { ask: input.ask }),
      ...(this.notifier === undefined ? {} : { notifier: this.notifier }),
      ...(place?.stepped === undefined ? {} : { stepped: place.stepped }),
      onLoad: placeLoaded,
      metrics: this.metrics,
      ...(place?.meter === undefined ? {} : { meter: place.meter }),
      ...place?.turn,
      ...(place &&
        isVisitorCommand(command.type) && {
          canAdvance,
          settlePlayed: async (facts: PlaceClockFacts, group: PlaceActGroup) => {
            await this.dueWorkInPlace(
              place,
              input.scope,
              facts,
              facts.policy.simulationAnchor,
              group,
              true,
            );
          },
        }),
    };
    const local =
      command.type === VISITOR_REFEREE && place && !place.turn?.receiptOnly && !input.probe;
    const words =
      command.type === VISITOR_REFEREE &&
      (this.model?.words || local) &&
      namesNothing(command.payload)
        ? {
            alias: this.model?.words?.alias ?? "",
            ...(local && { direct: offeredAct }),
            around: local
              ? ({
                  people: [],
                  residents: [],
                  passed:
                    input.passed ?? (await passedMedia(this.client, authorization, input.scope)),
                } as VisitorSurroundings)
              : await this.surroundings(input.scope, context, place?.looks),
            ...(input.held &&
              context.worldMembershipId &&
              context.personaId && {
                original: await clarificationWords(
                  this.client,
                  authorization,
                  {
                    ...input.scope,
                    partitionId: canonical.partitionId,
                    worldMembershipId: context.worldMembershipId,
                    personaId: context.personaId,
                  },
                  input.held.words,
                  input.pendingClarification,
                  input.earlierAsks,
                  input.wordHistory,
                ),
              }),
            ...(input.held && { held: input.held.words }),
          }
        : undefined;
    let choice: WorldCommandInput["ask"];
    const asking =
      local && place && words && context.worldMembershipId && context.personaId
        ? placeWords(
            this.client,
            place.journal,
            placeAct,
            run?.policyVersion,
            {
              ...input.scope,
              partitionId: canonical.partitionId,
              worldMembershipId: context.worldMembershipId,
              personaId: context.personaId,
            },
            this.model,
            words,
            (await readContent()).installed,
            input.introductions,
            (ask, settledMode, voice) => {
              choice = { ...ask, ...(settledMode && { settledMode }), ...(voice && { voice }) };
            },
            input.resumeWords,
            input.wordHistory,
          )
        : undefined;
    const history =
      input.history ??
      (isVisitorCommand(command.type) && !input.previewStep
        ? refusalHistory(this.client, this.reader, input.scope, context, this.historyArtifacts)
        : undefined);
    const journal: WorldCommandJournal =
      input.probe ??
      asking ??
      (place
        ? place.journal.forAct(placeAct, run?.policyVersion)
        : new PostgreSqlWorldCommandJournal(
            this.client,
            this.notifier,
            {},
            undefined,
            fence,
            run?.policyVersion,
            ownerGeneration,
            this.metrics,
            input.removePlayer,
            input.ask,
            playerKeys,
          ));
    let addressed: AddressedLine | undefined;
    if (input.guestSpeech && command.type === "visitor.say") {
      const { principalId, personaId, worldMembershipId } = context;
      const { actorId } = command.payload as { actorId: string };
      if (!personaId || !worldMembershipId) throw new AddressRefused("selection_unavailable");
      // This journal belongs to this act. A retry steps against the new head, while a
      // stored receipt skips the step and keeps its original witnesses.
      const execute = journal.executeWorldCommand.bind(journal);
      journal.executeWorldCommand = (request, step, ...rest) =>
        execute(
          request,
          (locked) => {
            addressed = addressLine(locked, { principalId, personaId, worldMembershipId }, actorId);
            return step(locked);
          },
          ...rest,
        );
    }
    const result = await executeWorldCommand(
      {
        authorization,
        command,
        ...(input.previewStep ? { previewStep: input.previewStep } : {}),
        ...(previewRoots ? { previewRoots } : {}),
        ...(previewPrefix
          ? {
              previewAccounting: true as const,
              previewPrefix,
              ...(input.command.expected.partitionRevision === undefined
                ? {}
                : { previewStartRevision: input.command.expected.partitionRevision.toString() }),
            }
          : {}),
        ...(input.clockCommand === undefined
          ? {}
          : { clockCommand: input.clockCommand, trustedWallTime }),
        ...(run?.earned === undefined ? {} : { runAt: run.earned }),
        commandBytes: worldCommandBytes(input, context.principalId),
        ...(inLine && { inLine }),
        ...(input.byActor && { byActor: true }),
        ...(input.room && { authorizedSpaceId: input.room }),
        ...(input.unheardOnly && { unheardOnly: input.unheardOnly }),
        ...(input.visitorSpaceId && { visitorSpaceId: input.visitorSpaceId }),
        ...(input.visitorInvited && { visitorInvited: input.visitorInvited }),
        ...(input.held && command.type === VISITOR_WRITE && { writing: input.held }),
        route: {
          partitionId: canonical.partitionId,
          spaceId: input.scope.spaceId,
          streamId: canonical.streamId,
        },
        authorityDecision: allowDecision({
          ...input.scope,
          commandId: command.commandId,
          attribution: command.attribution,
          inputs: {
            principalId: context.principalId,
            roles: context.roles,
            grants: context.grants,
            privacyCeiling: context.privacyCeiling,
            ...(context.worldMembershipId === undefined
              ? {}
              : { worldMembershipId: context.worldMembershipId }),
            ...(context.personaId === undefined ? {} : { personaId: context.personaId }),
            callerKind: context.callerKind,
            authentication: context.authentication,
          },
        }),
      },
      {
        ...(history && { visitorHistory: history.capture }),
        journal,
        ...(accountEvidence && { accountEvidence }),
        ...this.behaviorPorts(authorization, input.scope, place?.journal, readContent),
        ...(command.type === "visitor.referee" &&
        (this.model || asking) &&
        context.worldMembershipId &&
        context.personaId
          ? {
              referee: {
                alias: this.model?.alias.alias ?? "",
                ...(words && { words }),
                ...(input.held && !words && { held: input.held.words }),
                dispatch: async (prepared, anchor, receipt) => {
                  // Others act while the model answers: the ruling is settled on what they leave.
                  place?.stepped?.();
                  const answer = await dispatchVisitorReferee(
                    this.client,
                    authorization,
                    {
                      ...input.scope,
                      anchor,
                      partitionId: canonical.partitionId,
                      worldMembershipId: context.worldMembershipId!,
                      personaId: context.personaId!,
                    },
                    words?.original
                      ? { ...prepared, request: { ...prepared.request, original: words.original } }
                      : prepared,
                    this.model,
                    undefined,
                    receipt,
                  );
                  // A paid answer is kept whether or not this can be read.
                  if (words)
                    words.around = await this.surroundings(
                      input.scope,
                      context,
                      place?.looks,
                    ).catch(() => words.around);
                  return answer;
                },
              },
            }
          : {}),
        ...(isVisitorCommand(command.type)
          ? {
              visitors: this.factualVisitors(await readContent()),
            }
          : {}),
        ...(kernel ? { kernel } : {}),
      },
      { capturedWeather: input.capturedWeather === true },
    );
    if (addressed && result.value.status === "committed")
      return Object.assign(result, { addressed });
    if (choice) return Object.assign(result, { ask: choice });
    if (
      history &&
      !asking &&
      !input.probe &&
      result.value.status === "refused" &&
      result.value.refusal.reason &&
      result.value.refusal.code !== "confirmation-required"
    ) {
      const { refusal } = result.value;
      const reason = await history.explain(result.value.refusal.reason);
      return { ...result, value: { ...result.value, refusal: { ...refusal, reason } } };
    }
    if (
      input.command.type !== READ_HOLDINGS ||
      result.value.status !== "committed" ||
      result.value.holdings !== undefined
    )
      return result;
    // An earlier read has this ID. The hands are read again as they are now, and that reading is on
    // record too, under an ID of its own; the answer is to the command that was sent.
    const again = {
      ...input,
      command: {
        ...input.command,
        commandId: decodeOpaqueId(crypto.randomUUID(), "CommandId"),
        expected: {},
      },
    };
    const reread = await this.submitAt(
      again,
      context,
      trustedWallTime,
      ownerGeneration,
      run,
      kernel,
      previewPrefix,
      previewRoots,
      place,
    );
    return { ...reread, commandId: input.command.commandId };
  }
  /**
   * Before a client command: run the overdue due work (due at or before earned time) as the alarm
   * would, one deadline per transaction, and return the earned time to run the command at. The fast
   * path is the one owner read. A paused clock earns nothing: `undefined`, and the command runs at
   * the stored time. Each step re-reads the owner, so progress by a concurrent alarm or catch-up
   * counts and a pause between steps is seen. More than `OVERDUE_DEADLINE_LIMIT` steps refuse with
   * `WorldCatchingUpError`.
   */
  /**
   * The time a client act runs at, from the place's memory, as `catchUpToEarned` decides it when no
   * work is due: `undefined` when the memory cannot say (not loaded, or work due or a continuation
   * open), so the caller catches up through PostgreSQL. A paused clock runs at the stored time.
   * Either way the act is fenced by the policy version it was decided under: memory may hold a clock
   * control not yet written, and if that write fails the act is decided again.
   */
  private earnedInMemory(
    journal: PostgreSqlPlaceJournal,
    scope: RuntimeScope,
    wallTime: bigint,
    between = false,
  ): ClockRun | undefined {
    const facts = journal.clockFacts(scope);
    if (facts === undefined) return undefined;
    const fences = { policyVersion: facts.policy.version, basis: facts.incarnation };
    if (!facts.policy.running || (between && facts.policy.time === "play")) return fences;
    const earned = clockEarnedSimulationTime(facts.policy, wallTime);
    if (facts.continuation || dueBefore(facts, earned)) return undefined;
    return earned > facts.simulationTime ? { earned, ...fences } : fences;
  }

  /**
   * As `catchUpToEarned`, on the place's memory (issue 1968, decision of 2026-12-23): each due step
   * is stepped into the memory and queued for the next batch. A visitor starts that batch once
   * all steps are queued and steps on top of it. If that write fails, the act's write fails with it,
   * and `withEarnedClock` steps both again.
   * A refusal does wait: it is an answer, so the steps it stands on are written first, and if the
   * place had moved on without this memory the act decides again (`movedOn`).
   * `undefined` once the memory cannot say (a step changed the place outside the batch), so the
   * caller catches up through PostgreSQL.
   */
  private async earnedInPlace(
    place: OwnedPlace,
    scope: RuntimeScope,
    wallTime: () => bigint,
    budget: CatchUpBudget,
    group: PlaceActGroup,
  ): Promise<ClockRun | undefined> {
    for (;;) {
      const facts = place.journal.clockFacts(scope);
      if (facts === undefined) {
        // An act alone or a load holds the memory a moment: waiting for it is waiting for the
        // database, and the memory a rolled-back lone act leaves still serves.
        const waited = performance.now();
        const held = await place.journal.ready(scope);
        budget.uncountedMs += performance.now() - waited;
        if (held) continue;
        return undefined;
      }
      const run = this.earnedInMemory(place.journal, scope, wallTime(), budget.between);
      if (run !== undefined) {
        // All deadlines are stepped. Start their single write before stepping the visitor.
        // A speculative boundary must still go with the act that checks its receipt.
        if (budget.stepped && !group.speculative && !budget.between && !place.joining)
          place.journal.release(group);
        return run;
      }
      if (spent(budget)) {
        // A boundary nobody has checked the act's receipt for is never written for a refusal.
        if (group.speculative) throw new WorldCatchingUpError();
        const stale = await this.heldWritten(place, budget, group);
        if (stale) throw stale;
        if (!this.movedOn(place, budget, group)) throw new WorldCatchingUpError();
        this.retried(scope);
        continue;
      }
      try {
        const { answer } = await timedInMemory(budget, () =>
          this.dueWorkInPlace(place, scope, facts, nextThrough(facts), group, false),
        );
        budget.stepped = answer;
      } catch (error) {
        // The clock changed before the step: read the memory again and decide on what is left.
        if (!(error instanceof JournalRevisionConflictError && error.kind === "clock-policy"))
          throw error;
        this.retried(scope);
      }
    }
  }

  /**
   * Lets the act's held due steps go and waits until they are written. They would otherwise wait for
   * the act, and its refusal for them. The error says they were lost instead, so the act owes them
   * again.
   */
  private async heldWritten(
    place: OwnedPlace,
    budget: CatchUpBudget,
    group: PlaceActGroup,
  ): Promise<PlaceTimeStaleError | undefined> {
    place.journal.release(group);
    // Later acts step meanwhile and go into the next batch.
    place.stepped?.();
    try {
      await budget.stepped;
      return undefined;
    } catch (error) {
      const stale = error instanceof PlaceBatchStaleError;
      if (
        !stale &&
        !(
          error instanceof JournalRevisionConflictError &&
          (error.kind === "partition" || error.kind === "clock-policy")
        )
      )
        throw error;
      group.dropped = true;
      return new PlaceTimeStaleError(stale && error.alone);
    } finally {
      budget.stepped = undefined;
    }
  }

  /**
   * Whether steps this act counted were not work it paid for: a batch since the act began was refused
   * as stale, so the place had moved on without the memory they were stepped on, or they were dropped
   * before they were written. Its budget then starts afresh, once, and once more for steps dropped as
   * the act goes on `alone`, which steps no more in memory.
   */
  private movedOn(
    place: OwnedPlace,
    budget: CatchUpBudget,
    group: PlaceActGroup,
    alone = false,
  ): boolean {
    const { staleBatches } = place.journal;
    const { redecided } = budget;
    if (!(group.dropped && (alone || !redecided)))
      if (redecided || staleBatches === budget.staleBatches) return false;
    Object.assign(budget, newCatchUpBudget(staleBatches), { redecided: true });
    group.dropped = false;
    return true;
  }

  /**
   * One due-work step on the place's memory: the due work the memory holds, under the world's system
   * principal and the policy the memory holds, into the next batch. It resolves once the step is in
   * memory for the client act of `group`, or once answered without one (or when it ran alone), and in
   * either case hands back the answer, which follows its batch's commit.
   */
  private async dueWorkInPlace(
    place: OwnedPlace,
    scope: RuntimeScope,
    facts: PlaceClockFacts,
    through: bigint,
    /** Hold the steps together until this client act has earned its time. */
    group: PlaceActGroup | undefined,
    /** A lazy advance to `through` when nothing is due before it: the boundary step. */
    settle: boolean,
  ): Promise<{
    readonly answer: ReturnType<typeof advanceDueWork>;
    /** Its step's own milliseconds on the memory; undefined when it ran alone. */
    readonly stepMs: number | undefined;
  }> {
    const { journal } = place;
    const authorization = await (journal.remember("clock-authorization", () =>
      this.clockAuthorization(scope),
    ) ?? this.clockAuthorization(scope));
    const stepped = Promise.withResolvers<void>();
    let stepMs: number | undefined;
    const answer = advanceDueWork(
      {
        authorization,
        target: scope,
        route: {
          partitionId: decodeOpaqueId(facts.partitionId, "PartitionId"),
          spaceId: scope.spaceId,
          streamId: decodeOpaqueId(facts.streamId, "StreamId"),
        },
        through,
        maxCommands: 1,
        settle,
      },
      {
        journal: journal.forAct(
          {
            fence: { routingEpoch: facts.routingEpoch, authorityEpoch: facts.routingEpoch },
            ...(this.notifier === undefined ? {} : { notifier: this.notifier }),
            ...(place.admission && { admission: place.admission }),
            stepped: (ms) => {
              stepMs = ms;
              stepped.resolve();
            },
            onLoad: placeLoaded,
            metrics: this.metrics,
            ...(place.meter === undefined ? {} : { meter: place.meter }),
            ...(group === undefined ? {} : { group, followed: true }),
          },
          facts.policy.version,
        ),
        ...this.behaviorPorts(authorization, scope, journal),
        dueWork: journal.dueWork(new PostgreSqlDueWorkReader(this.client)),
        metrics: this.metrics,
      },
    );
    // Whoever does not wait for the answer still must not leave its failure unhandled: the acts
    // stepped on top of this one fail with its write.
    answer.catch(() => undefined);
    await Promise.race([stepped.promise, answer]);
    // A step in memory waits only for its commit, and client acts may step meanwhile; one that ran
    // alone has already answered.
    if (group === undefined)
      await (stepMs === undefined || !place.beside ? answer : place.beside(answer));
    return { answer, stepMs };
  }

  /**
   * As `boundaryStep`, on the place's memory: the environment boundaries up to earned time as one
   * lazy advance, into the batch of the act that met them, which finds the act's receipt if it was
   * decided before. Nothing of it is written apart from the act. `false` when the memory did not
   * reach earned time or the budget is spent: the act then runs alone, which looks for its receipt
   * before `boundaryStep` writes or refuses anything.
   */
  private async boundaryInPlace(
    place: OwnedPlace,
    scope: RuntimeScope,
    wallTime: bigint,
    budget: CatchUpBudget,
    group: PlaceActGroup,
  ): Promise<boolean> {
    const facts = place.journal.clockFacts(scope);
    if (facts === undefined) return false;
    if (!facts.policy.running) return true;
    // `boundaryStep` counts the step itself when it has to take over.
    if (spent({ ...budget })) return false;
    budget.used++;
    const earned = clockEarnedSimulationTime(facts.policy, wallTime);
    group.speculative = true;
    try {
      await timedInMemory(budget, () =>
        this.dueWorkInPlace(place, scope, facts, earned, group, true),
      );
    } catch (error) {
      if (error instanceof PlaceTimeStaleError) return false;
      throw error;
    }
    const since = place.journal.clockFacts(scope);
    return since !== undefined && !since.continuation && since.simulationTime >= earned;
  }

  async catchUpToEarned(
    scope: RuntimeScope,
    wallTime: bigint,
    ownerGeneration?: bigint,
    budget = newCatchUpBudget(),
    correlationId?: RuntimeAuthorizationContext["correlationId"],
  ) {
    let owner = await this.reader.clockOwner(scope, ownerGeneration, undefined, correlationId);
    if (owner) {
      const { correlationId: _, ...authorization } = owner.authorization;
      budget.authorization = authorization;
    }
    for (;;) {
      if (owner === undefined || owner.previewStopped || !owner.policy.running) return undefined;
      if (budget.between && owner.policy.time === "play") return undefined;
      const earned = clockEarnedSimulationTime(owner.policy, wallTime);
      if (!owner.continuation && !dueBefore(owner, earned))
        return earned > owner.simulationTime
          ? { earned, policyVersion: owner.policy.version }
          : undefined;
      if (spent(budget)) throw new WorldCatchingUpError();
      try {
        const current = owner;
        await timed(budget, () =>
          this.dueWorkStep(current, scope, ownerGeneration, nextThrough(current)),
        );
      } catch (error) {
        // Another writer got there first: re-read below and decide on what is left.
        if (
          !(
            error instanceof JournalRevisionConflictError &&
            (error.kind === "partition" || error.kind === "clock-policy")
          )
        )
          throw error;
        this.retried(scope);
      }
      owner = await this.reader.clockOwner(scope, ownerGeneration, undefined, correlationId);
    }
  }

  /**
   * Local clock advance (issue 679): runs the due work and lazy settle the alarm would run to move
   * simulation time forward by `spanMs`, or up to the absolute `throughMs`, one transaction per step,
   * at most `LOCAL_ADVANCE_MAX_COMMANDS` steps. It works whether or not the clock policy is running and
   * never changes the policy. When the time or step budget runs out, resume
   * with the same absolute target until `complete` is true.
   * It moves this one space's partition only. `onStep` gets each committed step's results as it
   * finishes refreshing the clock, before any further step starts.
   */
  async advanceBy(
    scope: RuntimeScope,
    target: ClockAdvanceTarget,
    ownerGeneration?: bigint,
    onStep?: (commands: readonly WorldCommandResult[]) => void,
  ) {
    return this.advanceTo(scope, target, ownerGeneration, onStep);
  }

  /** `advanceBy` for the world's own work, which someone coming from another place brings to any clock. */
  private async advanceTo(
    scope: RuntimeScope,
    target: ClockAdvanceTarget,
    ownerGeneration?: bigint,
    onStep?: (commands: readonly WorldCommandResult[]) => void,
    /** Only work brought by a place message may advance a played clock. */
    message?: PlaceMessage,
  ) {
    const budget = newCatchUpBudget();
    let owner = await this.reader.clockOwner(scope, ownerGeneration);
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    if (message === undefined && owner.policy.time === "play")
      throw new AuthorizationRefusedError("time here moves only with what the player does");
    const undoLine = message?.undoLine;
    const sum = "throughMs" in target ? target.throughMs : owner.simulationTime + target.spanMs;
    const through = sum < SPATIAL_MAX_TIME ? sum : SPATIAL_MAX_TIME;
    const commands: WorldCommandResult[] = [];
    while (!spent(budget, LOCAL_ADVANCE_MAX_COMMANDS)) {
      const started = performance.now();
      const current: ClockOwnerState = owner;
      if (current.previewStopped) throw new BranchRefusedError("branch_stopped");
      const due =
        current.continuation || (current.nextDueAt !== null && current.nextDueAt <= through);
      if (!due && current.simulationTime >= through) break;
      let stop = false;
      let committed: readonly WorldCommandResult[] | undefined;
      try {
        const result = due
          ? await this.dueWorkStep(
              current,
              scope,
              ownerGeneration,
              nextThrough(current),
              false,
              undoLine,
            )
          : await this.dueWorkStep(current, scope, ownerGeneration, through, true, undoLine);
        commands.push(...result.commands);
        committed = result.commands;
        stop = result.status === "refused" || result.status === "idle";
      } catch (error) {
        if (
          !(
            error instanceof JournalRevisionConflictError &&
            (error.kind === "partition" || error.kind === "clock-policy")
          )
        )
          throw error;
        this.retried(scope);
      }
      try {
        const next = await this.reader.clockOwner(scope, ownerGeneration);
        if (next === undefined) throw new AuthorizationRefusedError("ready clock scope required");
        owner = next;
      } finally {
        // The refresh is part of the timed step. Even a failed refresh cannot
        // undo the commit or suppress its local fanout.
        if (committed) onStep?.(committed);
      }
      budget.slowestMs = Math.max(budget.slowestMs, performance.now() - started);
      if (stop) break;
    }
    const complete = clockAdvanceComplete(owner, through);
    return {
      commands,
      simulationTime: owner.simulationTime,
      revision: owner.revision,
      complete,
      through,
      paused: !owner.policy.running,
    };
  }

  /**
   * One save per mailbox turn. Give incoming requests a chance to queue after
   * each ordinary pass and stop early for them or for a slow place.
   */
  private async playedStretch(
    place: OwnedPlace,
    scope: RuntimeScope,
    first: PlaceClockFacts,
    owner: ClockOwnerState,
    onStep: (commands: readonly WorldCommandResult[]) => void,
    waiting: () => boolean,
    started: number,
  ): Promise<void> {
    let facts = first;
    const group: PlaceActGroup = {
      speculative: false,
      quiet: quietPlayedRules(this.client, owner.authorization, scope),
    };
    const answers: ReturnType<typeof advanceDueWork>[] = [];
    let refused: boolean;
    try {
      // Three hours of minute deadlines per write fits a quiet day in eight saves (#3744).
      while (answers.length < 180) {
        // Include the trailing partial minute in the same write and perception range.
        const settle = facts.nextDueAt === null || facts.nextDueAt > first.policy.simulationAnchor;
        const step = await this.dueWorkInPlace(
          place,
          scope,
          facts,
          settle ? first.policy.simulationAnchor : nextThrough(facts),
          group,
          settle,
        );
        answers.push(step.answer);
        const next = place.journal.clockFacts(scope);
        if (
          group.barrier ||
          step.stepMs === undefined ||
          !next ||
          next.incarnation !== first.incarnation ||
          next.revision <= facts.revision ||
          next.policy.version !== first.policy.version ||
          settle ||
          next.continuation ||
          clockAdvanceComplete(next, first.policy.simulationAnchor) ||
          (next.nextDueAt !== null &&
            next.nextDueAt <= first.policy.simulationAnchor &&
            !place.journal.quietDeadline(next))
        )
          break;
        if (answers.length % OVERDUE_DEADLINE_LIMIT === 0)
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        // Reserve most of the 30 s mailbox deadline for the write and its notifications.
        if (waiting() || performance.now() - started >= 5_000) break;
        facts = next;
      }
    } finally {
      // Even if a later step throws, finish the queued prefix before leaving the owner lane.
      place.journal.release(group);
      const steps = await Promise.all(answers);
      onStep(steps.flatMap((step) => step.commands));
      refused = steps.some((step) => step.status === "refused");
    }
    if (refused) throw new WorldCatchingUpError();
  }

  /**
   * Lives through the time a player's act took, where time moves with play: the due work a town's
   * alarm would run, in bounded stretches, then the last stretch to where the act took the
   * clock. It stops after each step whose events a rule may answer, so the caller lets the rules
   * settle first, as they do in a town between one deadline and the next.
   */
  async livePlayed(
    scope: RuntimeScope,
    ownerGeneration: bigint,
    /** `given`: the partition head whose rules have had their second pass; time goes on past it. */
    rules: { readonly executionEnabled: boolean; readonly given: bigint | undefined },
    onStep: (commands: readonly WorldCommandResult[]) => void,
    waiting: () => boolean,
    place?: OwnedPlace,
  ): Promise<{ readonly owner: ClockOwnerState; readonly lived: boolean }> {
    const started = performance.now();
    const authority = await place?.journal.remember("clock-authorization", () =>
      this.clockAuthorization(scope),
    );
    const saved = place?.journal.savedQuietClock(scope);
    const owner: ClockOwnerState | undefined =
      saved &&
      authority &&
      saved.nextDueAt !== null &&
      saved.nextDueAt <= saved.policy.simulationAnchor &&
      place?.journal.quietDeadline(saved)
        ? {
            ...saved,
            authorization: authority,
            spaceId: scope.spaceId,
            partitionId: decodeOpaqueId(saved.partitionId, "PartitionId"),
            streamId: decodeOpaqueId(saved.streamId, "StreamId"),
          }
        : await this.reader.clockOwner(
            scope,
            ownerGeneration,
            authority ? { ...rules, authority } : rules,
            undefined,
            true,
          );
    if (!owner) throw new AuthorizationRefusedError("ready clock scope required");
    const { policy, simulationTime, unsettledRuleHead } = owner;
    if (policy.time !== "play" || !policy.running) return { owner, lived: true };
    const until = policy.simulationAnchor;
    if (unsettledRuleHead !== undefined && unsettledRuleHead !== rules.given)
      return { owner, lived: false };
    if (clockAdvanceComplete(owner, until)) return { owner, lived: true };
    const due = owner.continuation || (owner.nextDueAt !== null && owner.nextDueAt <= until);
    const through = due ? nextThrough(owner) : until;
    try {
      // Keep the rule-head read above. A move's final clock step can use the same live
      // partition as the move, with the usual batch fence.
      const facts = place?.journal.clockFacts(scope);
      const lone = () => this.dueWorkStep(owner, scope, ownerGeneration, through, !due);
      const held =
        place &&
        facts &&
        facts.revision === owner.revision &&
        facts.routingEpoch === owner.routingEpoch &&
        facts.policy.version === policy.version &&
        facts.continuation === owner.continuation &&
        facts.simulationTime === simulationTime;
      if (
        held &&
        unsettledRuleHead === undefined &&
        due &&
        facts.nextDueAt === owner.nextDueAt &&
        place.journal.quietDeadline(facts)
      ) {
        await this.playedStretch(place, scope, facts, owner, onStep, waiting, started);
        const end = place.journal.savedQuietClock(scope);
        if (end && clockAdvanceComplete(end, end.policy.simulationAnchor))
          return {
            owner: { ...owner, ...end, partitionId: owner.partitionId, streamId: owner.streamId },
            lived: true,
          };
      } else {
        const step = held
          ? await (await this.dueWorkInPlace(place, scope, facts, through, undefined, !due)).answer
          : await (place ? place.journal.exclusive(lone) : lone());
        onStep(step.commands);
        if (step.status === "refused" || (step.status === "idle" && simulationTime >= until))
          throw new WorldCatchingUpError();
      }
    } catch (error) {
      // A resident acted meanwhile, or a wait ended: what is left is read again.
      if (
        !(
          error instanceof PlaceBatchStaleError ||
          (error instanceof JournalRevisionConflictError &&
            (error.kind === "partition" || error.kind === "clock-policy"))
        )
      )
        throw error;
      this.retried(scope);
    }
    // Re-admit behind queued work after this save's rule pass has settled.
    return { owner, lived: false };
  }

  /**
   * Environment boundaries up to earned time as one trusted lazy advance (boundary events only, no
   * per-actor integration). It counts as a step; a refused or incomplete advance (event budget)
   * refuses the command with `WorldCatchingUpError`.
   */
  private async boundaryStep(
    scope: RuntimeScope,
    wallTime: bigint,
    ownerGeneration: bigint | undefined,
    budget: CatchUpBudget,
    correlationId?: RuntimeAuthorizationContext["correlationId"],
  ) {
    if (spent(budget)) throw new WorldCatchingUpError();
    // Earned time comes from the same policy read the step runs under. A clock-policy conflict
    // (pause or speed change since the read) retries once with a fresh read, as the command step does.
    let result: Awaited<ReturnType<typeof this.dueWorkStep>>;
    for (let attempt = 0; ; attempt++) {
      const owner = await this.reader.clockOwner(scope, ownerGeneration, undefined, correlationId);
      if (owner === undefined || owner.previewStopped || !owner.policy.running) return;
      const earned = clockEarnedSimulationTime(owner.policy, wallTime);
      try {
        result = await timed(budget, () =>
          this.dueWorkStep(owner, scope, ownerGeneration, earned, true),
        );
        break;
      } catch (error) {
        if (
          attempt > 0 ||
          !(error instanceof JournalRevisionConflictError && error.kind === "clock-policy")
        )
          throw error;
        this.retried(scope);
      }
    }
    const last = result.commands.at(-1)?.value;
    if (result.status === "refused" || (last?.status === "committed" && !last.complete))
      throw new WorldCatchingUpError();
  }

  /** Run outside place batching after the alarm has re-read the committed clock. */
  async expireGames(scope: RuntimeScope, owner: ClockOwnerState, ownerGeneration: bigint) {
    const { authorization, gameDeadline } = owner;
    if (gameDeadline == null) throw new TypeError("missing game deadline");
    // A late wake must give a sealed round the same wall time as its scheduled wake.
    // Process earlier reminders first so the next round starts at the same instant too.
    const ports = this.behaviorPorts(authorization, scope);
    return executeGameDeadline(
      {
        authorization,
        target: scope,
        route: { partitionId: owner.partitionId, spaceId: scope.spaceId, streamId: owner.streamId },
      },
      owner.revision,
      gameDeadline,
      {
        journal: new PostgreSqlWorldCommandJournal(
          this.client,
          this.notifier,
          {},
          undefined,
          { routingEpoch: owner.routingEpoch, authorityEpoch: owner.routingEpoch },
          owner.policy.version,
          ownerGeneration,
          this.metrics,
        ),
        ...ports,
        wallTime: () => {
          const at = ports.wallTime();
          return owner.sealedDeadline !== undefined && owner.sealedDeadline <= at
            ? gameDeadline
            : at;
        },
      },
    );
  }

  /** One due-work command under the owner's generation and policy version: what the alarm runs. */
  private dueWorkStep(
    owner: ClockOwnerState,
    scope: RuntimeScope,
    ownerGeneration: bigint | undefined,
    through: bigint,
    settle = false,
    undoLine?: bigint,
  ) {
    const { authorization, policy } = owner;
    return advanceDueWork(
      {
        authorization,
        target: scope,
        route: {
          partitionId: owner.partitionId,
          spaceId: scope.spaceId,
          streamId: owner.streamId,
        },
        through,
        maxCommands: 1,
        settle,
        ...(undoLine !== undefined && { undoLine }),
      },
      {
        journal: new PostgreSqlWorldCommandJournal(
          this.client,
          this.notifier,
          {},
          undefined,
          { routingEpoch: owner.routingEpoch, authorityEpoch: owner.routingEpoch },
          policy.version,
          ownerGeneration,
          this.metrics,
        ),
        ...this.behaviorPorts(authorization, scope),
        dueWork: new PostgreSqlDueWorkReader(this.client),
        metrics: this.metrics,
      },
    );
  }

  /** Explicit host API; no transport accepts a caller-supplied ecology policy or measurement. */
  async runEcologyInterventions(
    scope: RuntimeScope,
    window: EcologyMeasurementWindow,
    ownerGeneration?: bigint,
  ) {
    const owner = await this.reader.clockOwner(scope, ownerGeneration);
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    const { authorization } = owner;
    const route = {
      partitionId: owner.partitionId,
      spaceId: scope.spaceId,
      streamId: owner.streamId,
    };
    return runEcologyInterventionPass(
      this.client,
      authorization,
      { ...scope, partitionId: owner.partitionId },
      window,
      (evidence) =>
        executeEcologyControl({ authorization, target: scope, route }, evidence, {
          journal: new PostgreSqlWorldCommandJournal(
            this.client,
            this.notifier,
            {},
            undefined,
            { routingEpoch: owner.routingEpoch, authorityEpoch: owner.routingEpoch },
            undefined,
            ownerGeneration,
            this.metrics,
          ),
          ...this.behaviorPorts(authorization, scope),
        }),
    );
  }

  /**
   * A rule firing's command (issue 526), submitted by the post-commit rule pass under the world's
   * system principal through the ordinary command path, at the partition's stored time, fenced by the
   * owner's generation. A retry of a decided command returns its stored outcome.
   */
  async submitRule(
    scope: RuntimeScope,
    firing: RuleFiringCommand,
    ownerGeneration?: bigint,
    place?: OwnedPlace,
  ) {
    const journal = place?.journal;
    const facts = journal && (await journal.ready(scope)) ? journal.clockFacts(scope) : undefined;
    const owner = facts ?? (await this.reader.clockOwner(scope, ownerGeneration));
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    const authorization: RuntimeAuthorizationContext =
      "authorization" in owner
        ? owner.authorization
        : {
            tenantId: scope.tenantId,
            principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
            privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
          };
    const fence = { routingEpoch: owner.routingEpoch, authorityEpoch: owner.routingEpoch };
    return executeRuleCommand(
      {
        authorization,
        target: scope,
        route: {
          partitionId: decodeOpaqueId(owner.partitionId, "PartitionId"),
          spaceId: scope.spaceId,
          streamId: decodeOpaqueId(owner.streamId, "StreamId"),
        },
      },
      firing,
      {
        journal: journal
          ? journal.forAct(
              {
                metrics: this.metrics,
                ...(place?.meter && { meter: place.meter }),
                ...(place?.stepped && { stepped: place.stepped }),
                fence,
                ...(this.notifier && { notifier: this.notifier }),
              },
              owner.policy.version,
            )
          : new PostgreSqlWorldCommandJournal(
              this.client,
              this.notifier,
              {},
              undefined,
              fence,
              undefined,
              ownerGeneration,
              this.metrics,
            ),
        ...this.behaviorPorts(authorization, scope, journal),
      },
    );
  }

  /**
   * Records what another place's event means for this one (issue 1969), once: a second delivery finds
   * the receipt. Work due here before that event runs first, so nothing is recorded ahead of its
   * cause. As `submitRule`, under the system principal and fenced by the generation.
   */
  async answerPlace(
    scope: RuntimeScope,
    message: PlaceMessage,
    wallTime: () => bigint,
    ownerGeneration?: bigint,
  ): Promise<WorldCommandResult> {
    // Where players have needs, every moment up to the record is lived through first. The clock runs
    // on meanwhile, so the record then keeps the time that was reached instead of chasing the clock.
    let reached: bigint | undefined;
    for (let attempt = 1; ; attempt += 1) {
      const owner = await this.reader.clockOwner(scope, ownerGeneration);
      if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
      const { authorization, policy, partitionId, streamId, routingEpoch } = owner;
      const reach = async (throughMs: bigint) => {
        const { complete } = await this.advanceTo(
          scope,
          { throughMs },
          ownerGeneration,
          undefined,
          message,
        );
        if (!complete) throw new WorldCatchingUpError();
      };
      // A clock stops, starts or turns here at the world time it did in the first place.
      if (message.kind === "clock" && owner.simulationTime < message.at) await reach(message.at);
      try {
        return await executePlaceMessage(
          {
            authorization,
            target: scope,
            route: { partitionId, spaceId: scope.spaceId, streamId },
          },
          message,
          {
            journal: new PostgreSqlWorldCommandJournal(
              this.client,
              this.notifier,
              {},
              undefined,
              { routingEpoch, authorityEpoch: routingEpoch },
              undefined,
              ownerGeneration,
              this.metrics,
            ),
            ...this.behaviorPorts(authorization, scope),
          },
          reached ?? (policy.running ? clockEarnedSimulationTime(policy, wallTime()) : undefined),
        );
      } catch (error) {
        const raced = error instanceof JournalRevisionConflictError && error.kind === "partition";
        const pending = error instanceof WorldTimeWorkPendingError;
        if (attempt >= OVERDUE_DEADLINE_LIMIT || !(raced || pending)) throw error;
        this.retried(scope);
        if (pending) {
          await reach(error.runAt);
          reached = error.runAt;
        }
      }
    }
  }

  /**
   * What a character answers on the subjects its pack has a stance for (issue 1988), as `submitRule`
   * runs a firing's command: under the system principal, fenced by the generation.
   */
  async submitStanceAnswer(scope: RuntimeScope, asked: StanceAsked, ownerGeneration?: bigint) {
    const owner = await this.reader.clockOwner(scope, ownerGeneration);
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    const { authorization } = owner;
    const ports = this.behaviorPorts(authorization, scope);
    return executeStanceAnswer(
      {
        authorization,
        target: scope,
        route: { partitionId: owner.partitionId, spaceId: scope.spaceId, streamId: owner.streamId },
      },
      asked,
      // Whose world may stop with its game is one its players are in together.
      await ports.mayStop(),
      {
        journal: new PostgreSqlWorldCommandJournal(
          this.client,
          this.notifier,
          {},
          undefined,
          { routingEpoch: owner.routingEpoch, authorityEpoch: owner.routingEpoch },
          undefined,
          ownerGeneration,
          this.metrics,
        ),
        ...ports,
      },
    );
  }

  /**
   * Takes a brought thing the world no longer keeps out of the world (issue 1930), as
   * `submitRule` runs a firing's command: under the system principal, fenced by the generation.
   */
  async withdrawGoneMedia(
    scope: RuntimeScope,
    thing: string,
    attempt: string,
    ownerGeneration?: bigint,
  ) {
    const owner = await this.reader.clockOwner(scope, ownerGeneration);
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    const { authorization } = owner;
    return executeMediaWithdrawal(
      {
        authorization,
        target: scope,
        route: { partitionId: owner.partitionId, spaceId: scope.spaceId, streamId: owner.streamId },
      },
      decodeOpaqueId(thing, "ObjectId"),
      attempt,
      {
        journal: new PostgreSqlWorldCommandJournal(
          this.client,
          this.notifier,
          {},
          undefined,
          { routingEpoch: owner.routingEpoch, authorityEpoch: owner.routingEpoch },
          undefined,
          ownerGeneration,
          this.metrics,
        ),
        ...this.behaviorPorts(authorization, scope),
      },
    );
  }

  /** One command transaction run again: after a revision conflict, or after its boundary step. */
  private retried(
    scope: RuntimeScope,
    label: "revision_conflict" | "catching_up" = "revision_conflict",
  ): void {
    recordMetric(this.metrics, {
      name: "transaction_retries",
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      label,
      value: 1,
    });
  }

  /** The owner generation a native incarnation observes before its first claim attempt. */
  async clockOwnerGeneration(scope: RuntimeScope): Promise<bigint> {
    return new PostgreSqlClockAdmissionReader(this.client).ownerGeneration(
      await this.clockAuthorization(scope),
      scope,
    );
  }

  /** When a player's wait ended and what roused them, from the clock changes on the record. */
  async waited(
    scope: RuntimeScope,
    commandId: CommandId,
    snapshot?: NonNullable<Parameters<typeof lookFields>[0]["requests"]>,
  ) {
    if (snapshot) {
      const wait = snapshot.playWait;
      return wait?.commandId === commandId ? this.waitResult(wait.clock, wait.facts) : undefined;
    }
    const authorization = await this.clockAuthorization(scope);
    const clock = await this.reader.waitedClock(authorization, scope, commandId);
    if (!clock) return;
    const facts = await this.reader.waitedGameFacts(
      authorization,
      scope,
      commandId,
      clock.simulationAnchor,
      clock.wait?.commandId,
    );
    return this.waitResult(clock, facts);
  }

  private waitResult(
    clock: TimelineClockPolicy,
    facts: Awaited<ReturnType<PostgreSqlWorldOwnerReader["waitedGameFacts"]>>,
  ) {
    const endings = [];
    const scoreChanges = [];
    for (const value of facts) {
      const fact = gameFactOf(value.fact);
      if (fact?.action === "game-ended") {
        const ending = gameEndingFor(fact, value.player);
        if (ending) endings.push(ending);
      }
      if (fact?.action !== "game-points" || !fact.credit) continue;
      const { at, act, says } = fact.credit;
      scoreChanges.push({ gameId: fact.gameId, worth: fact.worth, at, act, says });
    }
    return {
      endings,
      scoreChanges,
      waited: {
        simulationTime: clock.simulationAnchor.toString(),
        ...(clock.wait?.roused && {
          roused: { eventId: clock.wait.roused.eventId, text: clock.wait.roused.text },
        }),
      },
    };
  }

  /** A queue retry can encounter a pending or already decided sealed receipt. */
  prepareWaiting(input: WorldCommandInput, context: TrustedExecutionContext) {
    const keys = this.reader.playerKeys;
    return this.prepare(
      input,
      context.principalId,
      undefined,
      undefined,
      keys && (async () => ({ authorization: worldAuthorization(context), keys: await keys() })),
    );
  }

  /** The acts waiting in this place, kept as the world's own system principal. */
  async waitingActs(
    scope: RuntimeScope,
    journal?: PostgreSqlPlaceJournal,
  ): Promise<PostgreSqlWaitingActs> {
    const read = () => this.clockAuthorization(scope);
    return new PostgreSqlWaitingActs(
      this.client,
      await (journal?.remember("clock-authorization", read) ?? read()),
      scope,
      this.reader.playerKeys,
    );
  }

  /** A native incarnation claims one fenced generation before it can run autonomous work. */
  async claimClockOwner(
    scope: RuntimeScope,
    ownerId: string,
    observedGeneration:
      | bigint
      | {
          retry: boolean;
          load: boolean;
          acquired: (
            generation: bigint,
            state: ClockOwnerState,
            town: boolean,
            empty: boolean,
            snapshot?: Record<string, unknown>,
          ) => void;
        },
    /** The claiming object's route and seat; an object that was replaced is refused. */
    held?: Readonly<{ route: string; seat: string | null }>,
  ): Promise<bigint> {
    if (typeof observedGeneration !== "bigint") {
      let generation: bigint | undefined;
      await this.reader.clockOwner(scope, undefined, undefined, undefined, true, {
        id: ownerId,
        held,
        retry: observedGeneration.retry,
        load: observedGeneration.load,
        acquired: (value, ...facts) => {
          generation = value;
          observedGeneration.acquired(value, ...facts);
        },
      });
      if (generation === undefined)
        throw new AuthorizationRefusedError("ready clock scope required");
      return generation;
    }
    return new PostgreSqlClockAdmissionReader(this.client).claimOwner(
      await this.clockAuthorization(scope),
      scope,
      ownerId,
      observedGeneration,
      held,
    );
  }

  /**
   * Sets a new private world's clock to its town's speed and starts it if the town's runs, as the
   * world's own system principal. A clock anyone has set since is left alone, so a repeated start
   * changes nothing, and so is one whose time moves with play.
   */
  async followClock(scope: RuntimeScope, town: RuntimeScope): Promise<void> {
    const theirs = await this.reader.clockOwner(town);
    if (theirs === undefined || !clockRunsOnItsOwn(theirs.policy)) return;
    await this.startClock(scope, theirs.policy);
  }

  private async startClock(
    scope: RuntimeScope,
    policy: TimelineClockPolicy,
    joining?: { place: OwnedPlace; ownerGeneration: bigint; group: PlaceActGroup },
  ) {
    const { simulationMillisecondsPerWallMillisecond, catchUpCapMs, slowestSpeedPercent } = policy;
    for (const [step, clockCommand] of (
      [
        {
          type: "SetClockPolicy",
          schemaVersion: 1,
          simulationMillisecondsPerWallMillisecond,
          catchUpCapMs,
          ...(slowestSpeedPercent === undefined ? {} : { slowestSpeedPercent }),
        },
        { type: "ResumeWorld", schemaVersion: 1 },
      ] satisfies ClockCommand[]
    ).entries()) {
      const own = joining?.place.journal.clockFacts(scope) ?? (await this.reader.clockOwner(scope));
      if (own === undefined) throw new AuthorizationRefusedError("ready clock scope required");
      if (own.policy.running || own.policy.version !== BigInt(step)) continue;
      const stepped = Promise.withResolvers<void>();
      const answer = this.setSystemClock(
        scope,
        own,
        decodeOpaqueId(`world-start:${scope.worldId}:${clockCommand.type}`, "CommandId"),
        clockCommand,
        new Date(Number(policy.wallAnchor)).toISOString(),
        joining && { ...joining, stepped: stepped.resolve },
      );
      if (joining) await Promise.race([stepped.promise, answer]);
      else await answer;
    }
  }

  /**
   * Records the speed the place's owner decided (issue 1971) as the world's system principal, fenced
   * by the clock policy it was decided under. On a place's memory it goes into the next batch.
   */
  async setPlaceSpeed(
    scope: RuntimeScope,
    own: ClockOwnerState | PlaceClockFacts,
    { speedPercent, placeTime }: Pick<PaceChange, "speedPercent" | "placeTime">,
    ownerGeneration: bigint,
    place?: OwnedPlace,
  ): Promise<WorldCommandResult> {
    return this.setSystemClock(
      scope,
      own,
      decodeOpaqueId(`place-speed:${crypto.randomUUID()}`, "CommandId"),
      { type: SET_PLACE_SPEED, schemaVersion: 1, speedPercent, placeTime },
      nowDate().toISOString(),
      { ownerGeneration, ...(place === undefined ? {} : { place }) },
    );
  }

  /** One clock control by the world's own system principal. */
  private async setSystemClock(
    scope: RuntimeScope,
    own: ClockOwnerState | PlaceClockFacts,
    commandId: CommandId,
    clockCommand: ClockCommand,
    issuedAt: string,
    /** The place's owner acting: fenced by its generation and by the policy in `own`. */
    owned?: {
      readonly ownerGeneration: bigint;
      readonly place?: OwnedPlace;
      group?: PlaceActGroup;
      stepped?: () => void;
    },
  ): Promise<WorldCommandResult> {
    const place = owned?.place;
    const authorization =
      "authorization" in own
        ? own.authorization
        : await (place?.journal.remember("clock-authorization", () =>
            this.clockAuthorization(scope),
          ) ?? this.clockAuthorization(scope));
    const { principalId } = authorization;
    const epochs = { routingEpoch: own.routingEpoch, authorityEpoch: own.routingEpoch };
    const { type, ...payload } = clockCommand;
    const { tenantId, worldId, timelineId } = scope;
    const input: WorldCommandInput = {
      scope,
      epochs,
      clockCommand,
      command: {
        schemaVersion: 1,
        commandId,
        type,
        target: { version: 1, kind: "world", id: worldId, tenantId, worldId, timelineId },
        expected: {},
        issuedAt,
        context: {
          version: 1,
          correlationId: decodeOpaqueId(commandId, "CorrelationId"),
          requestId: commandId,
        },
        attribution: {
          effectiveActorId: decodeOpaqueId(principalId, "ActorId"),
          causalRootActionId: decodeOpaqueId(commandId, "ActionId"),
        },
        payload,
      } as WorldCommandInput["command"],
    };
    return executeWorldCommand(
      {
        authorization,
        command: input.command,
        clockCommand,
        trustedWallTime: () => BigInt(now()),
        commandBytes: worldCommandBytes(input, principalId),
        route: {
          partitionId: decodeOpaqueId(own.partitionId, "PartitionId"),
          spaceId: scope.spaceId,
          streamId: decodeOpaqueId(own.streamId, "StreamId"),
        },
        authorityDecision: allowDecision({
          ...scope,
          commandId,
          attribution: input.command.attribution,
          inputs: {
            principalId,
            roles: [],
            grants: [decodeOpaqueId("runtime:world-clock", "GrantRef")],
            privacyCeiling: authorization.privacyCeiling,
            ...callerDecisionInputs(authorization),
          },
        }),
      },
      {
        journal: place
          ? place.journal.forAct(
              {
                fence: epochs,
                ...(owned?.group && {
                  group: owned.group,
                  followed: true,
                  stepped: owned.stepped!,
                }),
                ...(this.notifier === undefined ? {} : { notifier: this.notifier }),
                onLoad: placeLoaded,
                metrics: this.metrics,
                ...(place.meter === undefined ? {} : { meter: place.meter }),
              },
              own.policy.version,
            )
          : new PostgreSqlWorldCommandJournal(
              this.client,
              this.notifier,
              {},
              undefined,
              epochs,
              owned && own.policy.version,
              owned?.ownerGeneration,
              this.metrics,
            ),
        ...this.behaviorPorts(authorization, scope, place?.journal),
      },
    );
  }

  /**
   * Whether nobody has been in this private world lately, nor waits to be told what its time brings;
   * null for a town (`world_unattended`, `world_awaits_news`).
   */
  async unattended(
    scope: RuntimeScope,
    claimed?: RuntimeAuthorizationContext,
  ): Promise<boolean | null> {
    const rest = await this.reader.alarmRest(
      claimed ?? (await this.clockAuthorization(scope)),
      scope,
      NEWS_BY_TIME,
      NEWS_BY_TIME_IN_ROUNDS,
    );
    return rest === null || typeof rest === "boolean"
      ? rest
      : roundsWait(visitorPolicyOf([rest.policy])?.games ?? [], rest.games);
  }

  private async clockAuthorization(scope: RuntimeScope) {
    const authorization = await this.reader.autonomousAuthorization(scope);
    if (authorization === undefined)
      throw new AuthorizationRefusedError("ready clock scope required");
    return authorization;
  }

  /** Register only from the physical owner, using its world system principal and durable fences. */
  async registerCatchUp(
    scope: RuntimeScope,
    ownerGeneration: bigint,
    wallTime: bigint,
    policyVersion: bigint,
    applicationRunId?: CatchUpWorkflowEnvelope["applicationRunId"],
  ) {
    return new PostgreSqlCatchUpWorkflowStore(this.client).register(
      await this.clockAuthorization(scope),
      scope,
      {
        ownerGeneration,
        policyVersion,
        wallTime,
        ...(applicationRunId === undefined ? {} : { applicationRunId }),
      },
    );
  }

  async currentCatchUp(scope: RuntimeScope, ownerGeneration: bigint) {
    const owner = await this.reader.clockOwner(scope, ownerGeneration);
    if (owner === undefined || owner.previewStopped || !owner.policy.running) return undefined;
    const operation = await new PostgreSqlCatchUpWorkflowStore(this.client).current(
      owner.authorization,
      scope,
    );
    return operation?.policyVersion === owner.policy.version ? operation : undefined;
  }

  readCatchUp(envelope: CatchUpWorkflowEnvelope) {
    return new PostgreSqlCatchUpWorkflowStore(this.client).read(envelope);
  }

  async finishCatchUp(operation: CatchUpWorkflowOperation, complete: boolean) {
    return new PostgreSqlCatchUpWorkflowStore(this.client).advance(
      await this.clockAuthorization(operation),
      catchUpWorkflowReference(operation),
      { ...operation, complete },
    );
  }

  /**
   * Due deadlines and accepted continuations, rather than elapsed physical deltas, define work. On a
   * place's memory, work that only a step not yet written has done is still pending: a catch-up
   * must not complete on a write that may fail.
   */
  async catchUpPending(
    scope: RuntimeScope,
    wallTime: bigint,
    ownerGeneration: bigint,
    /** The place's memory, which holds the due work stepped and not yet written as done. */
    place?: PostgreSqlPlaceJournal,
  ) {
    const pending = (owner: Pick<ClockOwnerState, "policy" | "continuation" | "nextDueAt">) =>
      owner.policy.running &&
      (owner.continuation ||
        (owner.nextDueAt !== null &&
          owner.nextDueAt <= clockEarnedSimulationTime(owner.policy, wallTime)));
    // A place's memory holds a live timeline only, never a stopped preview.
    const facts = place?.alarmFacts(scope);
    if (facts !== undefined) return facts.some(pending);
    const owner = await this.reader.clockOwner(scope, ownerGeneration);
    return owner !== undefined && !owner.previewStopped && pending(owner);
  }

  /**
   * Whether the place is behind enough for a durable catch-up Workflow (`CATCH_UP_BEHIND_MS`): work is
   * due and the earliest due deadline fell due that long ago. It is decided from how far behind the
   * place is, never from how long its database took to answer; an open continuation alone is work
   * the next alarm carries on.
   */
  async catchUpBehind(
    scope: RuntimeScope,
    wallTime: bigint,
    ownerGeneration: bigint,
    place?: PostgreSqlPlaceJournal,
  ) {
    const owner =
      place?.clockFacts(scope) ?? (await this.reader.clockOwner(scope, ownerGeneration));
    if (owner === undefined || ("previewStopped" in owner && owner.previewStopped)) return false;
    if (!owner.policy.running || owner.nextDueAt === null) return false;
    return wallMsBehind(owner.policy, owner.nextDueAt, wallTime) >= CATCH_UP_BEHIND_MS;
  }

  /** Recoverable alarm mapping; deadlines and admitted horizon are canonical database facts. */
  async clockAlarmPlan(
    scope: RuntimeScope,
    wallTime = BigInt(now()),
    ownerGeneration?: bigint,
    place?: PostgreSqlPlaceJournal,
    /** Given the clock the plan was made from, when that was read from PostgreSQL. */
    read?: (clock: ClockOwnerState) => void,
    claimed?: ClockOwnerState,
  ): Promise<AlarmPlan> {
    // A place's memory holds what the clock row would say once written, and the earliest deadline
    // of the acts still waiting for their write: the alarm covers the place whether or not they commit.
    // While a clock control waits for its write, the plan covers the place under either policy, so
    // no reconciliation before that write's own removes the wake it needs (firing early is harmless).
    const facts = place?.alarmFacts(scope);
    if (facts !== undefined)
      return facts
        .map((each) => alarmPlanOf(each, wallTime))
        .reduce((earliest, plan) =>
          plan.nextAlarmAt !== null &&
          (earliest.nextAlarmAt === null || plan.nextAlarmAt < earliest.nextAlarmAt)
            ? { ...plan, policyVersion: earliest.policyVersion }
            : earliest,
        );
    const owner =
      claimed ?? (await this.reader.clockOwner(scope, ownerGeneration, undefined, undefined, true));
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    read?.(owner);
    return alarmPlanOf(owner, wallTime);
  }

  /**
   * One trusted command attempt; an activation admits once, independently of physical targets. With
   * `place` loaded, the attempt steps on its memory, goes into its batches and is answered from its
   * batch's commit; the memory is kept (issue 1968, decision of 2026-12-23).
   */
  async advanceClock(
    scope: RuntimeScope,
    wallTime = BigInt(now()),
    activation?: Activation,
    place?: OwnedPlace,
  ): Promise<Awaited<ReturnType<typeof advanceDueWork>>> {
    // A place whose memory cannot say (a write failed, an act ran alone) runs the attempt through
    // PostgreSQL, once every queued act is written, and reads the place afresh after it.
    const lone = (place: OwnedPlace) =>
      place.journal.exclusive(() => this.advanceClock(scope, wallTime, activation));
    if (place !== undefined && place.journal.clockFacts(scope) === undefined) return lone(place);
    let owner: ClockOwnerState | undefined;
    let facts: PlaceClockFacts | undefined;
    try {
      facts = place?.journal.clockFacts(scope);
      if (place !== undefined && facts !== undefined) {
        // A fresh native alarm can write its receipt with its first due step. A retry,
        // or a cap too short to reach any step, still needs the standalone admission.
        if (
          activation?.admit &&
          activation.ownerGeneration !== undefined &&
          place.freshAlarm &&
          facts.policy.running &&
          facts.policy.version === activation.policyVersion
        ) {
          const horizon = clockTarget(facts.policy, facts.horizon, wallTime);
          if (
            facts.continuation ||
            (facts.nextDueAt !== null &&
              facts.nextDueAt <= owedThrough(facts.policy, horizon, wallTime))
          ) {
            this.recordProjectionLag(scope, facts, wallTime);
            const admission = {
              id: activation.activationId,
              version: activation.policyVersion.toString(),
              horizon: horizon.toString(),
              prior: facts.horizon.toString(),
            };
            try {
              const step = await this.dueWorkInPlace(
                { ...place, admission },
                scope,
                facts,
                nextThrough(facts),
                undefined,
                false,
              );
              if (step.stepMs === undefined) return lone(place);
              place.journal.admitted(scope, horizon);
              return step.answer;
            } catch (error) {
              if (error instanceof PlaceTimeStaleError && error.apart) return lone(place);
              throw error;
            }
          }
        }
        const activated = await this.activateInPlace(place, scope, wallTime, facts, activation);
        if (activated === "lost") return lone(place);
        facts = activated;
      } else owner = await this.activate(scope, wallTime, activation);
    } catch (error) {
      // The activation's own owner-generation and policy checks answer no request. A conflict the
      // due-work journal finds is recorded by the journal.
      if (error instanceof JournalRevisionConflictError)
        recordMetric(this.metrics, {
          name: "autonomous_conflicts",
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          label: error.kind,
          value: 1,
        });
      throw error;
    }
    if (place !== undefined && facts !== undefined)
      return (await this.dueWorkInPlace(place, scope, facts, nextThrough(facts), undefined, false))
        .answer;
    if (owner === undefined) return { status: "idle", commands: [] } as const;
    // A cap or late delivery must never create a new physical integration boundary.
    // Open continuations ignore this hint and retain their accepted immutable target.
    return this.dueWorkStep(owner, scope, activation?.ownerGeneration, nextThrough(owner));
  }

  /**
   * `activate` on the place's memory: the same checks and admission, with the clock facts the memory
   * holds. The admission moves only the admitted horizon, which no batch fences, so the memory
   * stays and client acts step on it meanwhile. The facts after it when due work waits, `"lost"`
   * when the memory no longer says, else `undefined`.
   */
  private async activateInPlace(
    place: OwnedPlace,
    scope: RuntimeScope,
    wallTime: bigint,
    facts: PlaceClockFacts,
    activation?: Activation,
  ): Promise<PlaceClockFacts | "lost" | undefined> {
    const { policy } = facts;
    if (activation !== undefined && activation.policyVersion !== policy.version)
      throw new JournalRevisionConflictError(
        "clock-policy",
        activation.policyVersion,
        policy.version,
      );
    if (!policy.running) return undefined;
    this.recordProjectionLag(scope, facts, wallTime);
    let horizon = facts.horizon;
    if (activation?.admit !== false) {
      const authorization = await (place.journal.remember("clock-authorization", () =>
        this.clockAuthorization(scope),
      ) ?? this.clockAuthorization(scope));
      const admission = new PostgreSqlClockAdmissionReader(this.client).admit(
        authorization,
        scope,
        {
          activationId: activation?.activationId ?? crypto.randomUUID(),
          policyVersion: policy.version,
          ...(activation?.ownerGeneration === undefined
            ? {}
            : { ownerGeneration: activation.ownerGeneration }),
          wallTime,
        },
      );
      horizon = (await (place.beside?.(admission) ?? admission)).horizon;
      place.journal.admitted(scope, horizon);
      const since = place.journal.clockFacts(scope);
      if (since === undefined) return "lost";
      if (since.policy.version !== policy.version)
        throw new JournalRevisionConflictError(
          "clock-policy",
          policy.version,
          since.policy.version,
        );
      facts = since;
    }
    horizon = owedThrough(policy, horizon, wallTime);
    return !facts.continuation && (facts.nextDueAt === null || facts.nextDueAt > horizon)
      ? undefined
      : facts;
  }

  /** How long the partition state has trailed its clock, from the earliest earned deadline. */
  private recordProjectionLag(
    scope: RuntimeScope,
    owner: Pick<ClockOwnerState, "policy" | "nextDueAt">,
    wallTime: bigint,
  ) {
    const { policy, nextDueAt } = owner;
    recordMetric(this.metrics, {
      name: "projection_lag_ms",
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      label: "partition-state",
      value: wallMsBehind(policy, nextDueAt, wallTime),
      count: Number(simulationBehind(policy, nextDueAt, wallTime)),
    });
  }

  /** The activation's checks and admission: the owner when due work waits, else undefined. */
  private async activate(scope: RuntimeScope, wallTime: bigint, activation?: Activation) {
    const owner = await this.reader.clockOwner(scope, activation?.ownerGeneration);
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    const { authorization, policy } = owner;
    if (activation !== undefined && activation.policyVersion !== policy.version)
      throw new JournalRevisionConflictError(
        "clock-policy",
        activation.policyVersion,
        policy.version,
      );
    if (owner.previewStopped || !policy.running) return undefined;
    // Projection lag: zero when no earned work is pending.
    this.recordProjectionLag(scope, owner, wallTime);
    const admitted =
      activation?.admit === false
        ? owner.horizon
        : (
            await new PostgreSqlClockAdmissionReader(this.client).admit(authorization, scope, {
              activationId: activation?.activationId ?? crypto.randomUUID(),
              policyVersion: policy.version,
              ...(activation?.ownerGeneration === undefined
                ? {}
                : { ownerGeneration: activation.ownerGeneration }),
              wallTime,
            })
          ).horizon;
    const horizon = owedThrough(policy, admitted, wallTime);
    // Admission moves only the horizon; due work re-reads pending work and re-checks under its locks.
    return !owner.continuation && (owner.nextDueAt === null || owner.nextDueAt > horizon)
      ? undefined
      : owner;
  }

  async resume(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    ownerGeneration?: bigint,
  ): Promise<WorldCommandResult | undefined> {
    assertWorldCommandContext(context, scope);
    const authorization = worldAuthorization(context);
    const canonical = await this.reader.route(authorization, scope);
    return continueWorldCommand(
      {
        authorization,
        target: scope,
        route: {
          partitionId: canonical.partitionId,
          spaceId: scope.spaceId,
          streamId: canonical.streamId,
        },
      },
      {
        journal: new PostgreSqlWorldCommandJournal(
          this.client,
          this.notifier,
          {},
          undefined,
          {
            routingEpoch: canonical.routingEpoch,
            authorityEpoch: canonical.routingEpoch,
          },
          undefined,
          ownerGeneration,
          this.metrics,
        ),
        ...this.behaviorPorts(authorization, scope),
        dueWork: new PostgreSqlDueWorkReader(this.client),
      },
    );
  }
  /**
   * The stored state, unchanged, with a derived view beside it: the continuous values (needs,
   * wellbeing, plant growth) at earned time, from the kernel's lazy integration. Not canonical and
   * never written; a paused clock's earned time is its retained time.
   */
  async inspect(authorization: RuntimeAuthorizationContext, scope: RuntimeScope, wallTime: bigint) {
    const stored = await this.reader.hydrate(authorization, scope);
    const state = stored.document.state;
    const earned =
      stored.clockPolicy === undefined
        ? state.simulationTime
        : clockEarnedSimulationTime(stored.clockPolicy, wallTime);
    const { policy } = await this.behavior(authorization, scope);
    return {
      ...stored,
      earned: {
        canonical: false as const,
        ...worldContinuousAt(state, policy, earned as SimTimeMs),
      },
    };
  }
  private placeContent(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    place?: Pick<PostgreSqlPlaceJournal, "remember">,
    installation?: ActInstallation,
  ) {
    // The batch fences the installation hash. Discard the selection with that memory.
    const read = () => this.reader.actContent(authorization, scope, installation);
    const key = `act-content:${scope.tenantId}:${scope.worldId}`;
    return place?.remember(key, read) ?? read();
  }

  /** One authorized snapshot for this pass, shared with the act's visitor policy. */
  behaviorPorts(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    place?: Pick<PostgreSqlPlaceJournal, "remember">,
    readContent = () => this.placeContent(authorization, scope, place),
  ) {
    let installed: ReturnType<PostgreSqlCommandOwner["readInstalled"]> | undefined;
    const read = () => (installed ??= this.readInstalled(authorization, scope, readContent));
    const { utility } = this;
    // Utility decisions have no conversation fiber. Hold each against the space after releasing the
    // command locks, immediately before its billable call.
    const admit = () => utility!.admit(scope);
    const late = utility?.late?.(scope, admit);
    return {
      ...(utility ? { utilityRun: utility(scope, admit) } : {}),
      ...(late ? { lateUtilityRun: late } : {}),
      // Keep a missing route as a durable no-answer, even if a retry finds a configured one.
      characterModel: utility?.character?.(scope, admit) ?? (() => undefined),
      behavior: {
        behaviorFor: async () => (await read()).pack,
        visitorPolicyFor: async () => (await read()).visitorPolicy,
        spacesFor: async () => (await read()).spaces,
        visitorFactsFor: async () => (await read()).facts,
      },
      perception: {
        policyFor: async () => (await read()).perception,
        beliefPolicyFor: async () => (await read()).beliefs,
        relationshipPolicyFor: async () => (await read()).relationships,
      },
      // A game's ending may stop a private world, never a town.
      mayStop: async () => {
        const kept = async () =>
          (await new PostgreSqlKeptWorldStore(this.client).unattended(
            authorization,
            scope.worldId,
            [],
          )) !== null;
        return place?.remember(`kept:${scope.worldId}`, kept) ?? kept();
      },
      wallTime: () => BigInt(now()),
    };
  }
  async behavior(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<WorldBehaviorPack> {
    return (await this.readInstalled(authorization, scope)).pack;
  }
  /** The sensitive-looking values the installed pack's author wrote, read under the caller's authorization. */
  async authoredSensitiveValues(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<ReadonlySet<string>> {
    const installed = await this.reader.installedResources(authorization, scope);
    return authoredValues(installed.resources);
  }
  /** The pack supplies the story names. The world's entry determines who can hear them. */
  async personalDetailsWorld(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<PersonalDetailsSpace> {
    // A timeline ID is opaque: its stored kind says whether it is a branch, as the actor owner reads it.
    const timeline = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT kind, clockgrove.invited_players($1,$2,$3,$4) AS invited
           FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
        );
        return result.rows[0] as { kind: string; invited: boolean } | undefined;
      },
    );
    const installed = await this.reader.installedResources(authorization, scope, "policies");
    return judgedSpace(timeline?.kind, timeline?.invited, installed.resources);
  }
  /**
   * Asks the space's mode and budgets, and finds its hook, before a call outside any turn: the
   * personal-details judge's or referee's.
   */
  async personalDetailsAdmission(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    call: string,
    source: SpaceUsageAdmissionSource = "personal_details",
  ): Promise<SpaceAdmissionGrant> {
    const row = await withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        "SELECT * FROM clockgrove.admit_space_usage($1,$2,$3,$4,$5,$6)",
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, source, call],
      );
      return result.rows[0] as Readonly<Record<string, unknown>>;
    });
    return spaceAdmission(scope, source, row);
  }
  /** Releases an admitted call's hold and adds its usage to the space's budget tallies. */
  async settlePersonalDetailsUsage(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    call: string,
    usage: { calls: number | null; inputTokens: number | null; outputTokens: number | null },
    source: SpaceUsageAdmissionSource = "personal_details",
  ): Promise<void> {
    await withClientTransaction(this.client, { authorization }, () =>
      this.client.query("SELECT clockgrove.settle_space_usage($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        source,
        call,
        usage.calls,
        usage.inputTokens,
        usage.outputTokens,
      ]),
    );
  }
  private async readInstalled(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    readContent = () => this.reader.actContent(authorization, scope),
  ) {
    const { installed, facts } = await readContent();
    const policyResources = installed.resources.filter((resource) => resource.kind === "policies");
    const policies = policyResources.map((resource) =>
      decodeResource(resource.content, resource.path),
    );
    const pack = installedWorldBehaviorPack(installed, policies);
    const resources = policyResources.map((resource, index) => ({
      id: resource.id,
      version: resource.version,
      value: policies[index],
    }));
    const perception = perceptionPolicyOf(resources);
    const visitorPolicy = visitorPolicyOf(policies);
    let spaces: ReturnType<typeof installedSpaces> | undefined;
    return {
      pack,
      facts,
      visitorPolicy,
      // Most clock steps never ask for room definitions. Decode them only on
      // demand, from the same authorized pack snapshot as the policies.
      get spaces() {
        if (!visitorPolicy && pack.policy.places === undefined) return undefined;
        return (spaces ??= installedSpaces(installed));
      },
      perception,
      beliefs: worldBeliefPolicy(perception, resources),
      relationships: pack.policy.shops?.trustTerms?.length
        ? relationshipPolicyOf(resources, visitorPolicy)
        : worldRelationshipPolicy(perception, resources, visitorPolicy),
    };
  }
}

/**
 * The belief policy a native world learns under, resolved as the scenario engine resolves it
 * (`beliefPolicyOf`; owner decision on issue 498: learning is opt-out). A world that declares
 * cognitive actors learns under its `clockgrove.belief-policy`, or `DEFAULT_BELIEF_POLICY` when it
 * declares none; a policy that opts out turns learning off. A world with no perception policy, such
 * as the playground, has nothing to learn from and gets no policy: it records no belief.
 */
export function worldBeliefPolicy(
  perception: WorldPerceptionPolicy | undefined,
  resources: readonly { readonly id: string; readonly version: number; readonly value: unknown }[],
): BeliefPolicy | undefined {
  return perception !== undefined ? beliefPolicyOf(resources) : undefined;
}

/**
 * The relationship policy a native world's actors relate under, resolved as the scenario engine
 * resolves it (`relationshipPolicyOf`; decided on issue 542): a world that declares cognitive actors
 * relates under its `clockgrove.relationship-policy`, or the default (on) when it declares none; a
 * policy that opts out turns relationships off. A world with no perception policy, such as the
 * playground, gets none: it records no relationship.
 */
export function worldRelationshipPolicy(
  perception: WorldPerceptionPolicy | undefined,
  resources: readonly { readonly id: string; readonly version: number; readonly value: unknown }[],
  visitors?: ReturnType<typeof visitorPolicyOf>,
): RelationshipPolicy | undefined {
  return perception !== undefined ? relationshipPolicyOf(resources, visitors) : undefined;
}

/** Commands handled by the physical kernel and timeline controls, excluding commerce. */
const branchPhysicalCommands: ReadonlySet<string> = new Set([
  ...WORLD_COMMAND_DEFINITIONS.map(({ type }) => type),
  ...MOVEMENT_COMMAND_TYPES,
  ...PORTAL_COMMAND_TYPES,
  ...CONTAINMENT_COMMAND_TYPES.filter((type) => !PURCHASE_COMMAND_TYPES.includes(type)),
]);

export function isBranchPhysicalCommand(type: string): boolean {
  return (
    isVisitorCommand(type) ||
    branchPhysicalCommands.has(type) ||
    isClockCommand(type) ||
    isRuleControlCommand(type)
  );
}

/** What only the world's owner puts right. */
const OWNERS_REPAIRS: readonly string[] = ["object.restore", "surface.repair"];

/**
 * Whether the caller may write on a branch whose rows for this place are there: what the world's owner
 * asks before it hands such an act over (`physicalCommandRoute`, `materialize`), answered from the
 * act's own question. False only sends the act that way, to be refused by the same rules.
 */
export function mayWriteBranch(
  input: WorldCommandInput,
  context: TrustedExecutionContext,
  member: BranchMember,
): boolean {
  const grant = worldCommandGrant(input);
  return (
    input.mcpClientId === undefined &&
    isBranchPhysicalCommand(input.command.type) &&
    context.callerKind === "person" &&
    context.privacyCeiling.allowedCategories.includes("public_scene") &&
    context.grants.some((held) => held === grant) &&
    member.membership === context.worldMembershipId &&
    member.persona === context.personaId &&
    member.grants.includes(grant)
  );
}

/**
 * Clock controls need their own grant, and so do an owner's surface repair (issue 267), which zeroes
 * a zone and clears its marks, and putting a broken thing back: they are the world owner's right,
 * `runtime:world-repair`.
 * `runtime:world-command` alone never allows either. A purchase needs `runtime:world-purchase`
 * (a world's owner's by default, delegable; never an actor's or a system identity's).
 */
export function worldCommandGrant(input: WorldCommandInput): string {
  if (isClockCommand(input.command.type)) return "runtime:world-clock";
  if (isRuleControlCommand(input.command.type)) return "runtime:world-operate";
  // The owner's read of what visitors hold unseen, which the journal records (issue 2184).
  if (input.command.type === READ_HOLDINGS) return "runtime:world-inspect";
  if (PURCHASE_COMMAND_TYPES.includes(input.command.type)) return PURCHASE_GRANT;
  if (input.command.type === "object.move_within_space" || input.command.type === "place.depart")
    return "runtime:world-move-object";
  if (isVisitorCommand(input.command.type)) return visitorCommandGrant(input.command.type);
  return OWNERS_REPAIRS.includes(input.command.type)
    ? "runtime:world-repair"
    : "runtime:world-command";
}

/**
 * Every hand is the world owner's to read, under the evidence ceiling. Others hold
 * `runtime:world-inspect` too, and an actor or system identity is never the owner.
 */
export function assertReadsHoldings({
  roles,
  principalId,
  privacyCeiling,
}: TrustedExecutionContext): void {
  const held = roles.map(String);
  if (
    !held.includes("owner") ||
    held.includes("actor") ||
    principalId.startsWith("system:") ||
    !privacyCeiling.allowedCategories.includes("operator_evidence")
  )
    throw new AuthorizationRefusedError("reading holdings requires a world owner");
}

export function assertWorldCommandContext(
  context: TrustedExecutionContext,
  scope: RuntimeScope,
  grant = "runtime:world-command",
): void {
  if (
    context.tenantId !== scope.tenantId ||
    context.worldId !== scope.worldId ||
    context.timelineId !== scope.timelineId ||
    context.spaceId !== scope.spaceId ||
    context.worldMembershipId === undefined ||
    !context.grants.includes(decodeOpaqueId(grant, "GrantRef")) ||
    (grant === PURCHASE_GRANT && !mayHoldPurchaseGrant(context))
  )
    throw new AuthorizationRefusedError("world command scope or authority refused");
}

/** One alarm or catch-up activation of the clock, fenced by policy version and owner generation. */
type Activation = Readonly<{
  activationId: string;
  policyVersion: bigint;
  admit: boolean;
  ownerGeneration?: bigint;
}>;

/** Whether the space reached the local target and drained all work due through it. */
export function clockAdvanceComplete(
  owner: Pick<ClockOwnerState, "simulationTime" | "continuation" | "nextDueAt">,
  through: bigint,
): boolean {
  return (
    owner.simulationTime >= through &&
    !owner.continuation &&
    (owner.nextDueAt === null || owner.nextDueAt > through)
  );
}

/** The deadline a due-work step advances to: the next one, never behind the stored time. */
function nextThrough(owner: Pick<ClockOwnerState, "nextDueAt" | "simulationTime">): bigint {
  const { nextDueAt, simulationTime } = owner;
  return nextDueAt === null || nextDueAt < simulationTime ? simulationTime : nextDueAt;
}

/**
 * How far an alarm's work may go: what the clock admitted. A wait that something ended early leaves
 * more admitted than its world still has to live through, and so does a place's time that slowed after
 * the admission, so there it stops where the clock does.
 */
function owedThrough(
  policy: ClockOwnerState["policy"],
  admitted: bigint,
  wallTime: bigint,
): bigint {
  if (policy.time !== "play" && policy.pace === undefined) return admitted;
  const earned = clockEarnedSimulationTime(policy, wallTime);
  return earned < admitted ? earned : admitted;
}

/** Whether work is due at or before the time an act runs at: `earned`, or stored time when later. */
function dueBefore(
  { nextDueAt, simulationTime }: Pick<ClockOwnerState, "nextDueAt" | "simulationTime">,
  earned: bigint,
): boolean {
  return nextDueAt !== null && (nextDueAt <= earned || nextDueAt <= simulationTime);
}

/**
 * Decision: 8 overdue due-work steps run inline before a client command. Each step is one
 * transaction, the same one the alarm runs, so 8 bounds the extra latency to a few hundred
 * milliseconds. Normally none are overdue because the alarm keeps up; more means the place slows to
 * where its work has reached and the command goes on there (`submitPaced`, issue 1971) or, after a gap
 * or at the slowest speed, is refused while the alarm and catch-up path drain it. A lazy boundary
 * advance that exceeds its event budget refuses the same way. Measured by the Wave 3 load curves
 * (issue 851; docs/runbooks/runtime.md "Runtime budgets and load curves"): a command after 6 minutes of
 * sleep ran 7 steps in 280 to 462 ms, and after 8 minutes it met the limit after 8 (280 to 419 ms).
 */
export const OVERDUE_DEADLINE_LIMIT = 8;

/** What a local clock advance moves to: a span past the partition's time, or an absolute time. */
export type ClockAdvanceTarget = { readonly spanMs: bigint } | { readonly throughMs: bigint };

/**
 * Decision (issue 679): a local clock advance runs at most 32 due-work steps per request, so one
 * request ends well within the space mailbox's 30 s `requestDeadlineMs` (`SPACE_MAILBOX_BOUNDS`).
 * The runtime runbook's measurements: 7 inline due-work steps took at most 462 ms (issue 851), an
 * alarm batch of 4 took 166 to 258 ms, and an advance of 16 inputs, the most one step takes
 * (`DUE_WORK_ADVANCE_BUDGET.maxInputs`), a median of 350 to 363 ms (issue 900). 32 steps at that
 * last median take about 12 s. A longer span reports `complete: false` and is advanced again.
 */
export const LOCAL_ADVANCE_MAX_COMMANDS = 32;

/**
 * The Workers `waitUntil` budget after a response bounds each best-effort owner hint pass.
 * https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil
 */
export const HINT_PASS_DEADLINE_MS = 30_000;

/**
 * Decision (issue 366): the latency budget of a client command's inline catch-up is 1,000 ms,
 * twice the Wave 3 load curves' worst measured inline catch-up (7 steps, 462 ms, issue 851). A
 * step is not started when the time spent plus the slowest step so far would pass it. The
 * headroom keeps the measured outcomes on the host that measured them: 7 steps plus even the
 * slowest possible eighth (at most 462 + 462 ms) fit, so a command after 6 minutes of sleep still
 * runs and one after 8 minutes meets `OVERDUE_DEADLINE_LIMIT`. A slower host can meet
 * this budget after fewer steps, which the load curves accept. A world ten times
 * larger, whose steps take ten times longer, stops after a step or two instead of spending the
 * deadline.
 * The bound is not the budget alone: the first step always runs (nothing estimates it), and a
 * step may be slower than every step before it. A command's catch-up therefore ends within the
 * budget plus one step, and a world whose single step outlasts the budget runs exactly one step
 * per command before refusing. Each step commits, so the next command finds that much less work.
 */
export const CATCH_UP_BUDGET_MS = 1_000;

interface CatchUpBudget {
  /** The cold admission already resolved the system principal. */
  authorization?: RuntimeAuthorizationContext;
  used: number;
  startedAt: number;
  slowestMs: number;
  /** Time since `startedAt` that does not count: waiting for the database while work steps in memory. */
  uncountedMs: number;
  /** The place's `staleBatches` as the act began, and whether it has begun afresh since (`movedOn`). */
  staleBatches: number;
  redecided: boolean;
  /**
   * The act is not a player's. Where time moves with play it runs at the stored time, between the
   * steps the world is living through, and brings none of them forward.
   */
  readonly between?: boolean;
  /** The answer of the last due step the act stepped in memory, until a refusal has waited for it. */
  stepped?: Promise<unknown> | undefined;
}

const newCatchUpBudget = (staleBatches = 0): CatchUpBudget => ({
  used: 0,
  startedAt: performance.now(),
  slowestMs: 0,
  uncountedMs: 0,
  staleBatches,
  redecided: false,
});

/** Counts a step about to start and tells whether the step count or latency budget is spent. */
function spent(budget: CatchUpBudget, limit = OVERDUE_DEADLINE_LIMIT): boolean {
  const over =
    budget.used >= limit ||
    (budget.used > 0 &&
      performance.now() - budget.startedAt - budget.uncountedMs + budget.slowestMs >
        CATCH_UP_BUDGET_MS);
  budget.used++;
  return over;
}

async function timed<T>(budget: CatchUpBudget, step: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await step();
  } finally {
    budget.slowestMs = Math.max(budget.slowestMs, performance.now() - start);
  }
}

/**
 * As `timed`, for a step on a place's memory (issue 1968, decision of 2026-12-23 21:00): only the
 * step's own time on the memory counts, never the time spent waiting for the database around it (a
 * lookup, an earlier write, a commit). A step that ran alone through PostgreSQL counts whole.
 */
async function timedInMemory<T extends { readonly stepMs: number | undefined }>(
  budget: CatchUpBudget,
  step: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  let stepMs: number | undefined;
  try {
    const result = await step();
    stepMs = result.stepMs;
    return result;
  } finally {
    const wallMs = performance.now() - start;
    const counted = stepMs === undefined ? wallMs : Math.min(stepMs, wallMs);
    budget.uncountedMs += wallMs - counted;
    budget.slowestMs = Math.max(budget.slowestMs, counted);
  }
}

/** Whether a world's running clock has reached work it has not done yet. */
export function clockDue(clock: ClockOwnerState): boolean {
  if (!clock.policy.running) return false;
  return (
    clock.continuation || dueBefore(clock, clockEarnedSimulationTime(clock.policy, BigInt(now())))
  );
}

/** Too much due work to run before a client command; retryable once the catch-up path drains it. */
export class WorldCatchingUpError extends Error {
  constructor() {
    super("world is catching up");
    this.name = "WorldCatchingUpError";
  }
}

export type WorldCommandRpcFailure =
  | Readonly<{ code: "address_refused"; reason: AddressRefused["code"] }>
  | Readonly<{ code: "speech_needs_check"; player: boolean }>
  | Readonly<{ code: "branch_refused"; reason: BranchRefusalCode }>
  | Readonly<{ code: "world_mode_refused"; state: WorldModeState }>
  | Readonly<{ code: "world_catching_up" }>
  | Readonly<{
      code: "world_command_conflict";
      kind: JournalRevisionConflictKind;
      expected: bigint | number;
      actual: bigint | number;
    }>
  | Readonly<{ code: "durable_state_corrupt"; reason: PartitionStateIntegrityReason }>
  | Readonly<{ code: "authorization_refused" }>
  | Readonly<{ code: "command_id_reused"; commandId: CommandId }>
  | Readonly<{ code: "route_not_found"; route: string }>
  | Readonly<{ code: "continuation_pending"; commandId: string; openCommandId?: string }>
  | Readonly<{
      code: "stale_epoch";
      kind: RuntimeEpochConflictError["kind"];
      expected: bigint;
      actual: bigint;
    }>
  | Readonly<{ code: "runtime_route_not_found" }>
  | Readonly<{ code: "stored_rejection"; value: unknown }>
  | Readonly<{ code: "owner_unavailable" }>
  | Readonly<{ code: OwnerMailboxRefusal; retryAfterSeconds: number }>
  | Readonly<{ code: "world_command_failed" } & Partial<RuntimeFailureDetail>>;

/**
 * The owner could not be reached or failed in transport. The commit outcome is unknown: the caller
 * retries with the same accepted bytes, which returns the stored outcome if it committed.
 */
export class WorldOwnerUnavailableError extends Error {
  constructor() {
    super("world-command owner unavailable");
    this.name = "WorldOwnerUnavailableError";
  }
}

/** Calls an owner stub; a thrown transport failure (not a reply) means the owner was unavailable. */
export async function callWorldOwner<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await playWait("placeMs", call);
  } catch (error) {
    // The caller learns only that the owner was out of reach. Nothing else records why.
    consoleRuntimeLogger.log(
      runtimeLogRecord("error", "world_owner_failed", { failureClass: "owner_unavailable" }, error),
    );
    throw new WorldOwnerUnavailableError();
  }
}
export type WorldCommandRpcReply<T> = OwnerMetrics &
  (Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; failure: WorldCommandRpcFailure }>);

/**
 * A server failure's fixed-vocabulary detail, as its log record carries it: the class, a PostgreSQL
 * error's SQLSTATE, and the error's class name when it is one of `REPORTABLE_ERROR_NAMES`. Never a
 * message, stack, SQL, identifier or anything from input or configuration.
 */
export interface RuntimeFailureDetail {
  readonly failureClass: RuntimeFailureClass;
  readonly sqlState?: string;
  readonly errorName?: string;
}

/** The platform's own error class names; any other name (a project's, a library's) is withheld. */
const REPORTABLE_ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "AggregateError",
  "EvalError",
  "URIError",
  "AbortError",
  "TimeoutError",
]);

/**
 * An owner's server failure relayed through RPC. The owner that caught the cause logged it, so a
 * relay answers `world_command_failed` without logging again: one failure, one record. Only the
 * cause's fixed-vocabulary detail crosses, for the Worker's answered record and operator body.
 */
export class WorldOwnerFailedError extends Error {
  readonly failureClass: RuntimeFailureClass;
  constructor(readonly detail: RuntimeFailureDetail = { failureClass: "internal" }) {
    super("world owner failed");
    this.name = "WorldOwnerFailedError";
    this.failureClass = detail.failureClass;
  }
}

/**
 * A server failure's detail. A SQLSTATE comes only from an error the PostgreSQL server sent (it
 * carries a severity; a socket error's code has the same shape and is not one).
 */
export function runtimeFailureDetail(error: unknown): RuntimeFailureDetail {
  if (error instanceof WorldOwnerFailedError) return error.detail;
  const failureClass = runtimeFailureClass(error) ?? "internal";
  if (!(error instanceof Error)) return { failureClass };
  const { code, severity } = error as { code?: unknown; severity?: unknown };
  return {
    failureClass,
    ...(typeof severity === "string" && typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)
      ? { sqlState: code }
      : {}),
    ...(REPORTABLE_ERROR_NAMES.has(error.name) ? { errorName: error.name } : {}),
  };
}

/**
 * A runtime failure's class for logs, from typed errors and structured driver codes, never text.
 * Undefined for refusals that are not failures (authentication, authorization, decoding, routing).
 */
export function runtimeFailureClass(error: unknown): RuntimeFailureClass | undefined {
  if (error instanceof WorldOwnerFailedError) return error.failureClass;
  if (error instanceof RuntimeEpochConflictError) return "epoch_conflict";
  if (error instanceof WorldContinuationPendingError) return "continuation_pending";
  if (error instanceof WorldCatchingUpError) return "catching_up";
  if (error instanceof WorldOwnerUnavailableError) return "owner_unavailable";
  if (error instanceof OwnerMailboxError) return "owner_mailbox";
  return databaseFailureClass(error);
}

/**
 * The log IDs of an owner call: its scope, the trusted correlation and the command, where known.
 * A visitor's command (`visitor`) keeps its caller-made IDs only in the generated form.
 */
export function ownerLogIds(
  scope: RuntimeScope,
  context?: TrustedExecutionContext,
  commandId?: string,
  visitor = false,
): RuntimeLogIds {
  const ids: RuntimeLogIds = {
    ...scope,
    ...(context === undefined
      ? {}
      : { correlationId: context.correlationId, requestId: context.requestId }),
    ...(commandId === undefined ? {} : { commandId }),
  };
  return visitor ? visitorLogIds(ids) : ids;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/**
 * The fixed prefixes our own clients write before a command's UUID (`@clockgrove/client`'s
 * `visitorRequest` and world client, and shared play): `correlation-` on the correlation ID and
 * `action-` on the causal root action. Any other prefix is the caller's own text.
 */
const CLIENT_ID_PREFIXES = ["correlation-", "action-"] as const;

/** A caller-made ID in the form our clients generate: a bare UUID, or one after a fixed prefix. */
export function generatedId(id: string): boolean {
  const prefix = CLIENT_ID_PREFIXES.find((candidate) => id.startsWith(candidate));
  return UUID.test(prefix === undefined ? id : id.slice(prefix.length));
}

/**
 * A visitor command's log IDs less its caller-made command, correlation and request IDs not in
 * the generated form (issue 1889): every record is kept whether the command went ahead or not.
 */
export function visitorLogIds<
  T extends {
    commandId?: string | undefined;
    correlationId?: string | undefined;
    requestId?: string | undefined;
  },
>(ids: T): T {
  return Object.fromEntries(
    Object.entries(ids).filter(
      ([key, value]) => !CALLER_ID_KEYS.has(key) || typeof value !== "string" || generatedId(value),
    ),
  ) as T;
}
const CALLER_ID_KEYS: ReadonlySet<string> = new Set(["commandId", "correlationId", "requestId"]);

/**
 * RPC transports copy standard Error fields but not application exception types or their fences.
 * `operation` names each step as it starts (`at`); a server failure's record carries the last one.
 */
export async function worldCommandRpc<T>(
  logger: RuntimeLogger,
  ids: RuntimeLogIds,
  operation: (at: (site: RuntimeFailureSite) => void) => Promise<T>,
): Promise<WorldCommandRpcReply<T>> {
  let site: RuntimeFailureSite | undefined;
  try {
    return {
      ok: true,
      value: await operation((step) => {
        site = step;
      }),
    };
  } catch (error) {
    // Not an answer: whoever called is told where the route's owner is now, and asks there.
    if (error instanceof OwnerMovedError) throw error;
    if (error instanceof WorldModeRefusedError)
      return { ok: false, failure: { code: "world_mode_refused", state: error.state } };
    if (error instanceof AddressRefused)
      return { ok: false, failure: { code: "address_refused", reason: error.code } };
    if (error instanceof SpeechNeedsCheck)
      return { ok: false, failure: { code: "speech_needs_check", player: error.player } };
    if (error instanceof JournalRevisionConflictError)
      return {
        ok: false,
        failure: {
          code: "world_command_conflict",
          kind: error.kind,
          expected: error.expected,
          actual: error.actual,
        },
      };
    if (error instanceof PartitionStateIntegrityError)
      return { ok: false, failure: { code: "durable_state_corrupt", reason: error.reason } };
    if (error instanceof BranchRefusedError)
      return { ok: false, failure: { code: "branch_refused", reason: error.code } };
    // The receipt write found the caller between departure and arrival.
    if (
      error instanceof WorldCatchingUpError ||
      (error as { code?: unknown } | null)?.code === "CG043"
    )
      return { ok: false, failure: { code: "world_catching_up" } };
    if (error instanceof AuthorizationRefusedError)
      return { ok: false, failure: { code: "authorization_refused" } };
    if (error instanceof CommandIdempotencyInvariantError)
      return { ok: false, failure: { code: "command_id_reused", commandId: error.commandId } };
    if (error instanceof JournalRouteNotFoundError)
      return { ok: false, failure: { code: "route_not_found", route: error.route } };
    if (error instanceof WorldContinuationPendingError)
      return {
        ok: false,
        failure: {
          code: "continuation_pending",
          commandId: error.commandId,
          ...(error.openCommandId === undefined ? {} : { openCommandId: error.openCommandId }),
        },
      };
    if (error instanceof RuntimeEpochConflictError)
      return {
        ok: false,
        failure: {
          code: "stale_epoch",
          kind: error.kind,
          expected: error.expected,
          actual: error.actual,
        },
      };
    if (error instanceof RuntimeRouteNotFoundError)
      return { ok: false, failure: { code: "runtime_route_not_found" } };
    if (error instanceof StoredRejectionError)
      return { ok: false, failure: { code: "stored_rejection", value: error.value } };
    if (error instanceof WorldOwnerUnavailableError)
      return { ok: false, failure: { code: "owner_unavailable" } };
    if (error instanceof OwnerMailboxError)
      return {
        ok: false,
        failure: { code: error.code, retryAfterSeconds: error.retryAfterSeconds },
      };
    // Anything else is a server failure. Its cause is logged here and stays inside the owner.
    const detail = runtimeFailureDetail(error);
    if (!(error instanceof WorldOwnerFailedError))
      logger.log(
        runtimeLogRecord(
          "error",
          "world_owner_failed",
          { ...ids, failureClass: detail.failureClass, site },
          error,
        ),
      );
    return { ok: false, failure: { code: "world_command_failed", ...detail } };
  }
}

/** Detach provider ownership and restore project-owned error types before application handling. */
export function unwrapWorldCommandRpc<T>(reply: WorldCommandRpcReply<T>): T {
  includeOwnerMetrics(reply);
  try {
    if (reply.ok) return reply.value;
    const failure = reply.failure;
    switch (failure.code) {
      case "branch_refused":
        throw new BranchRefusedError(failure.reason);
      case "address_refused":
        throw new AddressRefused(failure.reason);
      case "speech_needs_check":
        throw new SpeechNeedsCheck(failure.player);
      case "world_command_conflict":
        throw new JournalRevisionConflictError(failure.kind, failure.expected, failure.actual);
      case "durable_state_corrupt":
        throw new PartitionStateIntegrityError(failure.reason);
      case "world_mode_refused":
        throw new WorldModeRefusedError(failure.state);
      case "world_catching_up":
        throw new WorldCatchingUpError();
      case "authorization_refused":
        throw new AuthorizationRefusedError("world owner authorization refused");
      case "command_id_reused":
        throw new CommandIdempotencyInvariantError(failure.commandId);
      case "route_not_found":
        throw new JournalRouteNotFoundError(failure.route);
      case "continuation_pending":
        throw new WorldContinuationPendingError(failure.commandId, failure.openCommandId);
      case "stale_epoch":
        throw new RuntimeEpochConflictError(failure.kind, failure.expected, failure.actual);
      case "runtime_route_not_found":
        throw new RuntimeRouteNotFoundError();
      case "stored_rejection":
        throw new StoredRejectionError(failure.value);
      case "owner_unavailable":
        throw new WorldOwnerUnavailableError();
      case "owner_mailbox_full":
      case "owner_mailbox_expired":
      case "owner_mailbox_timeout":
      case "place_overloaded":
        throw new OwnerMailboxError(failure.code, failure.retryAfterSeconds);
      case "world_command_failed":
        throw new WorldOwnerFailedError({
          failureClass: failure.failureClass ?? "internal",
          ...(failure.sqlState === undefined ? {} : { sqlState: failure.sqlState }),
          ...(failure.errorName === undefined ? {} : { errorName: failure.errorName }),
        });
    }
    throw new Error("unrecognized world owner reply");
  } finally {
    if (Symbol.dispose in reply) {
      const dispose = reply[Symbol.dispose];
      if (typeof dispose === "function") dispose.call(reply);
    }
  }
}
