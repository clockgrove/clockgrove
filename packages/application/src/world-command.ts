import {
  type CommandEnvelope,
  type CommandId,
  ContractDecodeError,
  decodeOpaqueId,
  isAuthoringCommandType,
  type ObjectId,
  type PartitionId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import {
  allowDecision,
  callerDecisionInputs,
  isTrustedId,
  TRUSTED_ID_PREFIX,
} from "./authority-decision.js";
import { changesetCommandId } from "./branch-changesets.js";
import { decodeReadHoldings, READ_HOLDINGS } from "./holdings-read.js";
import { JournalRevisionConflictError } from "./journal.js";
import { type RuntimeMetrics, recordMetric } from "./metrics.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import { decodeRuleControl, isRuleControlCommand } from "./rule-controls.js";
import { decodeClockCommand, isClockCommand } from "./timeline-clock.js";
import {
  TrustedCommandIdRefusedError,
  WorldContinuationPendingError,
  WorldRousedEarlierError,
} from "./world-command/errors.js";
import { type PlaceMessage, placeMessageCommand } from "./world-command/place-message.js";
import { runWorldCommand } from "./world-command/run.js";
import { type RuleFiringCommand, ruleCommandId } from "./world-command/trusted.js";
import {
  DUE_WORK_ADVANCE_BUDGET,
  type PreviewRunFence,
  TRUSTED_COMMAND_ISSUED_AT,
  type WorldCommandPorts,
  type WorldCommandRequest,
  type WorldCommandResult,
  type WorldRoute,
} from "./world-command/types.js";
import { continuationCommandId, type WorldContinuationRecord } from "./world-continuation.js";

export { installedWorldBehaviorPack } from "./world-command/behavior.js";
export { readsPossessions, visitorsJudged } from "./world-command/changes.js";
export {
  GamesUnreadError,
  GameTableForgottenError,
  TrustedCommandIdRefusedError,
  UtilityPrepared,
  WorldBehaviorMismatchError,
  WorldContinuationPendingError,
  WorldRousedEarlierError,
  WorldTimeWorkPendingError,
} from "./world-command/errors.js";
export { withoutGames } from "./world-command/games.js";
export { type HeldChoice, LateChoices } from "./world-command/late-choices.js";
export {
  answersAnotherPlace,
  crossingAnswer,
  isForOtherPlaces,
  PLACE_MESSAGE_EVENTS,
  type PlaceMessage,
  placeMessageCommandId,
  placeMessages,
  type RecordedPlaceEvent,
  refusedDeparture,
} from "./world-command/place-message.js";
export { VisitorBusyError, visitorActKind } from "./world-command/play-time.js";
export { eventSubject } from "./world-command/record.js";
export { restoreWorldCommandValue } from "./world-command/run.js";
export {
  type PerceivedCause,
  type RuleFiringCommand,
  ruleCommandId,
} from "./world-command/trusted.js";
export {
  DUE_WORK_ADVANCE_BUDGET,
  KERNEL_EVENT_PRIVACY_CLASS,
  type LateChoiceStep,
  LEARNED_READ_LIMIT,
  type LearnedReadFailure,
  type LockedPartitionState,
  type PreviewRunFence,
  type StoredLearnedCognition,
  TRUSTED_COMMAND_ISSUED_AT,
  type UtilityPick,
  WORLD_COMMAND_ID_STREAM,
  type WorldBehaviorSource,
  type WorldCommandAppend,
  type WorldCommandJournal,
  type WorldCommandPorts,
  type WorldCommandRequest,
  type WorldCommandResult,
  type WorldCommandStep,
  type WorldCommandValue,
  type WorldKernel,
  type WorldLearningRead,
  type WorldPerceptionSource,
  type WorldRoute,
} from "./world-command/types.js";
export { perceptionNames } from "./world-command/visit.js";

export function previewStepCommandId(fence: PreviewRunFence, timelineId: TimelineId) {
  return decodeOpaqueId(
    `trusted:preview-step:${sha256Hex(canonicalBytes([fence.runKey, timelineId]))}`,
    "CommandId",
  );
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
  if (request.command.type === READ_HOLDINGS) decodeReadHoldings(request.command.payload);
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
      effectiveActorId: firing.perceived?.characterId ?? "clockgrove:rule",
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
      ...(firing.perceived && { perceivedEventId: firing.perceived.eventId }),
    },
    ports,
  );
}

/**
 * Host-only: records in one place what an event of another means for it, once: a traveller's arrival
 * or refusal, a return, or the world's clock or weather. `earned` is the place's own time by now; what
 * is recorded comes no earlier than that or the event.
 */
export function executePlaceMessage(
  request: WorldPartitionRequest,
  message: PlaceMessage,
  ports: WorldCommandPorts,
  earned?: bigint,
): Promise<WorldCommandResult> {
  const { authorization, target } = request;
  if (
    authorization.tenantId !== target.tenantId ||
    authorization.principalId !== `system:world:${target.worldId}`
  )
    throw new TypeError("a place message requires the world system principal");
  return runWorldCommand(
    {
      ...trustedRequest(request, placeMessageCommand(request, message)),
      placeMessage: message,
      runAt: earned !== undefined && earned > message.at ? earned : message.at,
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
      const result = await runWorldCommand(trustedRequest(request, command), ports).catch(
        (error: unknown) => {
          // A player waits, and may be roused on the way: the world steps to that moment instead.
          if (!(error instanceof WorldRousedEarlierError)) throw error;
          const lazy = pending.nextDueAt === null || pending.nextDueAt > error.at;
          const sooner = dueWorkAdvanceCommand(request, pending.revision, error.at, budget, lazy);
          return runWorldCommand(trustedRequest(request, sooner), ports);
        },
      );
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
