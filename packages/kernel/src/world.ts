// package-export: *

import type { ChangesetCommandEffect, CommandId } from "@clockgrove/contracts";
import {
  type ContainmentCommandType,
  confrontationDisagreement,
  createWorldState,
  type DecisionTrace,
  EnvironmentValidationError,
  type MovementCommandType,
  type PortalCommandType,
  prepareEcologyPolicy,
  scriptedCognitionDisagreement,
  THRESHOLD_QUANTITIES,
  validateWorldBehaviorPack,
  WORLD_COMMAND_DEFINITIONS,
  type WorldBehaviorPack,
  type WorldBehaviorPolicy,
  type WorldCommandType,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalSerialize } from "./canonical.js";
import { createKernel, type ExecuteOptions, lazily } from "./execute/executor.js";
import { type Refusal, RefusalSignal, refusal } from "./execute/refusal.js";
import { CommandRegistry } from "./execute/registry.js";
import { residentIndexes } from "./live-world/residents.js";
import { type RowAccessReport, readBefore, StagingFailed } from "./live-world/rows.js";
import {
  type LivePlace,
  type LiveRows,
  LiveWorld,
  NotOnAPlace,
  type PlaceSeeds,
  type StagedPlace,
  type StagedRows,
} from "./live-world/world-rows.js";
import { EventRegistry, ReducerRegistry } from "./reducers/registry.js";
import { registerWorldReducers, withReductions } from "./reducers/world.js";
import { createScheduleQueue, type ScheduledItem } from "./scheduler.js";
import { commonSeeds } from "./scopes.js";
import { utilityRegistryIdentity } from "./systems/utility/index.js";
import type { DecisionDraft } from "./transition.js";
import { registerScheduledDecision, worldCommand } from "./world/advancing.js";
import { registerAuthoringCommands } from "./world/authoring.js";
import {
  CHARACTER_COMMAND_EVENTS,
  isCharacterCommand,
  registerCharacterCommands,
} from "./world/character.js";
import {
  WorldCheckRegistry,
  type WorldInvariantSubject,
  type WorldPrecondition,
} from "./world/checks.js";
import { registerConfrontations } from "./world/confrontations.js";
import { registerContainmentChecks, registerContainmentCommands } from "./world/containment.js";
import {
  continuationIdentity,
  decodeWorldInput,
  validatedPacks,
  worldFingerprint,
} from "./world/decoding.js";
import { handlerTypes, WORLD_COMMAND_AUTHORITY_EVENTS } from "./world/events.js";
import {
  executing,
  type NeededRoom,
  NOTHING_READ,
  type ValidatedProcessVerdict,
  withActivePolicy,
  withProcessVerdicts,
} from "./world/executing.js";
import { idleInputs, idleWindow, rememberDeadline } from "./world/idle.js";
import {
  type AuthoringKernelInput,
  type ContainmentKernelInput,
  type DemonstrateKernelInput,
  type LeadKernelInput,
  type MovementKernelInput,
  type PortalKernelInput,
  policyOf,
  type TeachKernelInput,
  type TellKernelInput,
  type WorldCommand,
  type WorldCommandRegistry,
  type WorldKernelInput,
  type WorldKernelOutcome,
  type WorldKernelResult,
  type WorldScheduledPayload,
  type WorldScheduleMutation,
  type WorldSemanticEvent,
} from "./world/input.js";
import {
  registerMovementChecks,
  registerMovementCommands,
  registerPortalChecks,
} from "./world/movement.js";
import { bindNestedWorld, type WorldKernelCreation } from "./world/nested.js";
import { registerPlaceCommands, WORLD_COMMANDS } from "./world/places.js";
import { registerPolicyProposals } from "./world/policy-proposals.js";
import { withoutCaptured } from "./world/results.js";
import { validateDecisionQueue } from "./world/schedules.js";
import { registerSocialCommands } from "./world/social.js";
import { registerStances } from "./world/stances.js";
import { registerWorldChecks } from "./world/state-checks.js";
import { registerTeaching, registerTelling } from "./world/telling.js";
import { livingActorsOf } from "./world/things.js";

export type { UtilityAnswer, UtilityDecisionResolution } from "./systems/utility/live.js";
export {
  CHARACTER_COMMAND_TYPES,
  type CharacterRoom,
  characterRooms,
  isCharacterCommand,
} from "./world/character.js";
export {
  addResourceQuantityChanges,
  checkResourceQuantityConservation,
  emptyResourceQuantityChanges,
  RESOURCE_CONSERVATION_INVARIANT,
  RESOURCE_CONSERVATION_VERSION,
  type ResourceQuantityChanges,
  worldResourceTotals,
} from "./world/conservation.js";
export { integrateNeedsWith, neededUntilNow, worldContinuousAt } from "./world/continuous.js";
export { settledContinuation } from "./world/decoding.js";
export type {
  AuthoringKernelInput,
  ContainmentKernelInput,
  DemonstrateKernelInput,
  DemonstratePayload,
  FollowPayload,
  InvitePayload,
  LeadKernelInput,
  LeadPayload,
  MovementKernelInput,
  OrderFacts,
  OutOfReach,
  PolicyProposalPayload,
  PortalKernelInput,
  RefusePayload,
  TeachKernelInput,
  TeachPayload,
  TellKernelInput,
  TellPayload,
  WaitPayload,
  WitnessedLead,
  WorldCommand,
  WorldCommandPayload,
  WorldContinuation,
  WorldDecisionPayload,
  WorldKernelInput,
  WorldKernelOutcome,
  WorldKernelResult,
  WorldScheduledPayload,
  WorldScheduleMutation,
  WorldSemanticEvent,
} from "./world/input.js";
export {
  departureClearance,
  type LeavingPlayer,
  type OtherRoom,
  outsideRoom,
  PLACE_COMMAND_TYPES,
  type PlaceCommandType,
  type PlaceCrossing,
} from "./world/places.js";
export {
  createWorldSchedules,
  dispatchWorldDecision,
  schedulesOfPlace,
} from "./world/schedules.js";
export { transferAvailablePath, transferBatchPath } from "./world/transfers.js";

function buildWorldKernel(): WorldKernelCreation {
  const commands = WORLD_COMMANDS;
  const events = new EventRegistry();
  const reducers = new ReducerRegistry<WorldState, WorldEvent>();
  const preconditions = new WorldCheckRegistry<WorldPrecondition>();
  const invariants = new WorldCheckRegistry<WorldInvariantSubject>();
  for (const { type, version } of WORLD_COMMAND_DEFINITIONS) {
    // Advancing to the current time with nothing due is a declared idempotent no-op.
    const registered = commands.register(worldCommand(type, version, type === "world.advance"));
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  const scheduled: WorldCommandRegistry = new CommandRegistry({ scoped: true });
  for (const register of [
    () => registerConfrontations(commands, preconditions, invariants),
    () => registerAuthoringCommands(commands),
    () => registerContainmentCommands(commands),
    () => registerMovementCommands(commands),
    () => registerSocialCommands(commands),
    () => registerCharacterCommands(commands, preconditions),
    () => registerPlaceCommands(commands),
    () => registerStances(commands),
    () => registerTeaching(commands),
    () => registerPolicyProposals(commands),
    () => registerTelling(commands, preconditions),
    () => registerMovementChecks(preconditions, invariants),
    () => registerPortalChecks(preconditions, invariants),
    () => registerContainmentChecks(preconditions, invariants),
    () => registerWorldReducers(events, reducers),
    () => registerWorldChecks(preconditions, invariants),
    () => registerScheduledDecision(scheduled),
  ]) {
    const registered = register();
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  return createKernel({
    commands,
    scheduled,
    events,
    reducers,
    preconditions,
    invariants,
    decodeInput: decodeWorldInput,
    scope: commonSeeds,
    revisionOf: (state) => state.revision,
    deriveDelta: (initial, final) => ({
      schemaVersion: 1,
      partitionId: final.partitionId,
      fromRevision: initial.revision,
      toRevision: final.revision,
      delta: final,
    }),
  });
}

bindNestedWorld({
  kernel: () => WORLD_KERNEL,
  executeWorldKernel,
  checkWorldInvariants,
  worldRegistryIdentity,
});
const WORLD_KERNEL: WorldKernelCreation = buildWorldKernel();
const PRODUCTION: ExecuteOptions<WorldState> = Object.freeze({ mode: "production" });

/** Sorted command/event/reducer/check identities of the production world registry. */
export function worldRegistryIdentity(): Readonly<{
  commands: readonly (readonly [string, number])[];
  events: readonly (readonly [string, number])[];
  reducers: readonly (readonly [string, number])[];
  preconditions: readonly (readonly [string, number])[];
  invariants: readonly (readonly [string, number])[];
  scheduled: readonly (readonly [string, number])[];
  utility: readonly (readonly [string, number])[];
}> {
  if (!WORLD_KERNEL.ok)
    return Object.freeze({
      commands: [],
      events: [],
      reducers: [],
      preconditions: [],
      invariants: [],
      scheduled: [],
      utility: [],
    });
  return Object.freeze({ ...WORLD_KERNEL.kernel.identity(), utility: utilityRegistryIdentity() });
}

/** Complete upper bounds for the rule intents with a verified kernel effect envelope. */
export function worldRuleCommandEffects(): readonly ChangesetCommandEffect[] {
  const registry = worldRegistryIdentity();
  return registry.commands.flatMap(([type, version]) => {
    const weather = type === "world.weather.set" && version === 2;
    const character = isCharacterCommand(type);
    const door = (type === "portal.open" || type === "portal.close") && version === 1;
    if (!weather && !character && !door) return [];
    const allowed = weather
      ? WORLD_COMMAND_AUTHORITY_EVENTS
      : character
        ? CHARACTER_COMMAND_EVENTS[type]
        : handlerTypes(type);
    return [
      {
        type,
        version,
        emits: registry.events
          .filter(([eventType]) => allowed.includes(eventType))
          .map(([eventType, eventVersion]) => ({ eventType, eventVersion })),
        // Weather v2 settles actors, plants and water at the current time, without moving
        // an entity or region. An open/close reducer changes only the named portal, and only a
        // character that goes moves.
        moves: type === "character.go",
        quantities: weather
          ? THRESHOLD_QUANTITIES.filter((name) => !name.startsWith("thing."))
          : [],
      },
    ];
  });
}

/** Runs the registered post-state invariants over an arbitrary reduced state. */
export function checkWorldInvariants(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
  commandType:
    | WorldCommandType
    | ContainmentCommandType
    | MovementCommandType
    | PortalCommandType = "world.advance",
  /** The policy `environment.state-matches-policy@1` compares the state with; omitted means none. */
  policy?: WorldBehaviorPolicy,
  /** The payload of the command whose events are checked; omitted means an empty one. */
  payload: unknown = {},
): Refusal | undefined {
  return checkRegisteredWorldInvariants(initial, final, events, commandType, policy, payload);
}

/**
 * Checks a composite transition spanning multiple already-validated commands. Command-specific
 * authority stays with each native execution; every command-independent invariant still applies.
 */
export function checkWorldTransitionInvariants(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
  policy: WorldBehaviorPolicy,
): Refusal | undefined {
  return checkRegisteredWorldInvariants(initial, final, events, undefined, policy, {});
}

function checkRegisteredWorldInvariants(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
  commandType: string | undefined,
  policy: WorldBehaviorPolicy | undefined,
  payload: unknown,
): Refusal | undefined {
  if (!WORLD_KERNEL.ok) return WORLD_KERNEL.error;
  const kernel = WORLD_KERNEL.kernel;
  const subject = Object.freeze({ payload, initial, state: final, events });
  // Standalone verification replays every event: no execution's recorded states apply.
  const previousSurfaceStates = executing.surfaceStates;
  executing.surfaceStates = undefined;
  try {
    return withProcessVerdicts(undefined, () =>
      withActivePolicy(policy, () => {
        for (const invariant of kernel.definition.invariants.ordered(
          commandType ?? "world.advance",
        )) {
          if (commandType === undefined && invariant.commands !== undefined) continue;
          const name = `${invariant.name}@${invariant.version}`;
          try {
            const offending = invariant.check(subject);
            if (offending !== undefined) return refusal("invariant-violated", offending, name);
          } catch {
            return refusal("check-error", "invariant", name);
          }
        }
        return undefined;
      }),
    );
  } finally {
    executing.surfaceStates = previousSurfaceStates;
  }
}

/** The checks an input's state passes when it is decoded, before the registered checks. */
const INPUT_STATE_CHECKS = [
  "input.state-valid",
  "input.pack-valid",
  "input.confrontations-match-policy",
  "input.scripted-cognition-matches-policy",
  "input.decision-queue",
] as const;

/** A command type no check names, so `ordered` gives only the checks of every command. */
const EVERY_COMMAND = "";

const wholeWorldListeners = new Set<(check: string, things: number) => void>();

/**
 * Reports each check `checkWholeWorld` runs, with the number of things it ran over, until the
 * returned function is called. For tests and measurements; it decides nothing.
 */
export function observeWholeWorldChecks(
  listener: (check: string, things: number) => void,
): () => void {
  const own = (check: string, things: number) => listener(check, things);
  wholeWorldListeners.add(own);
  return () => {
    wholeWorldListeners.delete(own);
  };
}

/**
 * A pack with no behaviour policy: only its pinned archetypes (`name@version`). Its world runs no
 * acts, so the state checks that apply to it are those registered with `readsPolicy: false`.
 */
export type PolicyFreePack = Readonly<{ archetypes: readonly string[]; policy?: undefined }>;

const policyFree = (pack: WorldBehaviorPack | PolicyFreePack): pack is PolicyFreePack =>
  pack.policy === undefined;

/**
 * Every check that reads a world's state, by name: the input checks on a decoded state, then each
 * registered precondition and invariant not tied to particular commands (`name@version`). A check
 * tied to a command checks that act, not the world, and runs with each act. For a world with no
 * behaviour policy (`policyFree`), those of them that read no policy.
 */
export function worldStateChecks(options?: { readonly policyFree?: boolean }): readonly string[] {
  if (!WORLD_KERNEL.ok) return [];
  const definition = WORLD_KERNEL.kernel.definition;
  const free = options?.policyFree === true;
  const registered = [
    ...definition.preconditions.ordered(EVERY_COMMAND),
    ...definition.invariants.ordered(EVERY_COMMAND),
  ]
    .filter((check) => !free || check.readsPolicy === false)
    .map((check) => `${check.name}@${check.version}`);
  return Object.freeze(
    free ? ["input.state-valid", ...registered] : [...INPUT_STATE_CHECKS, ...registered],
  );
}

/**
 * Runs every state check (`worldStateChecks`) over the whole of `state`, as an act's input would be
 * checked and as its result would be, with no events. An act on a place checks only its place, so
 * this runs where the whole world is in hand: when a pack's seed world is built (genesis, which a
 * world's birth runs too) and when an owner opens a live world on a restart (`openLiveWorld`).
 * `schedules`, when given, is the world's decision queue, checked against its actors. A pack with no
 * behaviour policy (`PolicyFreePack`) runs the checks that read no policy. Total: the first refusal
 * is returned, never thrown.
 */
export function checkWholeWorld(
  state: WorldState,
  pack: WorldBehaviorPack | PolicyFreePack,
  schedules?: readonly unknown[],
): Refusal | undefined {
  if (!WORLD_KERNEL.ok) return WORLD_KERNEL.error;
  let things = 0;
  const ran = (check: string): void => {
    for (const listener of wholeWorldListeners) listener(check, things);
  };
  let whole: WorldState;
  try {
    whole = createWorldState(state);
  } catch (error) {
    return refusal(
      "invalid-input",
      error instanceof EnvironmentValidationError ? `partition.${error.path}` : "partition.state",
    );
  }
  things = whole.entities.length;
  ran("input.state-valid");
  if (policyFree(pack)) return checkRegistered(whole, pack, [], true, ran);
  try {
    validateWorldBehaviorPack(pack);
    prepareEcologyPolicy(pack.policy.ecology);
    validatedPacks.add(pack);
  } catch (error) {
    return error instanceof EnvironmentValidationError
      ? refusal("invalid-input", `pack.pack.${error.path}`, error.check)
      : refusal("invalid-input", "pack.pack");
  }
  ran("input.pack-valid");
  const policy = pack.policy;
  const encounterProblem = confrontationDisagreement(policy, whole);
  if (encounterProblem !== undefined)
    return refusal("invalid-input", `partition.${encounterProblem}`);
  ran("input.confrontations-match-policy");
  const scriptedProblem = scriptedCognitionDisagreement(policy, whole);
  if (scriptedProblem !== undefined)
    return refusal("invalid-input", `partition.${scriptedProblem}`);
  ran("input.scripted-cognition-matches-policy");
  if (schedules !== undefined) {
    try {
      validateDecisionQueue(
        whole,
        createScheduleQueue(schedules as readonly ScheduledItem<WorldScheduledPayload>[]),
        livingActorsOf(whole),
      );
    } catch {
      return refusal("invalid-input", "schedules");
    }
    ran("input.decision-queue");
  }
  return checkRegistered(whole, pack, schedules ?? [], false, ran);
}

/**
 * Runs the registered state checks (when `free`, only those that read no policy) over `whole` as an
 * act's input and its result would be checked, with no events; the first refusal is returned.
 */
function checkRegistered(
  whole: WorldState,
  pack: WorldBehaviorPack | PolicyFreePack,
  schedules: readonly unknown[],
  free: boolean,
  ran: (check: string) => void,
): Refusal | undefined {
  if (!WORLD_KERNEL.ok) return WORLD_KERNEL.error;
  const definition = WORLD_KERNEL.kernel.definition;
  const policy = pack.policy;
  const command = Object.freeze({
    commandId: "whole-world" as CommandId,
    type: EVERY_COMMAND,
    payload: Object.freeze({}),
  }) as unknown as WorldPrecondition["command"];
  const input = Object.freeze({
    pack: Object.freeze({ pack }),
    schedules,
  }) as unknown as WorldKernelInput;
  const context: WorldPrecondition = Object.freeze({
    input,
    command,
    payload: command.payload,
    state: whole,
    versions: undefined as unknown as WorldPrecondition["versions"],
  });
  const subject = Object.freeze({ payload: {}, initial: whole, state: whole, events: [] });
  const previousSurfaceStates = executing.surfaceStates;
  const previousPlace = executing.place;
  const previousActless = executing.actless;
  executing.surfaceStates = undefined;
  executing.place = undefined;
  executing.actless = free;
  try {
    return withProcessVerdicts(undefined, () =>
      withActivePolicy(policy, () => {
        for (const precondition of definition.preconditions.ordered(EVERY_COMMAND)) {
          const name = `${precondition.name}@${precondition.version}`;
          if (free && precondition.readsPolicy !== false) continue;
          let offending: string | undefined;
          try {
            offending = precondition.check(context);
          } catch {
            return refusal("check-error", "precondition", name);
          }
          if (offending !== undefined) return refusal("precondition-failed", offending, name);
          ran(name);
        }
        for (const invariant of definition.invariants.ordered(EVERY_COMMAND)) {
          const name = `${invariant.name}@${invariant.version}`;
          if (free && invariant.readsPolicy !== false) continue;
          let offending: string | undefined;
          try {
            offending = invariant.check(subject);
          } catch {
            return refusal("check-error", "invariant", name);
          }
          if (offending !== undefined) return refusal("invariant-violated", offending, name);
          ran(name);
        }
        return undefined;
      }),
    );
  } finally {
    executing.surfaceStates = previousSurfaceStates;
    executing.place = previousPlace;
    executing.actless = previousActless;
  }
}

/** A world a state check refuses, so its live world was not opened; `refusal` says which. */
export class WholeWorldRefused extends Error {
  constructor(readonly refusal: Refusal) {
    super(`the world is refused at ${refusal.path}${refusal.check ? ` (${refusal.check})` : ""}`);
    this.name = "WholeWorldRefused";
  }
}

/**
 * Opens a live world on a restart: from a state, or from rows such as a snapshot's, that its owner
 * did not keep live. Every state check runs over the whole of it once (`checkWholeWorld`), since
 * the acts that follow on a place check only their place. Throws `WholeWorldRefused`.
 */
export function openLiveWorld(
  source: WorldState | Parameters<typeof LiveWorld.fromRows>[0],
  pack: WorldBehaviorPack | PolicyFreePack,
  schedules?: readonly unknown[],
): LiveWorld {
  let live: LiveWorld;
  try {
    live =
      Symbol.iterator in Object(source)
        ? LiveWorld.fromRows(source as Parameters<typeof LiveWorld.fromRows>[0])
        : LiveWorld.from(source as WorldState);
  } catch {
    throw new WholeWorldRefused(refusal("invalid-input", "partition.state"));
  }
  const refused = checkWholeWorld(live.state, pack, schedules);
  if (refused !== undefined) throw new WholeWorldRefused(refused);
  return live;
}

/**
 * The existing pure transition seam, specialized to the first physical-behavior capability and
 * routed through the production registry, executor, reducers and invariants. Total: refusals are
 * returned, never thrown.
 */
export function executeWorldKernel(
  candidate:
    | WorldKernelInput
    | AuthoringKernelInput
    | ContainmentKernelInput
    | MovementKernelInput
    | PortalKernelInput
    | TellKernelInput
    | TeachKernelInput
    | LeadKernelInput
    | DemonstrateKernelInput,
  /** `live`: the world its owner keeps live; see `LiveWorld`. */
  options: ExecuteOptions<WorldState> = PRODUCTION,
): WorldKernelOutcome {
  const input = candidate as WorldKernelInput;
  // The executor's kept rows are held here until the world result is built too, so nothing after
  // the executor can refuse an act whose rows were kept.
  let held: StagedRows | undefined;
  // What the act read before it ran again on the whole state, and whether it read that.
  let tried: RowAccessReport | undefined;
  let readWhole = false;
  // Whether the act ran on a place, the live rows it reads, rather than on the whole state.
  let onPlace = false;
  // Whether that place could not take the act's changes, which only the whole state can.
  let placeRefused = false;
  let placeBefore: WorldState | undefined;
  // The space the act came to that its place did not hold, and what it is run again with.
  let needed: NeededRoom | undefined;
  let more: PlaceSeeds = {};
  // How many times a room was added to the place.
  let widened = 0;
  const moreFor = (
    outcome: Readonly<{ ok: true }> | Readonly<{ ok: false; error: Refusal }>,
  ): PlaceSeeds | "whole" | undefined => {
    const spaces = more.spaces ?? [];
    if (needed !== undefined && placeBefore !== undefined) {
      // Only a decision reads the world's food, water and shelters, wherever they are.
      const wants: PlaceSeeds = needed.deciding ? { ...more, sought: true } : more;
      if (needed.held) return wants;
      widened += 1;
      if (widened > 3) return "whole";
      const rooms = placeBefore.entities
        .filter(
          ({ actor: needs, movement }) =>
            needs !== undefined && (widened > 1 || movement?.status === "active"),
        )
        .map((actor) => actor.spaceId);
      return { ...wants, spaces: [...new Set([...spaces, needed.spaceId, ...rooms])] };
    }
    if (placeRefused) return more.timed === true ? "whole" : { ...more, timed: true };
    // A thing's position in the whole state's list is only known there.
    return !outcome.ok && outcome.error.path.startsWith("state.entities[") ? "whole" : undefined;
  };
  // Options are untrusted here too: a malformed value goes on to the executor, which refuses it.
  const given =
    typeof options === "object" && options !== null
      ? (options as Partial<ExecuteOptions<WorldState>>)
      : undefined;
  const live = given?.live;
  // Danger can affect residents absent from both the idle window and the round index.
  const canProject =
    live instanceof LiveWorld &&
    !input?.voting &&
    !input?.search?.map?.playerNeeds?.dangers?.some((d) => d.residents);
  const window = canProject && !given?.trial ? idleWindow(live, input) : undefined;
  let indexed =
    !window && canProject && live.holds(input?.partition?.state)
      ? residentIndexes.get(live)?.project(input)
      : undefined;
  function inputForPlace(): WorldKernelInput {
    if (!window && !indexed) return input;
    const { learnedCognition: _learned, ...rest } = input;
    const projected = { ...rest, schedules: indexed?.schedules ?? [] };
    idleInputs.set(projected, { named: indexed?.named ?? [], count: input.schedules.length });
    return projected;
  }
  // Outside production an act on a place is run on the whole state too, and must agree with it.
  const checked = given?.mode === "development" || given?.mode === "test";
  const hold = (staged: StagedRows): StagedRows => {
    held = staged;
    return Object.freeze({
      commit: () => staged.report(),
      rollback: () => {
        held = undefined;
        return staged.rollback();
      },
      report: () => staged.report(),
    });
  };
  const placeOf =
    !input?.voting && typeof live?.place === "function" ? live.place.bind(live) : undefined;
  const holding: ExecuteOptions<WorldState> =
    live === undefined
      ? options
      : Object.freeze({
          ...options,
          live: Object.freeze({
            get state() {
              readWhole = true;
              return live.state;
            },
            get fingerprint() {
              return live.fingerprint;
            },
            holds: (state: WorldState): boolean =>
              typeof live.holds === "function" ? live.holds(state) : state === live.state,
            ...(typeof live.version === "function" ? { version: () => live.version!() } : {}),
            stage: (next: WorldState): StagedRows => hold(live.stage(next)),
            ...(placeOf === undefined
              ? {}
              : {
                  place: (seeds: PlaceSeeds): LivePlace<WorldState> | undefined => {
                    const place = placeOf({
                      ...seeds,
                      ...more,
                      spaces: [...(seeds.spaces ?? []), ...(more.spaces ?? [])],
                    });
                    if (place === undefined) return undefined;
                    onPlace = place.whole !== true;
                    placeBefore = onPlace ? place.state : undefined;
                    return Object.freeze({
                      state: place.state,
                      ...(place.whole === true
                        ? { whole: true }
                        : {
                            elsewhere: place.elsewhere!,
                            rooms: place.rooms!,
                            sought: place.sought === true,
                          }),
                      release: () => place.release(),
                      stage: (next: WorldState): StagedPlace<WorldState> => {
                        let staged: StagedPlace<WorldState>;
                        try {
                          staged = place.stage(next);
                        } catch (error) {
                          placeRefused =
                            error instanceof StagingFailed && error.failure instanceof NotOnAPlace;
                          throw error;
                        }
                        return Object.freeze({ ...hold(staged), state: staged.state });
                      },
                    });
                  },
                }),
          } satisfies LiveRows<WorldState>),
        });
  /** A refusal with everything the act read: every row, when it was refused with the whole state read. */
  const reported = (refused: Extract<WorldKernelOutcome, { ok: false }>): typeof refused => {
    let last = refused.access;
    if (last === undefined && readWhole)
      try {
        last = live?.wholeRead?.();
      } catch {
        // Rows that cannot be opened, which is why the act was refused, name nothing.
      }
    last ??= NOTHING_READ;
    const access = readBefore(tried, last);
    return Object.freeze(access === NOTHING_READ ? refused : { ...refused, access });
  };
  /**
   * The same act on the whole state, for an act on a place to be compared with. The input may name
   * the live world by its stand-in, so it is given the whole state the act began from.
   */
  const onWhole = (): WorldKernelOutcome =>
    executeWorldKernel(
      {
        ...input,
        partition: { ...input.partition, state: live!.state },
      } as typeof candidate,
      { mode: given!.mode as ExecuteOptions["mode"] },
    );
  try {
    if (!WORLD_KERNEL.ok) return Object.freeze({ ok: false, error: WORLD_KERNEL.error });
    const kernel = WORLD_KERNEL.kernel;
    const policy = policyOf(input);
    const verdicts =
      (policy?.processes?.length ?? 0) > 0
        ? new Map<CommandId, ValidatedProcessVerdict>()
        : undefined;
    const execute = (on: ExecuteOptions<WorldState>) => {
      const previousSurfaceStates = executing.surfaceStates;
      executing.surfaceStates = policy?.surfaces === undefined ? undefined : new Map();
      // A process's command runs inside the act that found it due, on the same place.
      const previousPlace = executing.place;
      if (live !== undefined) executing.place = undefined;
      try {
        return withProcessVerdicts(verdicts, () =>
          withActivePolicy(policy, () =>
            withReductions(() => kernel.execute(on.live?.place ? inputForPlace() : input, on)),
          ),
        );
      } finally {
        needed = live === undefined ? undefined : executing.place?.needed;
        executing.surfaceStates = previousSurfaceStates;
        executing.place = previousPlace;
      }
    };
    let outcome = execute(holding);
    // Only commit a complete projection with unchanged decisions. If the step needs
    // more context, its continuation and schedule mutations belong to the full queue.
    if (
      indexed &&
      (!outcome.ok || !outcome.result.extra?.complete || outcome.result.scheduleMutations.length)
    ) {
      const access = held?.rollback() ?? (outcome.ok ? undefined : outcome.access);
      if (access) tried = readBefore(tried, access);
      held = undefined;
      indexed = undefined;
      onPlace = false;
      placeRefused = false;
      outcome = execute(holding);
    }
    // An act that turned out to touch more than its place held runs again on what it touches: the
    // room it came to, then with the room of everyone it may come to. Only one refused for a row no
    // place can say runs on the whole state.
    while (onPlace) {
      const wants = moreFor(outcome);
      if (wants === undefined) break;
      const access =
        held === undefined ? (outcome.ok ? undefined : outcome.access) : held.rollback();
      if (access !== undefined) tried = readBefore(tried, access);
      held = undefined;
      onPlace = false;
      placeRefused = false;
      if (wants === "whole") {
        placeBefore = undefined;
        const { place: _place, ...whole } = holding.live!;
        outcome = execute(Object.freeze({ ...holding, live: Object.freeze(whole) }));
      } else {
        more = wants;
        outcome = execute(holding);
      }
    }
    if (!outcome.ok) {
      outcome = reported(outcome);
      // A state that is not the live world's own has no whole to be compared with.
      if (onPlace && checked && holding.live?.holds?.(input.partition.state)) {
        const whole = onWhole();
        if (whole.ok || canonicalSerialize(whole.error) !== canonicalSerialize(outcome.error))
          return Object.freeze({
            ...outcome,
            error: refusal("invalid-input", "options.live.place"),
          });
      }
      return outcome;
    }
    const result = outcome.result;
    const extra = result.extra;
    if (extra === undefined) throw new RefusalSignal(refusal("handler-failed", "handler"));
    const from = input.partition.state;
    // Fields are read one by one, never spread, so an act on a place leaves its whole state to be
    // put together when someone reads it.
    const fields = {
      events: result.events as readonly WorldSemanticEvent[],
      scheduleMutations: result.scheduleMutations as readonly WorldScheduleMutation[],
      projectionDelta: onPlace
        ? (undefined as unknown as WorldKernelResult["projectionDelta"])
        : result.projectionDelta,
      decisionDrafts: result.decisionDrafts as readonly DecisionDraft<DecisionTrace>[],
      evidenceDrafts: result.evidenceDrafts,
      updatedRandomState: result.updatedRandomState,
      state: onPlace ? (undefined as unknown as WorldState) : result.state,
      ...("access" in result ? { access: undefined as unknown as RowAccessReport } : {}),
      ...(extra.utilityDecisions ? { utilityDecisions: extra.utilityDecisions } : {}),
      ...(extra.utilityInputs ? { utilityInputs: extra.utilityInputs } : {}),
      schedules: window ? input.schedules : (indexed?.queue ?? extra.schedules),
      complete: extra.complete,
      ...(extra.complete
        ? {}
        : {
            continuation: Object.freeze({
              schemaVersion: 1 as const,
              tenantId: from.tenantId,
              worldId: from.worldId,
              timelineId: from.timelineId,
              partitionId: from.partitionId,
              inputIdentity: extra.inputIdentity,
              // A trial leaves the live rows as they were, so its own state says where it stopped.
              stateIdentity: continuationIdentity(
                (given?.trial === true ? undefined : live?.fingerprint) ??
                  worldFingerprint(result.state),
                extra.schedules,
              ),
              commandId: (input.input as { command: WorldCommand }).command.commandId,
              targetTime: (input.input as { command: WorldCommand }).command.payload.targetTime,
              packHash: input.pack.pack.contentHash,
              policyVersion: input.pack.pack.policy.version,
              // Each event moves the revision on by one.
              expectedRevision: from.revision + BigInt(result.events.length),
              stage: extra.stage,
            }),
          }),
    };
    const access =
      "access" in result
        ? { access: () => readBefore(tried, result.access as RowAccessReport) }
        : ({} as Readonly<Record<string, never>>);
    const built: WorldKernelOutcome = Object.freeze({
      ok: true,
      result: onPlace
        ? lazily<WorldKernelResult>(
            fields as WorldKernelResult,
            { ...access, state: () => result.state, projectionDelta: () => result.projectionDelta },
            { place: placeBefore as WorldState },
          )
        : "access" in result
          ? lazily<WorldKernelResult>(fields as WorldKernelResult, access)
          : Object.freeze(fields),
    });
    if (onPlace && checked) {
      const whole = onWhole();
      const { access: _access, ...kept } = built.result;
      if (
        !whole.ok ||
        canonicalSerialize(withoutCaptured(kept)) !==
          canonicalSerialize(withoutCaptured(whole.result))
      )
        throw new RefusalSignal(refusal("invalid-input", "options.live.place"));
    }
    held?.commit();
    held = undefined;
    const deadline = window ?? extra.deadline;
    if (deadline && live instanceof LiveWorld && !given?.trial && extra.complete && onPlace)
      rememberDeadline(live, live.current, input, fields.schedules, deadline);
    return built;
  } catch (error) {
    const refused =
      error instanceof RefusalSignal ? error.refusal : refusal("invalid-input", "input");
    const access = held?.rollback();
    return reported(
      access === undefined ? { ok: false, error: refused } : { ok: false, error: refused, access },
    );
  }
}
