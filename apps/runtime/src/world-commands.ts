import type { WorldKernel } from "@clockgrove/application";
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
  continueWorldCommand,
  decodeCanonicalNode,
  decodeClockCommand,
  decodeRuleControl,
  denyDecision,
  encodeCanonicalNode,
  executeEcologyControl,
  executeMediaWithdrawal,
  executeRuleCommand,
  executeWorldCommand,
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
  NO_METRICS,
  NO_PRIVACY_CEILING,
  PartitionStateIntegrityError,
  type PartitionStateIntegrityReason,
  perceptionPolicyOf,
  plainValue,
  publicVisitorInventory,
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
  VISITOR_ANSWER,
  VISITOR_REFEREE,
  type VisitorSurroundings,
  visitorCommandGrant,
  type WorldBehaviorPack,
  type WorldCommandResult,
  type WorldCommandValue,
  WorldContinuationPendingError,
  type WorldPerceptionPolicy,
  WorldTimeWorkPendingError,
  withBrought,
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
  type WorldModeState,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  CONTAINMENT_COMMAND_TYPES,
  MOVEMENT_COMMAND_TYPES,
  materialWorldEvent,
  PORTAL_COMMAND_TYPES,
  type RuleDefinition,
  SPATIAL_MAX_TIME,
  WORLD_COMMAND_DEFINITIONS,
  type WorldState,
} from "@clockgrove/domain";
import {
  burningSpaces,
  commonsVisitorMap,
  decideVisitorAction,
  emptyVisitorSenses,
  executeWorldKernel,
  type HeardSound,
  heardStandingSounds,
  indexVisitorMap,
  lookAsVisitor,
  sha256Hex,
  standingSoundHeard,
  usesVisitorSenses,
  type VisitorMap,
  visitorDark,
  worldContinuousAt,
} from "@clockgrove/kernel";
import {
  type ClockOwnerState,
  currentVisitorAnchor,
  currentVisitorSenses,
  currentVisitorView,
  databaseFailureClass,
  type HydratedWorldOwner,
  type PlaceActGroup,
  type PlaceActOptions,
  PlaceBatchStaleError,
  type PlaceClockFacts,
  type PlaceGlance,
  PlaceTimeStaleError,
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
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
  passedAtDesk,
  presentVisitors,
  replayVisitorRoute,
  withAtomicWorldCommands,
  withClientTransaction,
  worldMode,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { now } from "./clock.js";
import type { UtilityDriver } from "./decision-shadow.js";
import { runEcologyInterventionPass } from "./ecology-interventions.js";
import type { EcologyMeasurementWindow } from "./ecology-measurements.js";
import type { KeptLooks } from "./kept-looks.js";
import { OwnerMailboxError, type OwnerMailboxRefusal } from "./mailbox.js";
import { StoredRejectionError } from "./owners.js";
import type { PersonalDetailsSpace } from "./personal-details.js";
import {
  isPurchaseCommandId,
  mayHoldPurchaseGrant,
  PURCHASE_COMMAND_TYPES,
  PURCHASE_GRANT,
} from "./purchases.js";
import { recordCommittedRuleFirings } from "./rule-firings.js";
import { seesVisitorsAt } from "./scene-perceptions.js";
import { authoredSensitiveValues } from "./sensitive-text.js";
import {
  RuntimeEpochConflictError,
  type RuntimeEpochs,
  RuntimeRouteNotFoundError,
  type RuntimeScope,
} from "./types.js";
import type { SpaceAdmissionGrant } from "./usage-admission.js";
import { readVisitorLeft } from "./visitor-left.js";
import { readVisitorPlot, type VisitorPlotQuery } from "./visitor-plot.js";
import { dispatchVisitorReferee, type refereeModel } from "./visitor-referee.js";
import { installedVisitors, VISITOR_DENIED, visitorPlaces, visitorPolicyOf } from "./visitors.js";

export type VisitorLook = ReturnType<typeof lookAsVisitor> & {
  readonly inventory?: readonly string[];
  readonly sounds?: readonly string[];
  /** Each of `sounds` by its description, never its id, with the exit a distant one comes through. */
  readonly heard?: readonly HeardSound[];
  /** Each change names its sound, and the exit it was heard through, as `heard` does. */
  readonly soundChanges?: readonly (Awaited<
    ReturnType<typeof currentVisitorSenses>
  >["soundChanges"][number] & { readonly sound?: string; readonly exit?: string })[];
  /** For a guest looker who can see: the other visitors here, guests and signed-in alike. */
  readonly people?: readonly ReturnType<typeof publicVisitor>[];
  /** For a guest looker who can see: the characters here it can talk with (`GUEST_TALK_ROUTE`). */
  readonly residents?: readonly { readonly id: string; readonly name: string }[];
  /** For a guest looker: the exits a move through would be accepted now, in exit order. */
  readonly enterable?: readonly string[];
  /** The looker was invited only to watch: no act is open to them. */
  readonly watching?: true;
  /** In a world with commons: the objects visitors made in this space, by id. */
  readonly made?: readonly { id: string; name: string; description: string }[];
  /** In a world with commons: the open proposals, town-wide, with the ids a vote names. */
  readonly proposals?: readonly {
    id: string;
    settingId: string;
    optionId: string;
    yes: number;
    no: number;
  }[];
};

export interface WorldCommandInput {
  /** Set only by the paired preview runner, never accepted by the public command decoder. */
  readonly previewStep?: import("@clockgrove/application").PreviewRunFence;
  /** Set by the captured observation workflow; the public transport decoder excludes it. */
  readonly capturedWeather?: true;
  readonly requireVisitorIdentity?: true;
  readonly effect?: SceneCueKind;
  /** Verified credential client; set only by the trusted MCP composition, never the HTTP decoder. */
  readonly mcpClientId?: string;
  /**
   * The room an act chosen from a player's own words belongs to, set only by the worker that plays
   * it: the owner refuses the act, under its lock, once they stand in another.
   */
  readonly visitorSpaceId?: SpaceId;
  /** The invitations such an act rewrites, refused in the same way once they have changed. */
  readonly visitorInvited?: ListedInvitations;
  readonly clockCommand?: ClockCommand;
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
  if (isRuleControlCommand(command.type)) decodeRuleControl(command.type, command.payload);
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
    command.type === "trade.accept" ||
    command.type === "trade.withdraw"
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

/** What a `prepareBuilt` caller asks for beyond the server-chosen fields. */
export interface PrepareBuiltOptions {
  readonly correlationId?: import("@clockgrove/contracts").CorrelationId;
  /** Read the space's revision for a first attempt (one more transaction; purchases only). */
  readonly revision?: true;
  /**
   * Match a prior attempt by its content, not by the principal that sent it: a prior attempt is
   * rebuilt and compared under its own sealing principal, so a second holder's same request
   * replays it rather than reusing its command ID (purchases).
   */
  readonly priorPrincipal?: true;
  /** The caller's external identity: with it, `standing` carries the caller's stamp (issue 1970). */
  readonly externalIdentityId?: string;
}

/** An attempt in words alone, which may become any act; one that names a thing is a strike. */
function namesNothing(payload: unknown) {
  return (
    typeof payload === "object" &&
    payload !== null &&
    !("toolId" in payload) &&
    !("targetId" in payload)
  );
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
    (value.found !== undefined ||
      value.soundChanges !== undefined ||
      value.sounds !== undefined ||
      // What a player's own words became is theirs until the act itself is seen.
      value.chosen !== undefined)
  );
}

/** Whether a command changed the clock; a visitor's act does only where time moves with play. */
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
  readonly tenantMember: boolean;
  readonly ready: boolean;
  readonly input?: WorldCommandInput;
  readonly stored?: WorldCommandResult;
  readonly storedPersonaId?: WorldPersonaId;
  /** The space's mode, read for a command not yet decided (0085). */
  readonly mode?: WorldModeState;
  /** The caller's membership stamp, read with its tenant membership (issue 1970). */
  readonly standing?: string;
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

/** Receipt identity includes authenticated principal and epoch preconditions, independently of grants. */
export function worldCommandBytes(input: WorldCommandInput, principalId: string): Uint8Array {
  return canonicalBytes({
    schemaVersion: 1,
    scope: input.scope,
    epochs: input.epochs,
    command: input.command,
    ...(input.effect === undefined ? {} : { effect: input.effect }),
    principalId,
    ...(input.mcpClientId === undefined ? {} : { mcpClientId: input.mcpClientId }),
    ...(input.capturedWeather === true ? { capturedWeather: true } : {}),
    ...(input.previewStep ? { previewStep: input.previewStep } : {}),
  });
}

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

const GUEST_PERSONA = /^persona-guest-([0-9a-f]{6})/u;

/**
 * A caller `admit_world_guest` admitted: a guest of the world's shared space, by the authenticated
 * `world-guest` role of its membership, never by its persona's name.
 */
export function isWorldGuest(context: Pick<TrustedExecutionContext, "roles">) {
  return context.roles.map(String).includes("world-guest");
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
  "policy" | "horizon" | "nextDueAt" | "continuation" | "simulationTime" | "previewStopped"
>;

export interface AlarmPlan {
  readonly policyVersion: bigint;
  readonly nextAlarmAt: number | null;
  readonly previewStopped?: true;
  /** Set where time moves with play. */
  readonly played?: true;
}

/** When the native alarm fires next, from the clock facts and the wall time. */
function alarmPlanOf(owner: AlarmFacts, wallTime: bigint): AlarmPlan {
  const { policy, horizon, nextDueAt } = owner;
  const clock = {
    policyVersion: policy.version,
    ...(policy.time === "play" && { played: true as const }),
  };
  if (!policy.running || (!owner.continuation && nextDueAt === null))
    return { ...clock, nextAlarmAt: null };
  // A running preview with pending work rechecks the recorded stop once per minute.
  // Keeping this wake allows a later world-wide resume to restart every such partition.
  if (owner.previewStopped)
    return {
      ...clock,
      nextAlarmAt: now() + 60_000,
      previewStopped: true as const,
    };
  const earned = clockEarnedSimulationTime(policy, wallTime);
  // Where time moves with play, only what the last act left to live through is ever due.
  if (policy.time === "play" && !owner.continuation && (nextDueAt ?? earned) > earned)
    return { ...clock, nextAlarmAt: null };
  const immediate =
    owner.continuation ||
    (nextDueAt !== null && nextDueAt <= horizon) ||
    (nextDueAt !== null && nextDueAt <= earned && earned > horizon);
  const nextDue = nextDueAt ?? owner.simulationTime;
  const deficit = nextDue > earned ? nextDue - earned : 0n;
  const speed = BigInt(policy.simulationMillisecondsPerWallMillisecond);
  const delay = immediate ? 0n : (deficit + speed - 1n) / speed;
  // Date's maximum timestamp is also within the integer-safe range used by native alarms.
  const deadline = BigInt(now()) + delay;
  return {
    ...clock,
    nextAlarmAt: Number(deadline < 8_640_000_000_000_000n ? deadline : 8_640_000_000_000_000n),
  };
}

export function publicVisitor(personaId: string) {
  const guest = GUEST_PERSONA.exec(personaId)?.[1];
  return { id: personaId, name: guest ? `Guest ${guest}` : "A visitor", kind: "visitor" } as const;
}

/** A sound change as the journal recorded it: which sound, where it was heard and from which exit. */
type HeardChange = {
  readonly soundId: string;
  readonly spaceId: SpaceId;
  readonly exit: string | undefined;
};

/**
 * What a visitor hears where they are, and each change they heard, by the sound's description. A
 * change keeps the exit it was heard through then, wherever its source is now.
 */
function heardIn(
  policy: Parameters<typeof heardStandingSounds>[0],
  spaceId: SpaceId,
  state: WorldState,
  history: Awaited<ReturnType<typeof currentVisitorSenses>>,
  changed: ReadonlyMap<string, HeardChange>,
) {
  const heard = heardStandingSounds(
    policy,
    spaceId,
    new Set(burningSpaces(state, history.senses)),
    state,
  );
  const declared = new Map(policy.standingSounds?.map((sound) => [sound.id, sound]));
  return {
    sounds: heard.map(({ text }) => text),
    heard,
    soundChanges: history.soundChanges.map((change) => {
      const hearing = changed.get(change.eventId);
      if (hearing === undefined) return change;
      const { soundId, spaceId: at } = hearing;
      const source = declared.get(soundId);
      const sound = source?.description;
      // A hearing journaled before its exit was recorded: a sound of a place is still where it was,
      // but where a thing's sound came from then is not known.
      const exit =
        hearing.exit ??
        (source?.entityId === undefined
          ? standingSoundHeard(policy, soundId, at, state)?.exit
          : undefined);
      return {
        ...change,
        ...(sound === undefined ? {} : { sound }),
        ...(exit === undefined ? {} : { exit }),
      };
    }),
  };
}

/** The pack's map as this persona sees it, with what they know. */
function sightOf(
  installed: InstalledVisitorPolicy["policy"],
  { commons, simulationTime }: WorldState,
  {
    anchor,
    history,
    changed,
  }: {
    readonly anchor: SpaceId | null;
    readonly history: Awaited<ReturnType<typeof currentVisitorSenses>> | undefined;
    readonly changed: ReadonlyMap<string, HeardChange>;
  },
  personaId: WorldPersonaId,
  brought: Parameters<typeof withBrought>[1],
) {
  // Built rooms, their exits and closures, as this persona's moves read them.
  // Brought things are seen like any other thing in the room or the visitor's hands.
  const policy = commonsVisitorMap(
    withBrought(installed, brought),
    commons,
    personaId,
    simulationTime,
    anchor ?? undefined,
  );
  const observer = { personaId, senses: history?.senses ?? emptyVisitorSenses };
  return { policy, anchor, observer, history, changed };
}

export class PostgreSqlCommandOwner {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly metrics: RuntimeMetrics = NO_METRICS,
    private readonly notifier?: JournalPostCommitNotifier,
    readonly reader = new PostgreSqlWorldOwnerReader(client),
    private readonly model?: ReturnType<typeof refereeModel>,
    private readonly utility?: UtilityDriver,
  ) {}
  /** A carrying world's visitors, with the pack's plain facts their bodies and things are weighed by. */
  private async carryingVisitors(
    authorization: Parameters<PostgreSqlWorldOwnerReader["installedFacts"]>[0],
    scope: Parameters<PostgreSqlWorldOwnerReader["installedFacts"]>[1],
    resources: Parameters<typeof installedVisitors>[0],
  ) {
    const installed = installedVisitors(resources);
    if (!installed.policy.carrying) return installed;
    const facts = await this.reader.installedFacts(authorization, scope, resources);
    if (!facts.length) return installed;
    indexVisitorMap({ ...installed.policy, facts });
    return { ...installed, facts };
  }
  private async visitorRead(scope: RuntimeScope, context: TrustedExecutionContext) {
    const watching = isWorldWatcher(context);
    assertWorldCommandContext(context, scope, watching ? "runtime:world-observe" : undefined);
    const { worldMembershipId, personaId } = context;
    if (!worldMembershipId || !personaId) throw new AuthorizationRefusedError(VISITOR_DENIED);
    const authorization = worldAuthorization(context);
    const state = await this.reader.hydrate(authorization, scope);
    const resources = await this.reader.installedResources(authorization, scope, "policies");
    const installed = installedVisitors(resources);
    if (installed.contentHash !== state.packContentHash)
      throw new AuthorizationRefusedError(VISITOR_DENIED);
    return {
      authorization,
      state,
      installed,
      resources,
      visitor: { ...scope, partitionId: state.partitionId, worldMembershipId, personaId, watching },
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

  async visitorContext(scope: RuntimeScope, context: TrustedExecutionContext) {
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
    const route = await this.reader.route(authorization, scope);
    const revision = await this.reader.revision(authorization, scope);
    return {
      version: 1,
      ...scope,
      worldMembershipId,
      personaId,
      routingEpoch: route.routingEpoch.toString(),
      authorityEpoch: route.routingEpoch.toString(),
      partitionRevision: revision.toString(),
    };
  }

  async visitorMap(scope: RuntimeScope, context: TrustedExecutionContext) {
    const { authorization, state, installed, visitor } = await this.visitorRead(scope, context);
    const route = await replayVisitorRoute(
      this.client,
      authorization,
      visitor,
      state.coveredHeadSequence,
    );
    const { commons, simulationTime } = state.document.state;
    const policy = commonsVisitorMap(installed.policy, commons, visitor.personaId, simulationTime);
    const history = policy.spaces.some((room) => room.dark && route.has(room.id))
      ? await currentVisitorSenses(this.client, authorization, visitor, state.coveredHeadSequence)
      : undefined;
    const places = visitorPlaces(policy, route, (spaceId) =>
      visitorDark(policy, spaceId, state.document.state, history?.senses),
    );
    return { version: 1, ...scope, places };
  }

  /** The open plot a visitor holds or helps on, and its away report (`shared_plot`). */
  async visitorPlot(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    query: VisitorPlotQuery,
  ) {
    const read = await this.visitorRead(scope, context);
    const { authorization, state, installed, resources, visitor } = read;
    return readVisitorPlot(
      this.client,
      {
        authorization,
        scope: { ...scope, partitionId: state.partitionId },
        head: state.coveredHeadSequence,
        state: state.document.state,
        resources,
        installed,
        personaId: visitor.personaId,
        sight: await this.visitorSight(read),
        personaName: (id) => publicVisitor(id).name,
      },
      query,
    );
  }

  /** Who left the photo, recording or film a visitor names, and when (`shared_who_left`). */
  async visitorLeft(scope: RuntimeScope, context: TrustedExecutionContext, target: string) {
    const read = await this.visitorRead(scope, context);
    const { authorization, state, resources, visitor } = read;
    return readVisitorLeft(
      this.client,
      {
        authorization,
        visitor,
        head: state.coveredHeadSequence,
        state: state.document.state,
        resources,
        personaId: visitor.personaId,
        sight: await this.visitorSight(read),
        person: publicVisitor,
      },
      target,
    );
  }

  /** With `kept`, the space owner's memory, a look reads the things in view rather than every row. */
  async look(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    kept?: KeptLooks,
  ): Promise<VisitorLook> {
    const glanced = kept && (await this.glancedLook(scope, context, kept));
    if (glanced) return this.projectLook(glanced.read, context, glanced.sight);
    const read = await this.visitorRead(scope, context);
    const sight = await this.visitorSight(read);
    // A visitor who has not joined read no possessions, so theirs is no place to keep.
    if (sight.anchor !== null) kept?.looked(scope, read.state, sight);
    return this.projectLook(read, context, sight);
  }

  /**
   * What a look reads, from the place its owner keeps: who may look, where they are and what they
   * know come from PostgreSQL, through the head the place stands at. Acts the place shows but has not
   * written are waited for, so nobody is shown what could still fail. `undefined` when the memory does
   * not hold the committed place: the look then reads it whole.
   */
  private async glancedLook(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
    kept: KeptLooks,
  ) {
    const watching = isWorldWatcher(context);
    assertWorldCommandContext(context, scope, watching ? "runtime:world-observe" : undefined);
    const { worldMembershipId, personaId } = context;
    if (!worldMembershipId || !personaId) throw new AuthorizationRefusedError(VISITOR_DENIED);
    const authorization = worldAuthorization(context);
    const head = await this.reader.head(authorization, scope);
    if (head === undefined) return undefined;
    const { installed, resources, named } = await kept.pack(head.packContentHash, () =>
      this.reader.installedResources(authorization, scope, "policies"),
    );
    const { partitionId } = head;
    const visitor = { ...scope, partitionId, worldMembershipId, personaId, watching };
    const at = (through: bigint) =>
      this.visitorStanding(authorization, visitor, installed.policy, through);
    let through = head.headSequence;
    let standing = await at(through);
    // Again only when the visitor moved, or a flame changed, while the look was being read.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { anchor, burning } = standing;
      const glance = kept.glance(scope, personaId, {
        spaces: anchor === null ? [] : [anchor],
        referenced: [...named, ...burning],
      });
      if (
        glance === undefined ||
        glance.packContentHash !== installed.contentHash ||
        glance.headSequence < through ||
        (glance.headSequence === head.headSequence && glance.revision !== head.revision)
      )
        return undefined;
      // Asked even of a glance at PostgreSQL's own head: another writer's act may have taken the
      // sequence and revision an act in memory expected, whose write will then fail.
      if (!(await kept.committed(glance))) return undefined;
      if (glance.headSequence > through) {
        through = glance.headSequence;
        standing = await at(through);
        if (standing.anchor !== anchor || standing.burning.join("\n") !== burning.join("\n"))
          continue;
      }
      const { state, possessions, brought } = glance;
      return {
        read: {
          authorization,
          state: { document: { state }, coveredHeadSequence: through },
          resources,
          visitor,
          watching,
        },
        sight: {
          ...sightOf(installed.policy, state, standing, personaId, brought),
          possessions,
          brought,
        },
      };
    }
    return undefined;
  }

  /** Where the visitor is and what they have sensed, through one head. */
  private async visitorStanding(
    authorization: ReturnType<typeof worldAuthorization>,
    visitor: Parameters<typeof currentVisitorAnchor>[2],
    policy: InstalledVisitorPolicy["policy"],
    through: bigint,
    anchored?: SpaceId | null,
  ) {
    const joined =
      anchored === undefined
        ? await currentVisitorAnchor(this.client, authorization, visitor, through)
        : anchored;
    // A watcher never joins: they stand where the pack lets visitors in, in the light others make.
    const anchor = joined ?? (visitor.watching ? watcherPlace(policy) : null);
    const changed = new Map<string, HeardChange>();
    const history =
      anchor !== null && usesVisitorSenses(policy)
        ? await currentVisitorSenses(
            this.client,
            authorization,
            visitor,
            through,
            undefined,
            (_sequence, _time, { eventId }, spaceId, soundId, exit) =>
              changed.set(eventId, { soundId, spaceId, exit }),
          )
        : undefined;
    return { anchor, history, changed, burning: history?.senses.burning ?? [] };
  }

  /**
   * What a player's words may name that the locked state does not say: whom their look shows, and
   * what they passed at the desk. The act chosen is judged again when it is played.
   */
  private async surroundings(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<VisitorSurroundings> {
    const look = await this.look(scope, context);
    const { people = [], residents = [] } = look.ok ? look : {};
    return {
      people: people.map(({ id, name }) => ({ id, name })),
      residents,
      passed: await passedAtDesk(this.client, worldAuthorization(context), scope),
    };
  }

  /** Keep the scene feed and the visitor's view on the same partition head. */
  async lookWithState(
    scope: RuntimeScope,
    context: TrustedExecutionContext,
  ): Promise<{ look: VisitorLook; stored: HydratedWorldOwner }> {
    const read = await this.visitorRead(scope, context);
    const look = await this.projectLook(read, context, await this.visitorSight(read));
    return { look, stored: read.state };
  }

  /** Where the visitor is, what they hold and what they have found, at the read's partition head. */
  private async visitorSight(read: Awaited<ReturnType<PostgreSqlCommandOwner["visitorRead"]>>) {
    const { authorization, state, installed, visitor } = read;
    const { anchor, possessions, brought } = await currentVisitorView(
      this.client,
      authorization,
      visitor,
      state.coveredHeadSequence,
    );
    const standing = await this.visitorStanding(
      authorization,
      visitor,
      installed.policy,
      state.coveredHeadSequence,
      anchor,
    );
    return {
      ...sightOf(installed.policy, state.document.state, standing, visitor.personaId, brought),
      possessions,
      brought,
    };
  }

  private async projectLook(
    read: Pick<
      Awaited<ReturnType<PostgreSqlCommandOwner["visitorRead"]>>,
      "authorization" | "resources" | "visitor" | "watching"
    > & {
      readonly state: {
        readonly document: { readonly state: WorldState };
        readonly coveredHeadSequence: bigint;
      };
    },
    context: TrustedExecutionContext,
    sight: ReturnType<typeof sightOf> & Pick<PlaceGlance, "possessions">,
  ): Promise<VisitorLook> {
    const { authorization, state, resources, visitor } = read;
    const { personaId } = visitor;
    const guest = isWorldGuest(context);
    const { commons } = state.document.state;
    const { policy, anchor, possessions, observer, history, changed } = sight;
    const view = lookAsVisitor(policy, anchor, state.document.state, possessions, observer);
    if (!view.ok) return view;
    // Only a shared guest's look lists who is here: a signed-in visitor's look keeps its
    // existing shape and never names another visitor's persona. The guest sees them only as a
    // scene observer would: not in the dark, and with the perception policy's full sight.
    const people =
      !guest ||
      visitorDark(policy, view.spaceId, state.document.state, observer.senses) ||
      !seesVisitorsAt(state.document.state, resources, view.spaceId, personaId)
        ? []
        : await presentVisitors(
            this.client,
            authorization,
            visitor,
            state.coveredHeadSequence,
            view.spaceId,
          );
    // The listed characters that converse in their own voice, as `addressed` admits them to a talk.
    const residents = guest
      ? view.entities
          .filter(({ id }) => {
            const actor = state.document.state.entities.find(
              (entity) => String(entity.objectId) === id,
            );
            return (
              (actor?.conversationMode === "interpreted" ||
                actor?.conversationMode === "cognitive") &&
              (!actor.lifecycle || actor.lifecycle.status === "active")
            );
          })
          .map(({ id, name }) => ({ id, name }))
      : [];
    // Darkness hides destinations, but a lit or remembered passage may still be usable.
    const enterable = guest
      ? (policy.spaces.find(({ id }) => id === view.spaceId)?.exits ?? [])
          .filter(
            ({ name }) =>
              !read.watching &&
              decideVisitorAction(
                policy,
                view.spaceId,
                { kind: "move", exit: name },
                { ...observer, state: state.document.state },
              ).ok,
          )
          .map(({ name }) => name)
      : undefined;
    // Made objects are local things: the dark hides them as it hides the room's entities.
    const made =
      policy.commons && !visitorDark(policy, view.spaceId, state.document.state, observer.senses)
        ? (commons?.objects ?? [])
            .filter(({ spaceId }) => spaceId === view.spaceId)
            .map(({ objectId, name, description }) => ({ id: objectId, name, description }))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        : [];
    // Proposals are the town's business, open to every resident wherever they stand.
    const proposals = policy.commons
      ? (commons?.proposals ?? []).map(({ proposalId, settingId, optionId, yes, no }) => ({
          id: proposalId,
          settingId,
          optionId,
          yes: yes.length,
          no: no.length,
        }))
      : [];
    return {
      ...view,
      ...(people.length > 0 && { people: people.map(publicVisitor) }),
      ...(residents.length > 0 && { residents }),
      ...(enterable && { enterable }),
      ...(read.watching && { watching: true as const }),
      ...(made.length > 0 && { made }),
      ...(proposals.length > 0 && { proposals }),
      ...(policy.mobility && {
        inventory: publicVisitorInventory(
          policy,
          { state: state.document.state, possessions },
          view.spaceId,
          observer,
        ),
      }),
      ...(history && heardIn(policy, view.spaceId, state.document.state, history, changed)),
    };
  }

  async stored(input: WorldCommandInput, principalId: import("@clockgrove/contracts").PrincipalId) {
    return (await this.storedWithAttribution(input, principalId))?.result;
  }
  private async storedWithAttribution(
    input: WorldCommandInput,
    principalId: import("@clockgrove/contracts").PrincipalId,
    correlationId = input.command.context.correlationId,
  ) {
    const principal = principalId;
    const stored = await new PostgreSqlJournal(this.client).storedOutcome<WorldCommandValue>(
      {
        tenantId: input.scope.tenantId,
        principalId: principal,
        correlationId,
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      input.command.commandId,
      worldCommandBytes(input, principal),
    );
    if (stored === undefined) return undefined;
    const result: WorldCommandResult = {
      commandId: input.command.commandId,
      outcome: stored.status,
      value: restoreWorldCommandValue(stored.result.value),
      events: stored.result.events,
    };
    if (privateVisitorReceipt(result) && stored.attribution)
      privateRecipients.set(result, stored.attribution);
    return { result, personaId: stored.attribution?.personaId };
  }
  /**
   * Prepares a command the server builds (an Influence intent, issue 811) in this one connection:
   * membership, then either the prior attempt's server-chosen fields or the space's epochs, then
   * the stored receipt or readiness. A retry of the same intent rebuilds the same accepted bytes,
   * so it replays; different bytes under the same command ID are a reuse.
   */
  async prepareBuilt(
    scope: RuntimeScope,
    principalId: import("@clockgrove/contracts").PrincipalId,
    commandId: CommandId,
    build: (fields: PreparedCommandFields) => WorldCommandInput,
    options: PrepareBuiltOptions = {},
  ): Promise<PreparedBuiltCommand> {
    const authorization = {
      tenantId: scope.tenantId,
      principalId,
      ...(options.correlationId === undefined ? {} : { correlationId: options.correlationId }),
      privacyCeiling: NO_PRIVACY_CEILING,
    };
    const { tenantMember, standing: stamp } = await this.reader.callerStanding(
      authorization,
      scope,
      options.externalIdentityId,
    );
    if (!tenantMember) return { tenantMember: false, ready: false };
    const standing = stamp === undefined ? {} : { standing: stamp };
    const prior = await new PostgreSqlJournal(this.client).storedCommandBytes(
      authorization,
      commandId,
    );
    if (prior !== undefined) {
      const { principalId: sealedBy, ...fields } = builtFieldsOf(prior, commandId);
      const sealer = options.priorPrincipal === true ? (sealedBy ?? principalId) : principalId;
      const input = build(
        options.priorPrincipal === true ? { ...fields, principalId: sealer } : fields,
      );
      const bytes = worldCommandBytes(input, sealer);
      if (bytes.length !== prior.length || bytes.some((octet, index) => octet !== prior[index]))
        throw new CommandIdempotencyInvariantError(commandId);
      const stored = await this.storedWithAttribution(input, sealer, options.correlationId);
      if (stored !== undefined) {
        const { personaId, result } = stored;
        return {
          tenantMember: true,
          ready: true,
          input,
          stored: result,
          ...standing,
          ...(personaId === undefined ? {} : { storedPersonaId: personaId }),
        };
      }
      return {
        tenantMember: true,
        ready: await this.reader.isReady(authorization, scope),
        input,
        mode: await this.mode(scope, authorization),
        ...standing,
      };
    }
    const route = await this.reader.route(authorization, scope);
    const input = build({
      epochs: { routingEpoch: route.routingEpoch, authorityEpoch: route.routingEpoch },
      ...(options.revision === true
        ? { expectedRevision: await this.reader.revision(authorization, scope) }
        : {}),
    });
    return {
      tenantMember: true,
      ready: await this.reader.isReady(authorization, scope),
      input,
      mode: await this.mode(scope, authorization),
      ...standing,
    };
  }
  /** The space's mode (0085): a `read_only` or `paused` space takes no command but the clock's. */
  mode(scope: RuntimeScope, authorization?: RuntimeAuthorizationContext): Promise<WorldModeState> {
    return authorization === undefined
      ? worldMode(this.client, scope)
      : withClientTransaction(this.client, { authorization }, () => worldMode(this.client, scope));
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
          spaceId: input.scope.spaceId,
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
  ): Promise<WorldCommandResult> {
    // Work that writes outside a batch runs once every queued act is written, and the place's
    // memory is read afresh after it.
    if (input.previewStep) {
      const preview = () => this.submitAt(input, context, trustedWallTime, ownerGeneration);
      return place ? place.journal.exclusive(preview) : preview();
    }
    // A clock or rule control needs no catch-up before it, and goes into the next batch.
    if (
      input.clockCommand !== undefined ||
      isClockCommand(input.command.type) ||
      isRuleControlCommand(input.command.type)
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
    return this.withEarnedClock(
      input.scope,
      trustedWallTime,
      ownerGeneration,
      context.correlationId,
      place,
      (run, place) =>
        this.submitAt(
          input,
          context,
          trustedWallTime,
          ownerGeneration,
          run,
          undefined,
          undefined,
          undefined,
          place,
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
    const budget = { ...newCatchUpBudget(place?.journal.staleBatches), between };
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
          if (place && !alone)
            run = await this.earnedInPlace(place, scope, wallTime, budget, group);
          run ??= await apart(() => {
            // The writes before this are done, and steps still held were dropped.
            if (place) this.movedOn(place, budget, group, alone);
            return this.catchUpToEarned(scope, wallTime(), ownerGeneration, budget, correlationId);
          });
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
        "preview-boundary:" + sha256Hex(canonicalBytes(input.command.commandId)) + ":%",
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
  private async submitAt(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    trustedWallTime: () => bigint,
    ownerGeneration: bigint | undefined,
    run?: ClockRun,
    kernel?: WorldKernel,
    previewPrefix?: readonly unknown[],
    previewRoots?: readonly CommandId[],
    place?: OwnedPlace,
  ): Promise<WorldCommandResult> {
    assertWorldCommandContext(context, input.scope, worldCommandGrant(input));
    const authorization = worldAuthorization(context);
    // Read under the caller's row security, so remembered per caller, beside the place's memory.
    const route = () => this.reader.route(authorization, input.scope);
    const canonical = await (place?.journal.remember(
      `route:${input.scope.spaceId}:${authorization.principalId}`,
      route,
    ) ?? route());
    const visitors = async () =>
      this.carryingVisitors(
        authorization,
        input.scope,
        await this.reader.installedResources(authorization, input.scope, ["policies", "spaces"]),
      );
    const previewHead = previewPrefix
      ? await this.reader.clockOwner(input.scope, ownerGeneration, undefined, context.correlationId)
      : undefined;
    const command: CommandEnvelope<string, unknown> = {
      ...input.command,
      ...(previewHead ? { expected: { partitionRevision: previewHead.revision } } : {}),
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
    const words =
      command.type === VISITOR_REFEREE && this.model?.words && namesNothing(command.payload)
        ? {
            alias: this.model.words.alias,
            around: await this.surroundings(input.scope, context),
          }
        : undefined;
    return executeWorldCommand(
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
        ...(input.visitorSpaceId && { visitorSpaceId: input.visitorSpaceId }),
        ...(input.visitorInvited && { visitorInvited: input.visitorInvited }),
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
        journal: place
          ? place.journal.forAct(
              {
                fence: input.epochs,
                ...(this.notifier === undefined ? {} : { notifier: this.notifier }),
                ...(place.stepped === undefined ? {} : { stepped: place.stepped }),
                ...(place.meter === undefined ? {} : { meter: place.meter }),
                ...place.turn,
              },
              run?.policyVersion,
            )
          : new PostgreSqlWorldCommandJournal(
              this.client,
              this.notifier,
              {},
              undefined,
              input.epochs,
              run?.policyVersion,
              ownerGeneration,
              this.metrics,
            ),
        ...this.behaviorPorts(authorization, input.scope, place?.journal),
        ...(command.type === "visitor.referee" &&
        this.model &&
        context.worldMembershipId &&
        context.personaId
          ? {
              referee: {
                alias: this.model.alias.alias,
                ...(words && { words }),
                dispatch: (prepared, anchor) =>
                  dispatchVisitorReferee(
                    this.client,
                    authorization,
                    {
                      ...input.scope,
                      anchor,
                      partitionId: canonical.partitionId,
                      worldMembershipId: context.worldMembershipId!,
                      personaId: context.personaId!,
                    },
                    prepared,
                    this.model,
                  ),
              },
            }
          : {}),
        ...(isVisitorCommand(command.type)
          ? {
              visitors: await (place?.journal.remember(
                `visitors:${input.scope.worldId}:${authorization.principalId}`,
                visitors,
              ) ?? visitors()),
            }
          : {}),
        ...(kernel ? { kernel } : {}),
      },
      { capturedWeather: input.capturedWeather === true },
    );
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
   * is stepped into the memory and queued for the next batch, and the act that found it due steps
   * on top of it, without waiting for its write. If that write fails, the act's write fails with it,
   * and `withEarnedClock` steps both again.
   * A refusal does wait: it is an answer, so the steps it stands on are written first, and if the
   * place had moved on without this memory the act decides again (`movedOn`).
   * `undefined` once the memory cannot say (a step ran alone and the memory was thrown away), so the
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
      if (run !== undefined) return run;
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
    /** The client act that found this step due steps after it, so one batch carries both. */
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
            stepped: (ms) => {
              stepMs = ms;
              stepped.resolve();
            },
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
   * never changes the policy; `complete` is false when the step bound stopped it short of the target.
   * It moves this one space's partition only. `onStep` gets each committed step's results as it
   * commits, as the alarm's activation hands each step to the scene fanout.
   */
  async advanceBy(
    scope: RuntimeScope,
    target: ClockAdvanceTarget,
    ownerGeneration?: bigint,
    onStep?: (commands: readonly WorldCommandResult[]) => void,
  ) {
    let owner = await this.reader.clockOwner(scope, ownerGeneration);
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    if (owner.policy.time === "play")
      throw new AuthorizationRefusedError("time here moves only with what the player does");
    const sum = "throughMs" in target ? target.throughMs : owner.simulationTime + target.spanMs;
    const through = sum < SPATIAL_MAX_TIME ? sum : SPATIAL_MAX_TIME;
    const commands: WorldCommandResult[] = [];
    for (let steps = 0; steps < LOCAL_ADVANCE_MAX_COMMANDS; steps++) {
      const current: ClockOwnerState = owner;
      if (current.previewStopped) throw new BranchRefusedError("branch_stopped");
      const due =
        current.continuation || (current.nextDueAt !== null && current.nextDueAt <= through);
      if (!due && current.simulationTime >= through) break;
      let stop = false;
      try {
        const result = due
          ? await this.dueWorkStep(current, scope, ownerGeneration, nextThrough(current))
          : await this.dueWorkStep(current, scope, ownerGeneration, through, true);
        commands.push(...result.commands);
        onStep?.(result.commands);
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
      const next = await this.reader.clockOwner(scope, ownerGeneration);
      if (next === undefined) throw new AuthorizationRefusedError("ready clock scope required");
      owner = next;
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
   * Lives through the time a player's act took, where time moves with play: the due work a town's
   * alarm would run, one deadline per transaction, then the last stretch to where the act took the
   * clock. It stops after each step whose events a rule may answer, so the caller lets the rules
   * settle first, as they do in a town between one deadline and the next.
   */
  async livePlayed(
    scope: RuntimeScope,
    ownerGeneration: bigint,
    /** `given`: the partition head whose rules have had their second pass; time goes on past it. */
    rules: { readonly executionEnabled: boolean; readonly given: bigint | undefined },
    onStep: (commands: readonly WorldCommandResult[]) => void,
  ): Promise<{ readonly owner: ClockOwnerState; readonly lived: boolean }> {
    const read = async () => {
      const owner = await this.reader.clockOwner(scope, ownerGeneration, rules);
      if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
      return owner;
    };
    let owner = await read();
    for (let steps = 0; steps < OVERDUE_DEADLINE_LIMIT; steps++) {
      const { policy, simulationTime, unsettledRuleHead } = owner;
      if (policy.time !== "play") return { owner, lived: true };
      const until = policy.simulationAnchor;
      if (unsettledRuleHead !== undefined && unsettledRuleHead !== rules.given)
        return { owner, lived: false };
      if (clockAdvanceComplete(owner, until)) return { owner, lived: true };
      const due = owner.continuation || (owner.nextDueAt !== null && owner.nextDueAt <= until);
      const through = due ? nextThrough(owner) : until;
      try {
        const step = await this.dueWorkStep(owner, scope, ownerGeneration, through, !due);
        onStep(step.commands);
        if (step.status === "refused" || (step.status === "idle" && simulationTime >= until))
          throw new WorldCatchingUpError();
      } catch (error) {
        // A resident acted meanwhile, or a wait ended: what is left is read again.
        if (
          !(
            error instanceof JournalRevisionConflictError &&
            (error.kind === "partition" || error.kind === "clock-policy")
          )
        )
          throw error;
        this.retried(scope);
      }
      owner = await read();
    }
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

  /** One due-work command under the owner's generation and policy version: what the alarm runs. */
  private dueWorkStep(
    owner: ClockOwnerState,
    scope: RuntimeScope,
    ownerGeneration: bigint | undefined,
    through: bigint,
    settle = false,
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
  async submitRule(scope: RuntimeScope, firing: RuleFiringCommand, ownerGeneration?: bigint) {
    const owner = await this.reader.clockOwner(scope, ownerGeneration);
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
    const { authorization } = owner;
    return executeRuleCommand(
      {
        authorization,
        target: scope,
        route: { partitionId: owner.partitionId, spaceId: scope.spaceId, streamId: owner.streamId },
      },
      firing,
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

  /**
   * Takes a brought thing the media desk no longer keeps out of the world (issue 1930), as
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

  /** A native incarnation claims one fenced generation before it can run autonomous work. */
  async claimClockOwner(
    scope: RuntimeScope,
    ownerId: string,
    observedGeneration: bigint,
  ): Promise<bigint> {
    return new PostgreSqlClockAdmissionReader(this.client).claimOwner(
      await this.clockAuthorization(scope),
      scope,
      ownerId,
      observedGeneration,
    );
  }

  /**
   * Sets a new private world's clock to its town's speed and starts it if the town's runs, as the
   * world's own system principal. A clock anyone has set since is left alone, so a repeated start
   * changes nothing. With `time` "play" its time moves with play from its first moment instead, and
   * whether the town's clock runs doesn't matter.
   */
  async followClock(scope: RuntimeScope, town: RuntimeScope, time?: "own" | "play"): Promise<void> {
    const theirs = await this.reader.clockOwner(town);
    if (theirs === undefined || (time !== "play" && !clockRunsOnItsOwn(theirs.policy))) return;
    const { simulationMillisecondsPerWallMillisecond, catchUpCapMs } = theirs.policy;
    const commands: readonly ClockCommand[] =
      time === "play"
        ? [{ type: "MoveTimeWithPlay", schemaVersion: 1 }]
        : [
            {
              type: "SetClockPolicy",
              schemaVersion: 1,
              simulationMillisecondsPerWallMillisecond,
              catchUpCapMs,
            },
            { type: "ResumeWorld", schemaVersion: 1 },
          ];
    for (const [step, clockCommand] of commands.entries()) {
      const own = await this.reader.clockOwner(scope);
      if (own === undefined) throw new AuthorizationRefusedError("ready clock scope required");
      if (own.policy.running || own.policy.version !== BigInt(step)) continue;
      const { authorization } = own;
      const { principalId } = authorization;
      const route = await this.reader.route(authorization, scope);
      const commandId = decodeOpaqueId(
        `world-start:${scope.worldId}:${clockCommand.type}`,
        "CommandId",
      );
      const { type, ...payload } = clockCommand;
      const { tenantId, worldId, timelineId } = scope;
      const input: WorldCommandInput = {
        scope,
        epochs: { routingEpoch: route.routingEpoch, authorityEpoch: route.routingEpoch },
        clockCommand,
        command: {
          schemaVersion: 1,
          commandId,
          type,
          target: { version: 1, kind: "world", id: worldId, tenantId, worldId, timelineId },
          expected: {},
          issuedAt: new Date(Number(theirs.policy.wallAnchor)).toISOString(),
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
      await executeWorldCommand(
        {
          authorization,
          command: input.command,
          clockCommand,
          trustedWallTime: () => BigInt(now()),
          commandBytes: worldCommandBytes(input, principalId),
          route: {
            partitionId: route.partitionId,
            spaceId: scope.spaceId,
            streamId: route.streamId,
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
          ...this.behaviorPorts(authorization, scope),
        },
      );
    }
  }

  /** Whether nobody has been in this private world lately; null for a town (`world_unattended`). */
  async unattended(scope: RuntimeScope): Promise<boolean | null> {
    return new PostgreSqlKeptWorldStore(this.client).unattended(
      await this.clockAuthorization(scope),
      scope.worldId,
    );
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
    const owner = await this.reader.clockOwner(scope, ownerGeneration);
    if (owner === undefined) throw new AuthorizationRefusedError("ready clock scope required");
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
    const { policy } = owner;
    const behind = simulationBehind(policy, owner.nextDueAt, wallTime);
    recordMetric(this.metrics, {
      name: "projection_lag_ms",
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      label: "partition-state",
      value: Number(behind / BigInt(policy.simulationMillisecondsPerWallMillisecond)),
      count: Number(behind),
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
  /**
   * The behavior pack and perception declaration, both from one installed-resources read. A place's
   * owner remembers that read with the place, per caller (it is read under the caller's row
   * security): the place's every write is fenced on its pack, so an act stepped on a pack replaced
   * meanwhile never commits, and the memory and this read are thrown away and read afresh.
   */
  behaviorPorts(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
    place?: Pick<PostgreSqlPlaceJournal, "remember">,
  ) {
    let installed:
      | Promise<{
          pack: WorldBehaviorPack;
          visitorPolicy: ReturnType<typeof visitorPolicyOf>;
          perception: WorldPerceptionPolicy | undefined;
          beliefs: BeliefPolicy | undefined;
          relationships: RelationshipPolicy | undefined;
        }>
      | undefined;
    const read = () => {
      const fresh = () => this.readInstalled(authorization, scope);
      installed ??=
        place?.remember(`installed:${scope.worldId}:${authorization.principalId}`, fresh) ??
        fresh();
      return installed;
    };
    // Utility decisions have no conversation fiber. Check the space again after releasing the
    // command locks, immediately before each billable call.
    const admit = async (owner: PostgreSqlCommandOwner) => {
      const { mode } = await owner.mode(scope, authorization);
      return mode === "restricted" || mode === "paused"
        ? ({ admitted: false, cause: `world_mode_${mode}` } as const)
        : ({ admitted: true } as const);
    };
    const late = this.utility?.late?.(scope, (client) => admit(new PostgreSqlCommandOwner(client)));
    return {
      ...(this.utility ? { utilityRun: this.utility(scope, () => admit(this)) } : {}),
      ...(late ? { lateUtilityRun: late } : {}),
      behavior: {
        behaviorFor: async () => (await read()).pack,
        visitorPolicyFor: async () => (await read()).visitorPolicy,
      },
      perception: {
        policyFor: async () => (await read()).perception,
        beliefPolicyFor: async () => (await read()).beliefs,
        relationshipPolicyFor: async () => (await read()).relationships,
      },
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
    // The authored strings, decoded as the pack reader decodes them, so an escape never joins a value.
    return authoredSensitiveValues(
      installed.resources.map((resource) => {
        try {
          return decodeResource(resource.content, resource.path);
        } catch {
          return resource.content;
        }
      }),
    );
  }
  /**
   * The world's own names and places, never personal details, and whether its space is open to
   * strangers (`sharedGuests`), from the installed visitor policy; without one, none and invited.
   */
  async personalDetailsWorld(
    authorization: RuntimeAuthorizationContext,
    scope: RuntimeScope,
  ): Promise<PersonalDetailsSpace> {
    // A timeline ID is opaque: its stored kind says whether it is a branch, as the actor owner reads it.
    const kind = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          "SELECT kind FROM clockgrove.timelines WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3",
          [scope.tenantId, scope.worldId, scope.timelineId],
        );
        return (result.rows[0] as { kind: string } | undefined)?.kind;
      },
    );
    if (kind !== "live" && kind !== "branch")
      throw new Error("personal-details timeline unavailable");
    const installed = await this.reader.installedResources(authorization, scope, "policies");
    const policy = visitorPolicyOf(
      installed.resources.map((resource) => decodeResource(resource.content, resource.path)),
    );
    return {
      names: policy?.entities.map((entity) => entity.name) ?? [],
      places: policy?.spaces.map((space) => space.name) ?? [],
      open: policy?.sharedGuests === true,
      branch: kind === "branch",
    };
  }
  /**
   * Asks the space's mode and budgets, and finds its hook, before a call outside any turn: the
   * personal-details judge's, or a private game's character's (`private_character`) or referee's
   * (`private_referee`).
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
      return result.rows[0] as {
        decision: "admitted" | "refused";
        cause: string | null;
        hook_id: string | null;
        hook_url: string | null;
        principal_id: string;
        persona_id: string | null;
      };
    });
    return {
      decision: row.decision,
      cause: row.cause,
      hook:
        row.hook_id === null || row.hook_url === null
          ? null
          : { hookId: row.hook_id, url: row.hook_url },
      admission: {
        category: "model_call",
        source,
        resource: null,
        worldId: scope.worldId,
        timelineId: scope.timelineId,
        spaceId: scope.spaceId,
        principalId: row.principal_id,
        personaId: row.persona_id,
        actorId: null,
        sessionId: null,
        runId: null,
      },
    };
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
  private async readInstalled(authorization: RuntimeAuthorizationContext, scope: RuntimeScope) {
    const installed = await this.reader.installedResources(authorization, scope);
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
    return {
      pack,
      visitorPolicy: visitorPolicyOf(policies),
      perception,
      beliefs: worldBeliefPolicy(perception, resources),
      relationships: worldRelationshipPolicy(perception, resources),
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
): RelationshipPolicy | undefined {
  return perception !== undefined ? relationshipPolicyOf(resources) : undefined;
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

/**
 * Clock controls need their own grant, and so does an owner's surface repair (issue 267): it zeroes
 * a zone and clears its marks, so it is the world owner's right, `runtime:world-repair`.
 * `runtime:world-command` alone never allows either. A purchase needs `runtime:world-purchase`
 * (a world's owner's by default, delegable; never an actor's or a system identity's).
 */
export function worldCommandGrant(input: WorldCommandInput): string {
  if (isClockCommand(input.command.type)) return "runtime:world-clock";
  if (isRuleControlCommand(input.command.type)) return "runtime:world-operate";
  if (PURCHASE_COMMAND_TYPES.includes(input.command.type)) return PURCHASE_GRANT;
  if (input.command.type === "object.move_within_space") return "runtime:world-move-object";
  if (isVisitorCommand(input.command.type)) return visitorCommandGrant(input.command.type);
  return input.command.type === "surface.repair" ? "runtime:world-repair" : "runtime:world-command";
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
export function clockAdvanceComplete(owner: ClockOwnerState, through: bigint): boolean {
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
 * more admitted than its world still has to live through, so there it stops where the clock does.
 */
function owedThrough(
  policy: ClockOwnerState["policy"],
  admitted: bigint,
  wallTime: bigint,
): bigint {
  if (policy.time !== "play") return admitted;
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
 * milliseconds. Normally none are overdue because the alarm keeps up; more means the world is far
 * behind, and the command is refused while the alarm and catch-up path drain it. A lazy boundary
 * advance that exceeds its event budget refuses the same way. Measured by the Wave 3 load curves
 * (issue 851; docs/runbooks/runtime.md "Runtime budgets and load curves"): a command after 6 minutes of
 * sleep ran 7 steps in 280 to 462 ms, and after 8 minutes it was refused after 8 (280 to 419 ms).
 */
export const OVERDUE_DEADLINE_LIMIT = 8;

/**
 * Decision (issue 1968, decision of 2026-12-23 21:00): a place is behind enough for a durable
 * catch-up Workflow when the earliest work it has due fell due a minute or more of wall time ago.
 * An owner keeping up wakes on its planned alarm, or within the 1 s recovery alarm, so work it has
 * only just fallen due trails by about a second however far away the database is; the shortest
 * sleep the catch-up storm curve measures (2 minutes, docs/runbooks/runtime.md "Runtime budgets and
 * load curves") is twice this, so every measured storm still catches up through its Workflow.
 */
export const CATCH_UP_BEHIND_MS = 60_000;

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
 * runs and one after 8 minutes is refused by `OVERDUE_DEADLINE_LIMIT`. A slower host can be refused
 * by this budget after fewer steps, which the load curves accept. A world ten times
 * larger, whose steps take ten times longer, is refused as catching up after a step or two instead
 * of spending the deadline.
 * The bound is not the budget alone: the first step always runs (nothing estimates it), and a
 * step may be slower than every step before it. A command's catch-up therefore ends within the
 * budget plus one step, and a world whose single step outlasts the budget runs exactly one step
 * per command before refusing. Each step commits, so the next command finds that much less work.
 */
export const CATCH_UP_BUDGET_MS = 1_000;

interface CatchUpBudget {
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
function spent(budget: CatchUpBudget): boolean {
  const over =
    budget.used >= OVERDUE_DEADLINE_LIMIT ||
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

/** Simulation milliseconds the earliest deadline `nextDueAt` trails earned time by; 0 when none. */
function simulationBehind(
  policy: ClockOwnerState["policy"],
  nextDueAt: bigint | null,
  wallTime: bigint,
): bigint {
  const earned = clockEarnedSimulationTime(policy, wallTime);
  return nextDueAt !== null && nextDueAt < earned ? earned - nextDueAt : 0n;
}

/** As `simulationBehind`, in wall milliseconds at the policy's speed, as `projection_lag_ms` reports. */
function wallMsBehind(
  policy: ClockOwnerState["policy"],
  nextDueAt: bigint | null,
  wallTime: bigint,
): number {
  return Number(
    simulationBehind(policy, nextDueAt, wallTime) /
      BigInt(policy.simulationMillisecondsPerWallMillisecond),
  );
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
  | Readonly<{ code: "branch_refused"; reason: BranchRefusalCode }>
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
    return await call();
  } catch {
    throw new WorldOwnerUnavailableError();
  }
}
export type WorldCommandRpcReply<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; failure: WorldCommandRpcFailure }>;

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
    if (error instanceof WorldCatchingUpError)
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
  try {
    if (reply.ok) return reply.value;
    const failure = reply.failure;
    switch (failure.code) {
      case "branch_refused":
        throw new BranchRefusedError(failure.reason);
      case "world_command_conflict":
        throw new JournalRevisionConflictError(failure.kind, failure.expected, failure.actual);
      case "durable_state_corrupt":
        throw new PartitionStateIntegrityError(failure.reason);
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
