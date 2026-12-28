import {
  type AttributionEnvelope,
  decodeAttributionEnvelope,
  isAuthoringCommandType,
} from "@clockgrove/contracts";
import {
  confrontationDisagreement,
  createWorldState,
  EnvironmentValidationError,
  type NamedRandomState,
  NOTHING_ELSEWHERE,
  prepareEcologyPolicy,
  scriptedCognitionDisagreement,
  validateLearnedCognition,
  validateNamedRandomState,
  validateWorldBehaviorPack,
  type WorldBehaviorPack,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { invalid, RefusalSignal } from "../execute/refusal.js";
import { fingerprintOfRows } from "../live-world/fingerprint.js";
import { type LivePlace, type LiveWorld, worldRows } from "../live-world/world-rows.js";
import { reduceBeside } from "../reducers/world.js";
import { createScheduleQueue, type ScheduleQueue } from "../scheduler.js";
import type { ScheduledKernelInput } from "../transition.js";
import { actingCharacter } from "./character.js";
import { executing } from "./executing.js";
import { idleInputs } from "./idle.js";
import type {
  WorldCommand,
  WorldContinuation,
  WorldKernelInput,
  WorldScheduledPayload,
} from "./input.js";
import { dispatchWorldDecision, validateDecisionQueue } from "./schedules.js";
import { livingActorsOf } from "./things.js";

/**
 * The packs validated whole already, each with what an act reads of its ecology prepared. A pack is
 * immutable once validated, so an act validates and prepares each pack once, not once per act, and
 * its cost never grows with what the pack declares (#1964). `checkWholeWorld` validates whole again.
 */
export const validatedPacks = new WeakSet<WorldBehaviorPack>();

function validatePackOnce(pack: WorldBehaviorPack): void {
  if (validatedPacks.has(pack)) return;
  validateWorldBehaviorPack(pack);
  prepareEcologyPolicy(pack.policy.ecology);
  validatedPacks.add(pack);
}

/** A live act's state: whether a state is the live one, and what the act runs on (it or a place). */
type LiveState = {
  readonly holds: (state: WorldState) => boolean;
  readonly state: WorldState;
  readonly place?: LivePlace<WorldState>;
  readonly fingerprint?: string | undefined;
};

/**
 * The partition's state: the live state when the owner handed one over (the input must name that
 * very state, or the live world's stand-in for it), else the input's state decoded and validated.
 */
function partitionState(input: WorldKernelInput, live: LiveState | undefined): WorldState {
  if (live === undefined) return createWorldState(input.partition.state);
  if (!live.holds(input.partition.state)) return invalid("partition.state");
  executing.place =
    live.place === undefined
      ? undefined
      : {
          rooms: live.place.rooms ?? new Set(),
          sought: live.place.sought === true,
          elsewhere: live.place.elsewhere ?? NOTHING_ELSEWHERE,
        };
  reduceBeside(executing.place?.elsewhere ?? NOTHING_ELSEWHERE);
  return live.state;
}

/** The state and queue a stopped advance goes on from: the world's row fingerprint, and its queue. */
export const continuationIdentity = (fingerprint: string, schedules: unknown): string =>
  canonicalSerialize({ state: fingerprint, schedules });
export const worldFingerprint = (state: WorldState): string => fingerprintOfRows(worldRows(state));

/** Bind a stopped advance to the final rows after application-owned settlement. */
export function settledContinuation(
  continuation: WorldContinuation,
  state: WorldState | LiveWorld,
  schedules: WorldKernelInput["schedules"],
): WorldContinuation {
  return Object.freeze({
    ...continuation,
    stateIdentity: continuationIdentity(
      "fingerprint" in state ? state.fingerprint : worldFingerprint(state),
      schedules,
    ),
  });
}

function decodeScheduledInput(input: WorldKernelInput, live: LiveState | undefined): WorldState {
  const scheduled = (input.input as { scheduled: ScheduledKernelInput }).scheduled;
  let state: WorldState;
  try {
    state = partitionState(input, live);
  } catch (error) {
    return invalid(
      error instanceof EnvironmentValidationError ? `partition.${error.path}` : "partition.state",
    );
  }
  const pack = input.pack.pack;
  const policy = pack.policy;
  try {
    validatePackOnce(pack);
  } catch (error) {
    return error instanceof EnvironmentValidationError
      ? invalid(`pack.pack.${error.path}`, error.check)
      : invalid("pack.pack");
  }
  const encounterProblem = confrontationDisagreement(policy, state);
  if (encounterProblem !== undefined) return invalid(`partition.${encounterProblem}`);
  const scriptedProblem = scriptedCognitionDisagreement(policy, state);
  if (scriptedProblem !== undefined) return invalid(`partition.${scriptedProblem}`);
  if (input.learnedCognition !== undefined) {
    try {
      validateLearnedCognition(input.learnedCognition);
    } catch {
      return invalid("learnedCognition");
    }
  }
  try {
    validateNamedRandomState(input.randomState);
  } catch {
    return invalid("randomState");
  }
  if (policy.lifecycle !== undefined && !Object.hasOwn(input.randomState, "lifecycle"))
    return invalid("randomState.lifecycle");
  if (policy.utility?.repertoire !== undefined) {
    for (const name of [
      policy.utility.repertoire.choiceStream,
      policy.utility.repertoire.timingStream,
    ])
      if (!Object.hasOwn(input.randomState, name)) return invalid(`randomState.${name}`);
  }
  try {
    decodeAttributionEnvelope(input.attribution);
  } catch {
    return invalid("attribution");
  }
  if (
    input.partition.schemaVersion !== 1 ||
    input.partition.partitionId !== state.partitionId ||
    input.partition.revision !== state.revision
  )
    return invalid("partition");
  if (input.simulationTime !== state.simulationTime) return invalid("simulationTime");
  if (
    input.pack.schemaVersion !== 1 ||
    input.pack.packId !== pack.packId ||
    input.pack.packVersion !== pack.packVersion
  )
    return invalid("pack");
  if (
    input.policies.schemaVersion !== 1 ||
    (input.policies.policy !== policy &&
      canonicalSerialize(input.policies.policy) !== canonicalSerialize(policy)) ||
    input.policies.policyVersions.routine !== policy.version
  )
    return invalid("policies");
  if (input.continuation !== undefined) return invalid("continuation");
  const actors = livingActorsOf(state);
  let schedules: ScheduleQueue<WorldScheduledPayload>;
  try {
    schedules = createScheduleQueue(input.schedules);
    validateDecisionQueue(state, schedules, actors);
  } catch {
    return invalid("schedules");
  }
  const item = schedules.find((candidate) => candidate.id === scheduled.scheduleId);
  if (item === undefined) return invalid("input.scheduled.scheduleId");
  if (
    scheduled.payload === null ||
    typeof scheduled.payload !== "object" ||
    (scheduled.payload as { objectId?: unknown }).objectId !== item.payload.objectId
  )
    return invalid("input.scheduled.payload.objectId");
  let expected: string;
  try {
    expected = dispatchWorldDecision(item).commandId;
  } catch {
    return invalid("input.scheduled.scheduleId");
  }
  if (scheduled.commandId !== expected) return invalid("input.scheduled.commandId");
  if (input.ids.seed.commandId !== scheduled.commandId) return invalid("ids.seed.commandId");
  return state;
}

export function decodeWorldInput(input: WorldKernelInput, live: LiveState | undefined): WorldState {
  const stimulus = input.input;
  if (stimulus.kind === "scheduled") return decodeScheduledInput(input, live);
  if (stimulus.kind !== "command") return invalid("input.kind");
  const command = stimulus.command;
  const registeredType: string = command.type;
  if (
    isAuthoringCommandType(registeredType) &&
    (!(
      input.branchAuthoringAuthorized ||
      (input.livePromotionAuthorized &&
        /^world\.(?:environment|resource)\.seed$|^world\.(?:entity|component|relationship|portal|space|schedule|policy-reference|asset-binding)\.(?:create|update|remove)$|^world\.rule\.(?:put|remove)$|^world\.space\.move$/u.test(
          registeredType,
        ) &&
        /^trusted:promotion:[a-f0-9]{64}$/u.test(command.commandId))
    ) ||
      !input.attribution.principalId ||
      !input.attribution.worldMembershipId)
  )
    return invalid("input.branchAuthoringAuthorized");
  let state: WorldState;
  try {
    state = partitionState(input, live);
  } catch (error) {
    if (error instanceof RefusalSignal) throw error;
    return invalid(
      error instanceof EnvironmentValidationError ? `partition.${error.path}` : "partition.state",
    );
  }
  const pack = input.pack.pack;
  const policy = pack.policy;
  try {
    validatePackOnce(pack);
  } catch (error) {
    return error instanceof EnvironmentValidationError
      ? invalid(`pack.pack.${error.path}`, error.check)
      : invalid("pack.pack");
  }
  // The live index or the preceding completed leg checked these references.
  if (!idleInputs.has(input)) {
    const encounterProblem = confrontationDisagreement(policy, state);
    if (encounterProblem !== undefined) return invalid(`partition.${encounterProblem}`);
    const scriptedProblem = scriptedCognitionDisagreement(policy, state);
    if (scriptedProblem !== undefined) return invalid(`partition.${scriptedProblem}`);
  }
  if (input.learnedCognition !== undefined) {
    try {
      validateLearnedCognition(input.learnedCognition);
    } catch {
      return invalid("learnedCognition");
    }
  }
  try {
    validateNamedRandomState(input.randomState);
  } catch {
    return invalid("randomState");
  }
  if (policy.lifecycle !== undefined && !Object.hasOwn(input.randomState, "lifecycle"))
    return invalid("randomState.lifecycle");
  if (policy.utility?.repertoire !== undefined) {
    for (const name of [
      policy.utility.repertoire.choiceStream,
      policy.utility.repertoire.timingStream,
    ])
      if (!Object.hasOwn(input.randomState, name)) return invalid(`randomState.${name}`);
  }
  let attribution: AttributionEnvelope;
  try {
    attribution = decodeAttributionEnvelope(input.attribution);
  } catch {
    return invalid("attribution");
  }
  if (input.byCharacter) actingCharacter(state, attribution.effectiveActorId);
  if (
    input.partition.schemaVersion !== 1 ||
    input.partition.partitionId !== state.partitionId ||
    input.partition.revision !== state.revision
  )
    return invalid("partition");
  if (command.schemaVersion !== 1) return invalid("command.schemaVersion");
  if (input.simulationTime !== state.simulationTime) return invalid("simulationTime");
  if (
    command.simulationTime !== undefined &&
    (typeof command.simulationTime !== "bigint" ||
      command.simulationTime < 0n ||
      command.simulationTime > state.simulationTime)
  )
    return invalid("command.simulationTime");
  if (
    command.target.version !== 1 ||
    command.target.kind !== "world" ||
    command.target.id !== state.worldId ||
    command.target.tenantId !== state.tenantId ||
    command.target.worldId !== state.worldId ||
    command.target.timelineId !== state.timelineId
  )
    return invalid("command.target");
  const { authorityDecisionId: _authority, ...intent } = attribution;
  if (canonicalSerialize(intent) !== canonicalSerialize(command.attribution))
    return invalid("command.attribution");
  if (input.ids.seed.commandId !== command.commandId) return invalid("ids.seed.commandId");
  if (
    input.pack.schemaVersion !== 1 ||
    input.pack.packId !== pack.packId ||
    input.pack.packVersion !== pack.packVersion
  )
    return invalid("pack");
  if (
    input.policies.schemaVersion !== 1 ||
    (input.policies.policy !== policy &&
      canonicalSerialize(input.policies.policy) !== canonicalSerialize(policy)) ||
    input.policies.policyVersions.routine !== policy.version
  )
    return invalid("policies");
  const actors = livingActorsOf(state);
  const continuation = input.continuation;
  if (continuation !== undefined) {
    let schedules: ScheduleQueue<WorldScheduledPayload>;
    try {
      schedules = createScheduleQueue(input.schedules);
    } catch {
      return invalid("schedules");
    }
    if (
      command.type !== "world.advance" ||
      continuation.schemaVersion !== 1 ||
      continuation.tenantId !== state.tenantId ||
      continuation.worldId !== state.worldId ||
      continuation.timelineId !== state.timelineId ||
      continuation.partitionId !== state.partitionId ||
      continuation.inputIdentity !== worldInputIdentity(input, command, attribution) ||
      continuation.stateIdentity !==
        continuationIdentity(live?.fingerprint ?? worldFingerprint(state), schedules) ||
      continuation.commandId !== command.commandId ||
      continuation.targetTime !== command.payload.targetTime ||
      continuation.packHash !== pack.contentHash ||
      continuation.policyVersion !== policy.version ||
      !["scheduled", "finalize"].includes(continuation.stage)
    )
      return invalid("continuation");
  }
  try {
    // A synchronous move holds its actor decision; transfers do not dispatch or alter that queue.
    validateDecisionQueue(
      state,
      createScheduleQueue(input.schedules),
      actors,
      (command as { type: string }).type === "resource.transfer",
    );
  } catch {
    return invalid("schedules");
  }
  return state;
}

export function worldInputIdentity(
  input: WorldKernelInput,
  command: WorldCommand,
  attribution: AttributionEnvelope,
  randomState: NamedRandomState = input.randomState,
): string {
  // Every named random stream, including `lifecycle`, is bound. A stopped call records the
  // identity over its kept (rolled-back) random state, so a continuation must present exactly that.
  return canonicalSerialize({
    command,
    pack: input.pack,
    policies: input.policies,
    attribution,
    randomState,
    idSeed: input.ids.seed,
  });
}
