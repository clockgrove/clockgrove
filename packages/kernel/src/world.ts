import {
  type AttributionEnvelope,
  type AuthoringCommandType,
  BELIEF_RELATIONS,
  type BeliefRelation,
  type ChangesetCommandEffect,
  type CommandEnvelope,
  type CommandId,
  type CompiledPolicyProposal,
  type DeterministicIdSource,
  decodeAttributionEnvelope,
  decodeOpaqueId,
  isAuthoringCommandType,
  type ObjectId,
  type ScheduleId,
  type SimTimeMs,
  type SpaceId,
} from "@clockgrove/contracts";
import {
  type AuthoredAssetBinding,
  type AuthoredComponentChange,
  type AuthoredMove,
  type AuthoredPortal,
  type AuthoredRuleChange,
  type AuthoredSpaceChange,
  type AuthoringDefinitions,
  applyAuthoredComponent,
  applyAuthoredMove,
  applyAuthoredSpace,
  applyStructuralRelationship,
  authoredAsset,
  authoredComponent,
  authoredEntity,
  authoredPortal,
  authoredRelationship,
  authoredRemovalId,
  authoredSchedule,
  authoredSeedTransfer,
  authoredSuccessor,
  type BoundaryExchange,
  type BoundaryExchangePayload,
  boundaryExchangeDisagreement,
  CONFRONTATION_COMMAND_DEFINITIONS,
  CONTAINMENT_COMMAND_TYPES,
  CONTAINMENT_PAYLOAD_SCHEMAS,
  type CompiledAuthoringCommand,
  type ContainmentCommand,
  type ContainmentCommandType,
  type ContainmentPayload,
  type CrossingRecord,
  classifyRainChange,
  closedWorldRefusal,
  confrontationDisagreement,
  confrontationRefusal,
  coverIntervals,
  createWorldState,
  cropSpent,
  currentInside,
  type DecisionTrace,
  declaredPlantsAmong,
  decodeAuthoredMove,
  decodeAuthoredRain,
  decodeAuthoredRule,
  decodeAuthoredSpace,
  decodeConfrontationPayload,
  deriveComfort,
  deriveEnvironmentState,
  distanceFloor,
  dueSurfaceCrossings,
  type EcologyPolicy,
  EnvironmentValidationError,
  ecologyDisagreement,
  ecologyPlaceDisagreement,
  ecologySpoils,
  entityIsActive,
  environmentDisagreement,
  expectedCrossings,
  fixedPoint,
  type InstalledSuccessorPolicy,
  isRegionCrossing,
  isVisitorTradeOffer,
  isWorkAction,
  type LearnedCognition,
  LIFECYCLE_MAX_ENTRIES,
  LIFECYCLE_MAX_LINEAGE,
  lifecycleDisagreement,
  lifecycleForKind,
  MAX_OPEN_TRADES,
  MOVEMENT_COMMAND_TYPES,
  type MovementCommand,
  type MovementCommandType,
  type MovementInterruptPayload,
  type MovementRecord,
  movementCompletionTime,
  type NamedRandomState,
  nextProcessTime,
  openPlotHolderInPlace,
  type PlotClearPayload,
  type PlotDeclaration,
  type PlotGrantPayload,
  type PlotHarvestPayload,
  type PlotUse,
  type PlotWaterPayload,
  PORTAL_COMMAND_TYPES,
  type PortalCommand,
  type PortalCommandType,
  type PortalTogglePayload,
  parsePortalPayload,
  pendingPortalSteps,
  planConfrontation,
  planSettlement,
  planSurfaceCrossing,
  planSurfaceInteraction,
  planSurfaceNotices,
  planSurfaceRainSettlement,
  planSurfaceRepair,
  planSurfaceTraffic,
  plantStageIndex,
  plotAllows,
  plotDisagreement,
  portalIsOpen,
  positionAt,
  prepareEcologyPolicy,
  purchaseCommandId,
  RESOURCE_KINDS,
  ROUTINE_REPERTOIRE_KINDS,
  type RoutineCandidate,
  reduceSurfaceTraffic,
  reduceWorldEvent,
  regionsContaining,
  removableLifecycleDead,
  type StructuralRelationshipChange,
  type SurfaceInteractPayload,
  type SurfaceRainHold,
  type SurfaceRainSettlement,
  type SurfaceRepairPayload,
  sameCoordinates,
  scriptedCognitionDisagreement,
  shelterMatches,
  shelterReflexThreshold,
  surfaceDisagreement,
  surfaceRainHold,
  THRESHOLD_QUANTITIES,
  type TradeAcceptPayload,
  type TradeDeclinePayload,
  type TradeOffer,
  type TradeOfferPayload,
  tradeDisagreement,
  validateLearnedCognition,
  validateNamedRandomState,
  validateWorldBehaviorPack,
  validateWorldState,
  visitorTradeHolder,
  type WaterDrawPayload,
  WORLD_COMMAND_DEFINITIONS,
  WORLD_MAX_THINGS,
  type WorkActionKind,
  type WorldBehaviorPack,
  type WorldBehaviorPolicy,
  type WorldCommandType,
  type WorldEntity,
  type WorldEvent,
  type WorldNeeds,
  type WorldPromise,
  type WorldState,
  wellbeingDisagreement,
  workResident,
  worldEventVersion,
  worldProcessDisagreement,
} from "@clockgrove/domain";
import { isBroughtArchetype } from "./brought.js";
import { canonicalSerialize } from "./canonical.js";
import { createDeterministicIdSource } from "./deterministic-id.js";
import { createKernel, type ExecuteOptions, type Kernel, lazily } from "./execute/executor.js";
import {
  invalid,
  type Refusal,
  RefusalSignal,
  type RegistrationResult,
  refusal,
  registrationRefusal,
} from "./execute/refusal.js";
import {
  CheckRegistry,
  type CommandRegistration,
  CommandRegistry,
  type HandlerContext,
  type HandlerOutput,
  type InvariantContext,
  type NamedCheck,
  type PreconditionContext,
} from "./execute/registry.js";
import { lifecycleScheduleId, lifecycleSuccessorId } from "./lifecycle/ids.js";
import {
  CONCEPTION_DECISION_KIND,
  type ConceptionDecision,
  type LifecyclePlan,
  nextLifecycleTime,
  planLifecycleAt,
} from "./lifecycle/plan.js";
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
import { PORTAL_OWNER, registerWorldReducers, WORLD_OWNER } from "./reducers/world.js";
import type { ContinuousSystem } from "./scheduler/catch-up.js";
import {
  CATCH_UP_ENGINE_VERSION,
  type CatchUpRegistry,
  catchUpSchedules,
} from "./scheduler/catch-up.js";
import {
  cancelSchedule,
  createScheduleQueue,
  type ScheduledItem,
  type ScheduleQueue,
  upsertSchedule,
} from "./scheduler.js";
import { impossibleSelections } from "./selection.js";
import { guardDomain, parseMovementPayloadAtBoundary } from "./spatial/boundary.js";
import {
  type DwellPayload,
  dwellChanges,
  dwellHolds,
  isDwellItem,
  remainedPayload,
  validateDwellItem,
} from "./spatial/dwell.js";
import type { SpatialIndexFactory } from "./spatial/index-port.js";
import {
  crossingEvent,
  type MovementRuntime,
  movementIdFor,
  movementPreconditionPath,
  runMovementHandler,
} from "./spatial/movement.js";
import {
  PORTAL_CHECKS,
  type PortalCheck,
  portalPreconditionPath,
  runPortalUse,
} from "./spatial/portal.js";
import { createQuadtreeSpatialIndex } from "./spatial/quadtree.js";
import {
  createGrowthSystem,
  createWaterSystem,
  type EcologyHolderInit,
  type EcologyPlantInit,
  type EcologyRunOptions,
  type EcologyWaterInit,
  growthSnapshotOf,
  growthSystemState,
  waterSnapshotOf,
  waterSystemState,
} from "./systems/ecology/index.js";
import {
  createEnvironmentRun,
  type EnvironmentGroup,
  type EnvironmentRun,
} from "./systems/environment/index.js";
import { createDecisionRegistry } from "./systems/environment/run.js";
import {
  actorPosition,
  type CapturedUtilityDecision,
  createMovementSystem,
  PLAN_MATCHES_ACTION_CHECK,
  PLANNING_REQUEST_KIND,
  type PlanningRequest,
  planFor,
  reachedInPlace,
  UTILITY_SCORER,
  UTILITY_SCORER_VERSION,
  utilityPlanDisagreement,
  utilityRegistryIdentity,
} from "./systems/utility/index.js";
import {
  type RoutineSelection,
  selectUtility,
  type UtilityAnswer,
  type UtilityDecisionResolution,
  utilityAnswerAt,
} from "./systems/utility/live.js";
import { coversWalk, isProtectiveFamilyRefuge, rainProtectionOf } from "./systems/utility/score.js";
import type { WorkCommand } from "./systems/utility/work.js";
import {
  createWellbeingSystem,
  wellbeingSnapshotOf,
  wellbeingSystemState,
} from "./systems/wellbeing/index.js";
import type {
  DecisionDraft,
  KernelStimulus,
  KernelTransitionInput,
  KernelTransitionResult,
  ProjectionDelta,
  ScheduledKernelInput,
  ScheduleMutation,
  SemanticEventDraft,
} from "./transition.js";

export type { UtilityAnswer, UtilityDecisionResolution } from "./systems/utility/live.js";

export interface WorldCommandPayload {
  readonly schemaVersion: 1 | 2;
  readonly targetTime: SimTimeMs;
  readonly maxInputs: number;
  readonly maxEvents: number;
  readonly rainIntensity?: number;
  /** `world.advance` only: move time without integrating every actor and plant at the target. */
  readonly lazy?: true;
}
export type WorldCommand = CommandEnvelope<WorldCommandType, WorldCommandPayload>;
export interface WorldDecisionPayload {
  readonly schemaVersion: 1;
  readonly objectId: ObjectId;
}
/** A `world.decision` payload, or the payload of a keyed remain-in-region schedule. */
export type WorldScheduledPayload = WorldDecisionPayload | DwellPayload;
export interface WorldContinuation {
  readonly schemaVersion: 1;
  readonly tenantId: WorldState["tenantId"];
  readonly worldId: WorldState["worldId"];
  readonly timelineId: WorldState["timelineId"];
  readonly partitionId: WorldState["partitionId"];
  /** Exact canonical bindings, not claimed cryptographic hashes. */
  readonly inputIdentity: string;
  readonly stateIdentity: string;
  readonly commandId: CommandId;
  readonly targetTime: SimTimeMs;
  readonly packHash: string;
  readonly policyVersion: string;
  readonly expectedRevision: bigint;
  readonly stage: "scheduled" | "finalize";
}
export interface WorldKernelInput
  extends KernelTransitionInput<
    WorldState,
    KernelStimulus<WorldCommand>,
    WorldBehaviorPolicy,
    WorldBehaviorPack
  > {
  /** The participant’s authorized space, supplied by the command owner for settlement. */
  readonly authorizedSpaceId?: SpaceId;
  /** Set by the authoring application only for a locked child timeline. */
  readonly branchAuthoringAuthorized?: true;
  /** Set only after the ordinary journal validates a fresh live weather promotion. */
  readonly livePromotionAuthorized?: true;
  readonly branchAuthoringDefinitions?: AuthoringDefinitions;
  readonly branchPriorRule?: AuthoredRuleChange;
  readonly attribution: AttributionEnvelope;
  readonly schedules: ScheduleQueue<WorldScheduledPayload>;
  readonly continuation?: WorldContinuation;
  /**
   * Non-canonical, rebuildable index adapter used to narrow movement region candidates. It is never
   * hashed, persisted or part of canonical data; the default is the loose quadtree.
   */
  readonly spatialIndexFactory?: SpatialIndexFactory;
  /**
   * The actor-private learned beliefs and episodes the caller settled before this call, fixed for
   * the call and given to routine decisions beside the scripted ones. Never part of state or
   * hashes; absent means none.
   */
  readonly learnedCognition?: LearnedCognition;
  /** Ask for the private inputs of committed utility drafts, in the same routine-draft order. */
  readonly retainUtilityInputs?: true;
  /** Host answers in matching point order for this call. Null means unavailable. */
  readonly utilityAnswers?: readonly UtilityAnswer[];
  /** Verified against the durable run evaluation by the command transaction. */
  readonly policyProposalAuthorized?: boolean;
  /** An original full perception read by the owner for this recipient and invitation. */
  readonly witnessedLead?: WitnessedLead;
}
export type WorldSemanticEvent = WorldEvent & SemanticEventDraft;

/** The actors with needs, which `world.actor-bound@1` keeps within `LIFECYCLE_MAX_ENTRIES`. */
function gestatingCount(state: WorldState) {
  let pending = 0;
  for (const entry of state.lifecycle?.entries ?? []) if (entry.gestation !== null) pending++;
  return pending;
}

function actorCount(state: WorldState) {
  let actors = 0;
  for (const entity of state.entities) if (entity.needs !== undefined) actors++;
  return actors;
}

/** `resource.quantity-conservation`, the kernel invariant that no resource quantity appears or vanishes without a cause. */
export const RESOURCE_CONSERVATION_INVARIANT = "resource.quantity-conservation";
export const RESOURCE_CONSERVATION_VERSION = 1;
export type WorldScheduleMutation = ScheduleMutation<WorldScheduledPayload> &
  Readonly<{ item?: ScheduledItem<WorldScheduledPayload> }>;
export interface WorldKernelResult
  extends KernelTransitionResult<
    WorldSemanticEvent,
    WorldScheduleMutation,
    ProjectionDelta<WorldState>,
    DecisionDraft<DecisionTrace>
  > {
  readonly state: WorldState;
  readonly schedules: ScheduleQueue<WorldScheduledPayload>;
  readonly complete: boolean;
  readonly utilityInputs?: readonly CapturedUtilityDecision[];
  readonly utilityDecisions?: readonly UtilityDecisionResolution[];
  readonly continuation?: WorldContinuation;
  /** The rows the act read and changed, on an act over a `LiveWorld`; recorded, decides nothing. */
  readonly access?: RowAccessReport;
  /**
   * The place an act on part of a `LiveWorld` ran on, as it stood before the act; absent when it ran
   * on the whole state. What follows from the act's events can be read from it, without the rest.
   * It is no part of the act's result: no spread or comparison of results holds it.
   */
  readonly place?: WorldState;
}
/** Refusals are stable `{ code, path, check? }` envelopes; they never carry exception text. */
export type WorldKernelOutcome =
  | Readonly<{ ok: true; result: WorldKernelResult }>
  | Readonly<{ ok: false; error: Refusal; access?: RowAccessReport }>;
const MAX_TIME = (1n << 63n) - 1n;
const WETNESS_SCALE = 100_000_000n;
/**
 * The events of the world time a movement or portal command passes (see `runWorld`): the events
 * `world.advance` emits for its time, other than `time.advanced`.
 */
const WORLD_TIME_TYPES: readonly string[] = Object.freeze([
  "social.promise-expired",
  "environment.phase-changed",
  "weather.transitioned",
  "exposure.threshold-crossed",
  "resource.spoiled",
  "resource.appeared",
  "resource.weather-integrated",
  "surface.band-crossed",
  "surface.carried-drained",
  "process.command-attempted",
  "resource.transferred",
  "growth.integrated",
  "growth.stage-changed",
  "needs.changed",
  "wellbeing.integrated",
  "needs.threshold-crossed",
  "comfort.changed",
  "health.threshold-crossed",
  "lifecycle.died",
  "lifecycle.successor-intended",
  "lifecycle.stage-changed",
  "lifecycle.gestation-milestone",
  "lifecycle.born",
  "lifecycle.conceived",
  "routine.selected",
  "location.changed",
  "resource.consumed",
  "needs.relieved",
  "movement.started",
  "movement.replanned",
  "movement.interrupted",
  "movement.completed",
  "movement.region-entered",
  "movement.region-exited",
  "movement.region-remained",
  "movement.portal-crossed",
]);
// Enforced by the resource event-authority invariant. Weather has no process-event exception.
const WORLD_COMMAND_AUTHORITY_EVENTS: readonly string[] = Object.freeze([
  "social.promise-expired",
  "weather.changed",
  "needs.changed",
  "routine.selected",
  "time.advanced",
  "environment.phase-changed",
  "weather.transitioned",
  "exposure.threshold-crossed",
  "resource.weather-integrated",
  "surface.band-crossed",
  "surface.carried-drained",
  "resource.spoiled",
  "growth.stage-changed",
  "growth.integrated",
  "wellbeing.integrated",
  "needs.threshold-crossed",
  "comfort.changed",
  "health.threshold-crossed",
  "movement.started",
  "movement.region-entered",
  "movement.region-exited",
  "movement.region-remained",
  "movement.portal-crossed",
  "movement.interrupted",
  "movement.replanned",
  "movement.completed",
  "resource.consumed",
  "location.changed",
  "needs.relieved",
  "lifecycle.conceived",
  "lifecycle.gestation-milestone",
  "lifecycle.born",
  "lifecycle.stage-changed",
  "lifecycle.died",
  "lifecycle.successor-intended",
]);
/** The crossings a moving command's handler emits for its mover. */
const CROSSING_TYPES: readonly string[] = Object.freeze([
  "movement.region-entered",
  "movement.region-exited",
  "movement.region-remained",
  "movement.portal-crossed",
]);
/** The events of the mover's own movement that each moving command owns. */
const OWN_MOVEMENT_TYPES: Readonly<Record<MovementCommandType | "portal.use", readonly string[]>> =
  Object.freeze({
    "movement.start": ["movement.started", "movement.completed"],
    "movement.interrupt": ["movement.interrupted"],
    "movement.replan": ["movement.replanned", "movement.completed"],
    "portal.use": ["movement.started", "movement.completed"],
  });
/**
 * The entity fields each event a moving command journals may change on the object its `objectId`
 * names (`movement.scope@5`). An event type not listed changes no entity field: its state, if any,
 * lives in the world's wellbeing, lifecycle, ecology or environment records. `lifecycle.born` adds
 * the entity its `childId` names instead.
 */
const MOVING_ENTITY_FIELDS: Readonly<Record<string, readonly (keyof WorldEntity)[]>> =
  Object.freeze({
    "needs.changed": ["needs"],
    "needs.relieved": ["needs"],
    "resource.spoiled": ["resource"],
    "resource.appeared": ["resource"],
    "resource.weather-integrated": ["resource"],
    "growth.stage-changed": ["resource"],
    "resource.consumed": ["resource"],
    "routine.selected": ["selectedAction"],
    "location.changed": ["locationId"],
    "lifecycle.died": ["lifecycle"],
    "movement.started": ["movement"],
    "movement.region-entered": ["movement"],
    "movement.region-exited": ["movement"],
    "movement.portal-crossed": ["movement"],
    "movement.replanned": ["movement", "pose"],
    "movement.interrupted": ["movement", "pose"],
    "movement.completed": ["movement", "pose"],
  });
/**
 * Two actors may consume together, and two declared processes may transfer identical payloads.
 * Process transfer identity and adjacency are checked by `process.journaled-commands@1`.
 */
const REPEATABLE_MOVING_TYPES: ReadonlySet<string> = new Set([
  "resource.consumed",
  "resource.transferred",
]);
/** The movement events that begin, change or end one mover's movement (not its crossings). */
const MOVEMENT_LIFECYCLE_TYPES: ReadonlySet<string> = new Set([
  "movement.started",
  "movement.replanned",
  "movement.interrupted",
  "movement.completed",
]);
/** The events a movement or portal command's own handler may emit. */
function handlerTypes(command: string): readonly string[] {
  if (command === "portal.open") return ["portal.opened"];
  if (command === "portal.close") return ["portal.closed"];
  return [
    ...(OWN_MOVEMENT_TYPES[command as keyof typeof OWN_MOVEMENT_TYPES] ?? []),
    ...CROSSING_TYPES,
  ];
}
/**
 * The world time a moving command may pass (`movement.passed-time@2`): at most one decision interval
 * of the world policy, and no more events or decisions than one `world.advance` call.
 */
const PASSED_TIME_CHECK = "movement.passed-time";
const PASSED_TIME_VERSION = 2;
/** The event budget of one `world.advance` call (its payload's ceiling), and of one moving command. */
const MAX_EVENTS_PER_CALL = 4096;
/** The decision budget of one `world.advance` call (its payload's ceiling), and of one moving command. */
const MAX_INPUTS_PER_CALL = 1024;

const ENVIRONMENT_CHECK = "environment.state-matches-policy";
const ECOLOGY_CHECK = "ecology.state-matches-policy";
const SURFACE_CHECK = "surface.state-matches-policy";
const WELLBEING_CHECK = "wellbeing.state-matches-policy";
const LIFECYCLE_CHECK = "lifecycle.state-matches-policy";
const FIRST_DUE_CHECK = "world.decision.first-due";
/** A scheduled decision runs one `world.advance` step with this event budget. */
const SCHEDULED_MAX_EVENTS = 4096;
/**
 * Invariant subjects carry no pack, so the policy of the call being executed is held here for the
 * synchronous duration of that call only (set and restored by `withActivePolicy`).
 */
let activePolicy: WorldBehaviorPolicy | undefined;

interface ValidatedProcessVerdict {
  readonly scope: string;
  readonly revision: bigint;
  readonly at: SimTimeMs;
  readonly payload: string;
  readonly refusal: Refusal | undefined;
}
function processWorldIdentity(state: WorldState): string {
  return canonicalSerialize([state.tenantId, state.worldId, state.timelineId, state.partitionId]);
}

let activeProcessVerdicts: Map<CommandId, ValidatedProcessVerdict> | undefined;

/** The events `surface.journaled` checks against the state before them. */
function surfaceChecked(type: string): boolean {
  return (
    type.startsWith("surface.") ||
    type === "lifecycle.died" ||
    type === "weather.changed" ||
    type === "weather.transitioned" ||
    type === "movement.region-entered"
  );
}
/**
 * The working state before each surface-checked event the call being executed emitted, by its
 * revision, so `surface.journaled` need not replay the command's events again (each replayed
 * event validates the whole state twice). Like the process verdicts it lives for one
 * `executeWorldKernel` call only; standalone verification has none and replays every event.
 */
let activeSurfaceStates: Map<bigint, WorldState> | undefined;

/**
 * Whether the act being executed runs on a place, part of the live world, rather than on the whole
 * state. A check that would compare a whole declared list with the state then compares only what the
 * place holds; the whole comparison runs when a world is born or restarted (`checkWholeWorld`).
 */
let activePlace = false;

/**
 * Whether the state checks are running over a world with no behaviour policy (`checkWholeWorld` with
 * a `PolicyFreePack`). Such a world runs no acts, so nothing will integrate its actors' needs later:
 * they must already be integrated through its clock. An act's checks keep lazy integration.
 */
let activeActless = false;

function withProcessVerdicts<T>(
  verdicts: Map<CommandId, ValidatedProcessVerdict> | undefined,
  run: () => T,
): T {
  const previous = activeProcessVerdicts;
  activeProcessVerdicts = verdicts;
  try {
    return run();
  } finally {
    activeProcessVerdicts = previous;
  }
}

function withActivePolicy<T>(policy: WorldBehaviorPolicy | undefined, run: () => T): T {
  const previous = activePolicy;
  activePolicy = policy;
  try {
    return run();
  } finally {
    activePolicy = previous;
  }
}

function policyOf(input: unknown): WorldBehaviorPolicy | undefined {
  try {
    const policy = (input as WorldKernelInput).pack.pack.policy;
    return typeof policy === "object" && policy !== null ? policy : undefined;
  } catch {
    return undefined;
  }
}

interface WorldHandlerExtra {
  readonly utilityInputs?: readonly CapturedUtilityDecision[];
  readonly utilityDecisions?: readonly UtilityDecisionResolution[];
  readonly schedules: ScheduleQueue<WorldScheduledPayload>;
  readonly complete: boolean;
  readonly stage: WorldContinuation["stage"];
  readonly inputIdentity: string;
}

export type AuthoringKernelInput = Omit<WorldKernelInput, "input"> & {
  readonly input: KernelStimulus<
    CommandEnvelope<AuthoringCommandType, CompiledAuthoringCommand["payload"]>
  >;
};

export type ContainmentKernelInput = Omit<WorldKernelInput, "input"> & {
  readonly input: KernelStimulus<ContainmentCommand>;
};

export type MovementKernelInput = Omit<WorldKernelInput, "input"> & {
  readonly input: KernelStimulus<MovementCommand>;
};

export type PortalKernelInput = Omit<WorldKernelInput, "input"> & {
  readonly input: KernelStimulus<PortalCommand>;
};

export interface WitnessedLead {
  readonly movementId: string;
  readonly recipientId: string;
  readonly guideId: string;
  readonly invitationId: string;
}

export interface InvitePayload {
  readonly schemaVersion: 1;
  readonly recipientId: string;
  readonly destinationId: string;
}
export interface FollowPayload {
  readonly schemaVersion: 1;
  readonly guideId: string;
  readonly invitationId: string;
}
export interface RefusePayload extends FollowPayload {
  readonly reason: string;
}
export interface WaitPayload {
  readonly schemaVersion: 1;
}
export type LeadPayload = InvitePayload | FollowPayload;

export type LeadKernelInput = Omit<WorldKernelInput, "input"> & {
  readonly input: KernelStimulus<CommandEnvelope<"social.lead", LeadPayload>>;
};

export type DemonstrateKernelInput = Omit<WorldKernelInput, "input"> & {
  readonly input: KernelStimulus<CommandEnvelope<"social.demonstrate", DemonstratePayload>>;
};

export type TeachKernelInput = Omit<WorldKernelInput, "input"> & {
  readonly input: KernelStimulus<CommandEnvelope<"social.teach", TeachPayload>>;
};

export type TellKernelInput = Omit<WorldKernelInput, "input"> & {
  readonly input: KernelStimulus<CommandEnvelope<"social.tell", TellPayload>>;
};

type WorldContext = HandlerContext<WorldState, WorldKernelInput, WorldEvent>;

/**
 * The needs actors that are still alive. Without lifecycle state nothing ever dies, so every needs
 * actor is returned and non-lifecycle behavior is unchanged.
 */
function livingActorsOf(state: WorldState): WorldEntity[] {
  return state.entities.filter(
    (entity) =>
      entity.needs !== undefined &&
      (state.lifecycle === undefined || entity.lifecycle?.status !== "dead"),
  );
}

/** Initializes explicit, owned scheduling state; callers retain it alongside the physical projection. */
export function createWorldSchedules(
  state: WorldState,
  pack: WorldBehaviorPack,
  ids: DeterministicIdSource,
): ScheduleQueue<WorldScheduledPayload> {
  const canonical = createWorldState(state);
  validateWorldBehaviorPack(pack);
  return createScheduleQueue(
    livingActorsOf(canonical).map((entity, index) => {
      const source = createDeterministicIdSource({ ...ids.seed, eventIndex: index });
      return decisionSchedule(
        canonical,
        entity.objectId,
        source.next("ScheduleId"),
        canonical.simulationTime,
      );
    }),
  );
}

/**
 * The packs validated whole already, each with what an act reads of its ecology prepared. A pack is
 * immutable once validated, so an act validates and prepares each pack once, not once per act, and
 * its cost never grows with what the pack declares (#1964). `checkWholeWorld` validates whole again.
 */
const validatedPacks = new WeakSet<WorldBehaviorPack>();

function validatePackOnce(pack: WorldBehaviorPack): void {
  if (validatedPacks.has(pack)) return;
  validateWorldBehaviorPack(pack);
  prepareEcologyPolicy(pack.policy.ecology);
  validatedPacks.add(pack);
}

/** Full-input validation that precedes the registry-driven checks; refusals are `invalid-input`. */
let decisionRegistry: CatchUpRegistry | undefined;

/**
 * The scheduled input the catch-up engine dispatches for one `world.decision` item: the exact
 * `ScheduledKernelInput` (and engine command id) a caller must present to `executeWorldKernel`.
 */
export function dispatchWorldDecision(
  item: ScheduledItem<WorldScheduledPayload>,
): ScheduledKernelInput<"world.decision", WorldScheduledPayload> {
  decisionRegistry ??= createDecisionRegistry([]);
  const outcome = catchUpSchedules(decisionRegistry, {
    engineVersion: CATCH_UP_ENGINE_VERSION,
    queue: [item],
    start: item.dueAt,
    target: item.dueAt,
    budget: 1,
    cursor: null,
    systems: [],
    results: [],
  });
  const dispatched = outcome.ok ? outcome.result.dispatched[0] : undefined;
  if (dispatched === undefined) throw new RangeError("the decision item cannot be dispatched");
  return dispatched as ScheduledKernelInput<"world.decision", WorldScheduledPayload>;
}

/** A live act's state: whether a state is the live one, and what the act runs on (it or a place). */
type LiveState = {
  readonly holds: (state: WorldState) => boolean;
  readonly state: WorldState;
  readonly place: boolean;
};

/**
 * The partition's state: the live state when the owner handed one over (the input must name that
 * very state, or the live world's stand-in for it), else the input's state decoded and validated.
 */
function partitionState(input: WorldKernelInput, live: LiveState | undefined): WorldState {
  if (live === undefined) return createWorldState(input.partition.state);
  if (!live.holds(input.partition.state)) return invalid("partition.state");
  return live.state;
}

/** Whether an act is a look for due work: a lazy advance, which stops nowhere when nothing is due. */
function looksForDueWork(input: WorldKernelInput): boolean {
  if (input.input?.kind !== "command" || input.continuation !== undefined) return false;
  const command = input.input.command as { readonly type?: string; readonly payload?: unknown };
  return (
    command?.type === "world.advance" &&
    (command.payload as { readonly lazy?: unknown } | undefined)?.lazy === true
  );
}

/** The report of an act refused before it read any row. */
const NOTHING_READ: RowAccessReport = Object.freeze({
  reads: Object.freeze([]),
  writes: Object.freeze([]),
});

/** Whether a look found nothing due: time passed, and nothing else happened or was decided. */
function onlyTimePassed({
  events,
  scheduleMutations,
  decisionDrafts,
  extra,
}: {
  readonly events: readonly { readonly type: string }[];
  readonly scheduleMutations: readonly unknown[];
  readonly decisionDrafts: readonly unknown[];
  readonly extra?: { readonly complete: boolean } | undefined;
}): boolean {
  return (
    events.length === 1 &&
    events[0]!.type === "time.advanced" &&
    scheduleMutations.length === 0 &&
    decisionDrafts.length === 0 &&
    extra?.complete === true
  );
}

/**
 * The acts that read only the things their payload names, in these fields, and those things' place:
 * moving an object within its space, and putting things in and out of containers and using them up.
 */
const ACTS_ON_A_PLACE: ReadonlyMap<string, readonly string[]> = new Map([
  ["object.move_within_space", ["objectId"]],
  ["object.retire", ["objectId"]],
  ["containment.put", ["objectId", "containerId"]],
  ["containment.remove", ["objectId", "containerId"]],
  ["containment.transfer", ["objectId", "fromContainerId", "toContainerId"]],
  ["resource.consume", ["objectId", "consumerId"]],
  ["resource.transfer", ["fromObjectId", "toObjectId"]],
]);

/**
 * The place an act reads (#1964): that of the things it names, for `ACTS_ON_A_PLACE`; and for a look
 * for due work and a change of weather, what time alone changes. A look that finds anything due is
 * run again on the whole state. A pack with declared processes may react anywhere, so its acts run on
 * the whole state.
 */
function worldScope(input: WorldKernelInput): PlaceSeeds | undefined {
  const stimulus = input.input;
  if (stimulus.kind !== "command") return undefined;
  const command = stimulus.command as unknown as {
    readonly type: string;
    readonly payload: Readonly<Record<string, unknown>>;
  };
  const timed = looksForDueWork(input) || command.type === "world.weather.set";
  const fields = timed ? [] : ACTS_ON_A_PLACE.get(command.type);
  if (fields === undefined) return undefined;
  const policy = input.pack.pack.policy;
  if ((policy.processes?.length ?? 0) > 0) return undefined;
  const things = fields
    .map((name) => command.payload[name])
    .filter((id): id is string => typeof id === "string");
  if (!timed && things.length === 0) return undefined;
  // The decision queue is checked whole, so each thing a scheduled item names is read too.
  const referenced: string[] = [];
  // Whether whoever has something used up is a thing of the world is asked too.
  const sender: unknown = input.attribution.effectiveActorId;
  if (command.type === "resource.consume" && typeof sender === "string") referenced.push(sender);
  for (const item of Array.isArray(input.schedules)
    ? (input.schedules as readonly unknown[])
    : []) {
    const payload =
      typeof item === "object" && item !== null
        ? (item as { readonly payload?: { readonly objectId?: unknown } | null }).payload
        : undefined;
    if (typeof payload?.objectId === "string") referenced.push(payload.objectId);
  }
  // Confrontations are checked whole with each act: each origin, and each place an outcome sends
  // someone to, is read too. Their actors are read with every actor.
  for (const declaration of policy.confrontations ?? []) {
    referenced.push(declaration.at);
    for (const outcome of Object.values(declaration.outcomes))
      referenced.push(outcome.playerTo, outcome.residentTo);
  }
  return { things, referenced, ...(timed ? { timed: true as const } : {}) };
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
    canonicalSerialize(input.policies.policy) !== canonicalSerialize(policy) ||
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

function decodeWorldInput(input: WorldKernelInput, live: LiveState | undefined): WorldState {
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
  let attribution: AttributionEnvelope;
  try {
    attribution = decodeAttributionEnvelope(input.attribution);
  } catch {
    return invalid("attribution");
  }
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
    canonicalSerialize(input.policies.policy) !== canonicalSerialize(policy) ||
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
      continuation.stateIdentity !== canonicalSerialize({ state, schedules }) ||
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

function worldInputIdentity(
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

function validateWorldPayload(payload: unknown, { state }: { readonly state: WorldState }): void {
  const value = payload as WorldCommandPayload;
  if (
    typeof value.targetTime !== "bigint" ||
    value.targetTime < state.simulationTime ||
    value.targetTime > MAX_TIME
  )
    invalid("payload.targetTime");
  if (value.lazy !== undefined && value.lazy !== true) invalid("payload.lazy");
  const actors = livingActorsOf(state);
  // Every plant is integrated wherever the actors are, so the smallest budget covers them too.
  const plantCount =
    (state.ecology?.plants.length ?? 0) + (state.ecology?.waterHolders?.length ?? 0);
  // With wellbeing every integration is a needs event plus a wellbeing event.
  const perActor = state.wellbeing === undefined ? 1 : 2;
  if (
    !Number.isSafeInteger(value.maxInputs) ||
    value.maxInputs < 1 ||
    value.maxInputs > MAX_INPUTS_PER_CALL
  )
    invalid("payload.maxInputs");
  if (
    !Number.isSafeInteger(value.maxEvents) ||
    value.maxEvents < perActor * actors.length + plantCount + 1 ||
    value.maxEvents > MAX_EVENTS_PER_CALL
  )
    invalid("payload.maxEvents");
}

/** `world.weather.set` v2 carries only the intensity: it applies at the command's own time. */
function validateWeatherV2(payload: unknown): void {
  const keys = Object.keys(payload as object)
    .sort()
    .join();
  if (keys !== "rainIntensity,schemaVersion") invalid("payload");
}

function runWorldCommand(
  context: WorldContext,
  command = context.command as WorldCommand,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const attribution = decodeAttributionEnvelope(context.input.attribution);
  const state = context.state;
  // Version 2 has no budget fields: the command integrates every actor and plant once and emits one event.
  const payload =
    command.payload.schemaVersion === 2
      ? {
          ...command.payload,
          targetTime: state.simulationTime,
          maxInputs: 1,
          maxEvents:
            (state.wellbeing === undefined ? 1 : 2) * livingActorsOf(state).length +
            (state.ecology?.plants.length ?? 0) +
            (state.ecology?.waterHolders?.length ?? 0) +
            1,
        }
      : command.payload;
  return runWorld(context, {
    type: command.type,
    payload,
    inputIdentity: (random) =>
      worldInputIdentity(context.input, context.command as WorldCommand, attribution, random),
  });
}

/**
 * The accepted scheduled `world.decision`: exactly one `world.advance` step that stops after the
 * decision it was dispatched for. It refuses unless that decision is the first due, unchanged.
 */
function runScheduledDecision(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const scheduled = (context.input.input as { scheduled: ScheduledKernelInput }).scheduled;
  const first = decisionsOf(createScheduleQueue(context.input.schedules))[0];
  if (first === undefined || first.id !== scheduled.scheduleId)
    throw new RefusalSignal(
      refusal("precondition-failed", "input.scheduled.scheduleId", `${FIRST_DUE_CHECK}@1`),
    );
  return runWorld(context, {
    type: "world.advance",
    payload: {
      schemaVersion: 1,
      targetTime: first.dueAt,
      maxInputs: 1,
      maxEvents: SCHEDULED_MAX_EVENTS,
    },
    inputIdentity: () => canonicalSerialize(scheduled),
    scheduled: { scheduleId: first.id, dueAt: first.dueAt },
  });
}

interface WorldRunSpec {
  readonly type:
    | WorldCommandType
    | MovementCommandType
    | PortalCommandType
    | "actor.policy-propose";
  readonly policyProposal?: CompiledPolicyProposal;
  readonly payload: WorldCommandPayload;
  readonly inputIdentity: (keptRandom: NamedRandomState) => string;
  readonly scheduled?: { readonly scheduleId: ScheduleId; readonly dueAt: SimTimeMs };
  /** A movement or portal command: its handler, run on the runtime the world time passes through. */
  readonly move?: (rt: MovementRuntime) => void;
}

function transferReferencePath(
  state: WorldState,
  payload: ContainmentPayload<"resource.transfer">,
): string | undefined {
  for (const key of ["fromObjectId", "toObjectId"] as const) {
    const entity = state.entities.find((entry) => entry.objectId === payload[key]);
    if (entity === undefined || !active(entity)) return `payload.${key}`;
  }
  return undefined;
}
export function transferAvailablePath(
  state: WorldState,
  payload: ContainmentPayload<"resource.transfer">,
): string | undefined {
  const source = state.entities.find((entry) => entry.objectId === payload.fromObjectId)!;
  if (source.resource?.kind !== payload.kind) return "payload.kind";
  if (source.resource.quantity < payload.quantity) return "payload.quantity";
  if (payload.fromObjectId === payload.toObjectId) return "payload.toObjectId";
  const target = state.entities.find((entry) => entry.objectId === payload.toObjectId)!;
  if (target.resource?.kind !== payload.kind) return "payload.kind";
  if (target.resource.quantity > Number.MAX_SAFE_INTEGER - payload.quantity)
    return "payload.quantity";
  return undefined;
}
export function transferBatchPath(
  state: WorldState,
  payload: ContainmentPayload<"resource.transfer">,
): string | undefined {
  return state.ecology?.perishables.some((entry) => entry.objectId === payload.toObjectId) ===
    true &&
    (state.entities.find((entry) => entry.objectId === payload.toObjectId)?.resource?.quantity ??
      0) > 0
    ? "payload.toObjectId"
    : undefined;
}
/**
 * The first object of `kind`, by id, that `actorId` carries, at any depth; never a plant. A
 * grower's can and basket.
 */
export function carriedHolder(
  state: WorldState,
  actorId: string,
  kind: "food" | "water",
): string | undefined {
  const byId = new Map<string, WorldEntity>(state.entities.map((entry) => [entry.objectId, entry]));
  const plants = new Set<string>(state.ecology?.plants.map((entry) => entry.objectId));
  const carried = (entry: WorldEntity): boolean => {
    const seen = new Set<string>();
    let at: WorldEntity | undefined = entry;
    while (at !== undefined && active(at) && !seen.has(at.objectId)) {
      seen.add(at.objectId);
      const container: string | undefined = at.containment?.containerId;
      if (container === actorId) return true;
      at = byId.get(container ?? "");
    }
    return false;
  };
  return state.entities
    .filter(
      (entry) => entry.resource?.kind === kind && !plants.has(entry.objectId) && carried(entry),
    )
    .map((entry) => entry.objectId as string)
    .sort()[0];
}
/**
 * The first plot, water, trade or transfer check an actor's own command fails. The scorer asks it
 * of each task; the act itself passes every precondition of its command (`commandRefusal`).
 */
export function ordinaryRefusal(
  policy: WorldBehaviorPolicy,
  state: WorldState,
  type: string,
  payload: unknown,
  actorId: string,
): string | undefined {
  const refused =
    plotRefusal(state, policy, type, payload, actorId) ??
    waterRefusal(state, policy, type, payload, actorId) ??
    tradeRefusal(state, policy, type, payload, actorId);
  if (refused !== undefined || type !== "resource.transfer") return refused?.path;
  const transfer = payload as ContainmentPayload<"resource.transfer">;
  return (
    transferReferencePath(state, transfer) ??
    transferBatchPath(state, transfer) ??
    transferAvailablePath(state, transfer)
  );
}
/** The first precondition a command inside the world's own time fails, if any. */
function commandRefusal(
  policy: WorldBehaviorPolicy,
  before: WorldState,
  type: ContainmentCommandType,
  payload: unknown,
  attribution?: { readonly effectiveActorId: string },
): Refusal | undefined {
  if (!WORLD_KERNEL.ok) return WORLD_KERNEL.error;
  // The outer command already validates the pack archetypes; replay retains its physical state.
  const input = {
    pack: { pack: { policy, archetypes: before.entities.map((entity) => entity.archetypeId) } },
    attribution,
  } as unknown as WorldKernelInput;
  const command = { type, payload } as unknown as ContainmentCommand;
  const subject = { state: before, input, command, payload, versions: {} } as WorldPrecondition;
  for (const check of WORLD_KERNEL.kernel.definition.preconditions.ordered(type)) {
    const name = `${check.name}@${check.version}`;
    try {
      const path = check.check(subject);
      if (path !== undefined) return refusal("precondition-failed", path, name);
    } catch {
      return refusal("check-error", "precondition", name);
    }
  }
  return undefined;
}
function processTransferRefusal(
  policy: WorldBehaviorPolicy,
  before: WorldState,
  transfer: Extract<WorldSemanticEvent, { type: "resource.transferred" }>,
): Refusal | undefined {
  const payload = { schemaVersion: 1 as const, ...transfer.payload };
  const refused = commandRefusal(policy, before, "resource.transfer", payload);
  if (refused !== undefined) return refused;
  try {
    const after = reduceWorldEvent(before, transfer);
    return checkWorldInvariants(before, after, [transfer], "resource.transfer", policy);
  } catch {
    return refusal("reducer-failed", "events[0]");
  }
}

function processCommandId(state: WorldState, processId: string, at: SimTimeMs): CommandId {
  return createDeterministicIdSource({
    commandId: canonicalSerialize([
      state.worldId,
      state.timelineId,
      state.partitionId,
      processId,
      at,
    ]) as CommandId,
    eventIndex: 0,
    randomStream: "world-process",
  }).next("CommandId");
}
function isProcessCommandEvent(events: readonly WorldEvent[], index: number): boolean {
  const event = events[index];
  if (event?.type === "process.command-attempted") return true;
  const previous = events[index - 1];
  return (
    event?.type === "resource.transferred" &&
    previous?.type === "process.command-attempted" &&
    previous.payload.refusal === null &&
    previous.simulationTime === event.simulationTime
  );
}
/** The ordinary events each kind of work may journal, after its `routine.selected`. */
const WORK_EVENT_TYPES: Readonly<Record<WorkActionKind, readonly string[]>> = Object.freeze({
  "clear-plot": ["growth.integrated", "plot.cleared"],
  "draw-water": ["resource.transferred"],
  "harvest-plot": ["resource.transferred", "plot.seeds-gathered"],
  "plant-plot": ["growth.integrated", "plot.planted"],
  "store-food": ["resource.transferred"],
  trade: [
    "resource.transferred",
    "trade.settled",
    "trade.declined",
    "trade.offered",
    "trade.withdrawn",
  ],
  "water-plot": ["growth.integrated", "plot.watered"],
});
/** The most events one act of work journals: a settled trade's two transfers and its settlement. */
const MAX_WORK_EVENTS = 3;
/**
 * Whether an event is an act of the work its actor has just selected, at the same instant: of a
 * type that work journals, and from the thing the action names (a crop or a well) or into it (a
 * store).
 */
function isWorkEvent(events: readonly WorldEvent[], index: number): boolean {
  const event = events[index]!;
  let at = index - 1;
  while (at >= 0 && events[at]!.type !== "routine.selected") at -= 1;
  const chosen = events[at];
  if (
    chosen?.type !== "routine.selected" ||
    chosen.simulationTime !== event.simulationTime ||
    chosen.payload.objectId !== event.attribution.effectiveActorId
  )
    return false;
  const { kind, targetObjectId } = chosen.payload.action;
  if (!isWorkAction(kind) || !WORK_EVENT_TYPES[kind].includes(event.type)) return false;
  if (event.type !== "resource.transferred" || kind === "trade") return true;
  const { fromObjectId, toObjectId } = event.payload;
  return (kind === "store-food" ? toObjectId : fromObjectId) === targetObjectId;
}
function processJournalDisagreement(
  policy: WorldBehaviorPolicy,
  initial: WorldState,
  state: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const mismatch = worldProcessDisagreement(policy, state);
  if (mismatch !== undefined) return mismatch;
  const firstAttempt = events.findIndex((event) => event.type === "process.command-attempted");
  if (policy.processes === undefined)
    return firstAttempt < 0 ? undefined : `events[${firstAttempt}].payload.processId`;
  if (firstAttempt < 0)
    return canonicalSerialize(initial.processes) === canonicalSerialize(state.processes)
      ? undefined
      : "state.processes";
  const cursors = initial.processes?.map((entry) => ({ ...entry }));
  const scope = processWorldIdentity(initial);
  let before: WorldState | undefined = activeProcessVerdicts === undefined ? initial : undefined;
  for (const [index, event] of events.entries()) {
    if (event.type !== "process.command-attempted") {
      if (before !== undefined) before = reduceWorldEvent(before, event);
      continue;
    }
    const process = policy.processes?.find((entry) => entry.id === event.payload.processId);
    const cursor = cursors?.find((entry) => entry.processId === event.payload.processId);
    if (process === undefined || cursor?.nextAt !== event.simulationTime)
      return `events[${index}].payload.processId`;
    const commandId = processCommandId(initial, process.id, event.simulationTime);
    if (
      event.payload.commandId !== commandId ||
      event.attribution.principalId !== process.principalId ||
      event.attribution.effectiveActorId !== `process:${process.id}` ||
      event.attribution.immediateCauseId !== commandId
    )
      return `events[${index}].attribution`;
    const nextAt = nextProcessTime(process, event.simulationTime);
    if (event.payload.nextAt !== nextAt) return `events[${index}].payload.nextAt`;
    cursor.nextAt = nextAt;
    const { schemaVersion: _payloadVersion, ...declaredPayload } = process.command.payload;
    const transferEvent = {
      ...event,
      type: "resource.transferred" as const,
      payload: {
        ...declaredPayload,
        fromObjectId: declaredPayload.fromObjectId as ObjectId,
        toObjectId: declaredPayload.toObjectId as ObjectId,
      },
    };
    const validated = activeProcessVerdicts?.get(commandId);
    // Each native reducer increments revision once, so a matching verdict identifies this prefix.
    // Standalone verification has no cache and independently replays every event.
    let expectedRefusal: Refusal | undefined;
    if (
      validated !== undefined &&
      validated.scope === scope &&
      validated.revision === initial.revision + BigInt(index) &&
      validated.at === event.simulationTime &&
      validated.payload === canonicalSerialize(process.command.payload)
    )
      expectedRefusal = validated.refusal;
    else {
      before ??= events
        .slice(0, index)
        .reduce((prior, event) => reduceWorldEvent(prior, event), initial);
      expectedRefusal = processTransferRefusal(
        policy,
        createWorldState({ ...before, simulationTime: event.simulationTime }),
        transferEvent,
      );
    }
    if (canonicalSerialize(event.payload.refusal) !== canonicalSerialize(expectedRefusal ?? null))
      return `events[${index}].payload.refusal`;
    if (event.payload.refusal === null) {
      const transfer = events[index + 1];
      const { schemaVersion: _version, ...payload } = process.command.payload;
      if (
        transfer?.type !== "resource.transferred" ||
        transfer.simulationTime !== event.simulationTime ||
        canonicalSerialize(transfer.payload) !== canonicalSerialize(payload) ||
        canonicalSerialize(transfer.attribution) !== canonicalSerialize(event.attribution)
      )
        return `events[${index + 1}]`;
    }
    if (before !== undefined) before = reduceWorldEvent(before, event);
  }
  if (canonicalSerialize(cursors ?? null) !== canonicalSerialize(state.processes ?? null))
    return "state.processes";
  return undefined;
}

function runWorld(
  context: WorldContext,
  spec: WorldRunSpec,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { input } = context;
  const startState = context.state;
  const startRevision = startState.revision;
  const pack = input.pack.pack;
  const policy = pack.policy;
  const attribution = decodeAttributionEnvelope(input.attribution);
  const payload = spec.payload;
  /**
   * The object a movement or portal command moves. Its movement events come only from the command,
   * never from the routine-movement systems, and its decision waits for the command's end.
   */
  const mover =
    spec.move === undefined
      ? undefined
      : (context.payload as { readonly objectId?: string }).objectId;
  const actors = livingActorsOf(startState);
  let schedules = createScheduleQueue(input.schedules);
  const scheduleMutations: WorldScheduleMutation[] = [];
  const decisionDrafts: DecisionDraft<DecisionTrace | ConceptionDecision | PlanningRequest>[] = [];
  const utilityInputs: CapturedUtilityDecision[] = [];
  const utilityDecisions: UtilityDecisionResolution[] = [];
  /** Simulation time each lifecycle draft/draw belongs to, for rollback to the final time. */
  const draftTimes: bigint[] = [];
  const lifecyclePolicy = policy.lifecycle;
  const archetypesNow = (): Map<string, string> =>
    new Map(current().entities.map((entity) => [entity.objectId, entity.archetypeId]));
  const kindOfActor = (objectId: string) => {
    const archetypeId = current().entities.find(
      (entity) => entity.objectId === objectId,
    )?.archetypeId;
    const kind =
      lifecyclePolicy === undefined || archetypeId === undefined
        ? undefined
        : lifecycleForKind(lifecyclePolicy, archetypeId);
    const override = startState.successorPolicy;
    return kind && override !== undefined
      ? { ...kind, successorRule: override?.rule ?? null }
      : kind;
  };
  /** The `lifecycle` stream state after each emitted lifecycle group (rolled back to the final time). */
  let lifecycleRandom: NamedRandomState = input.randomState;
  const randomLog: { time: bigint; random: NamedRandomState; dispatched?: boolean }[] = [];
  let shelterChanged = false;
  function shelterChanges(changing: WorldEvent, before = current()) {
    if (
      ![
        "movement.started",
        "movement.replanned",
        "movement.completed",
        "movement.interrupted",
      ].includes(changing.type)
    )
      return undefined;
    const data = changing.payload as unknown as {
      objectId: ObjectId;
      movementId?: string;
      movement?: MovementRecord;
    };
    const shelter = objectsOf(before, data.objectId);
    if (shelter?.shelter === undefined) return undefined;
    const departing = data.movement !== undefined && leavesStart(data.movement);
    if (data.movement !== undefined && !departing) return undefined;
    const after = departing
      ? {
          ...before,
          entities: before.entities.filter((entity) => entity.objectId !== shelter.objectId),
        }
      : {
          ...before,
          // Budget planning runs before pending crossings are journaled; only the stopped pose
          // matters here. The emitted movement event still goes through the validating reducer.
          entities: before.entities.map((entity) =>
            entity.objectId !== shelter.objectId
              ? entity
              : {
                  ...entity,
                  pose: {
                    ...entity.pose,
                    coordinates: positionAt(
                      entity.movement!.segment,
                      changing.simulationTime,
                    ) as WorldEntity["pose"]["coordinates"],
                  },
                  movement: {
                    ...entity.movement!,
                    status: "completed" as const,
                    endedAt: changing.simulationTime,
                  },
                },
          ),
        };
    // A walker is placed by the cover rule at this millisecond (`walkLocationAt`): one the world
    // time follows may come under the stopped shelter's cover, and any walker in a departing one
    // leaves it.
    const changes = before.entities
      .filter(
        (entity) =>
          active(entity) &&
          entity.objectId !== shelter.objectId &&
          (entity.movement?.status === "active"
            ? follows(entity) || entity.locationId === shelter.objectId
            : entity.locationId === shelter.objectId ||
              (!departing && shelterMatches(entity, objectsOf(after, shelter.objectId)!))),
      )
      .map((entity) => ({
        entity,
        locationId:
          entity.movement?.status === "active"
            ? walkLocationAt(
                after,
                entity,
                entity.movement,
                changing.simulationTime,
                follows(entity),
              )
            : shelterAt(after, entity, entity.pose.coordinates),
      }))
      .filter(({ entity, locationId }) => (entity.locationId ?? null) !== locationId);
    return { after, departing, changes, planId: data.movement?.movementId ?? data.movementId! };
  }
  function shelterEventCount(changing: WorldEvent, before = current()): number {
    const plan = shelterChanges(changing, before);
    return (
      plan?.changes.reduce(
        (total, { entity }) =>
          total +
          1 +
          integrationEvents(entity, changing.simulationTime) +
          (pendingPlants(changing.simulationTime).includes(entity.objectId) ? 1 : 0),
        0,
      ) ?? 0
    );
  }
  function shelterTransition(
    changing: WorldEvent,
  ): { objectId: ObjectId; locationId: ObjectId | null; planId: string }[] {
    const plan = shelterChanges(changing);
    if (plan === undefined) return [];
    const { changes, departing, planId } = plan;
    for (const { entity } of changes) {
      integrateActor(entity, changing.simulationTime);
      if (pendingPlants(changing.simulationTime).includes(entity.objectId))
        integratePlant(entity.objectId, changing.simulationTime);
    }
    if (changes.length > 0) shelterChanged = true;
    if (departing) {
      for (const { entity, locationId } of changes)
        emit(
          event("location.changed", changing.simulationTime, {
            objectId: entity.objectId,
            locationId: locationId as ObjectId | null,
            planId,
          }),
        );
      return [];
    }
    return changes.map(({ entity, locationId }) => ({
      objectId: entity.objectId,
      locationId: locationId as ObjectId | null,
      planId,
    }));
  }
  function current(): WorldState {
    return context.workingState();
  }
  /** The rain the world holds over its schedule, which rain-driven surfaces heal under. */
  function hold(): SurfaceRainHold | undefined {
    return surfaceRainHold(current(), policy.environment);
  }
  /** Rain-driven surfaces settled where the rain in force changes; nothing when none are. */
  function rainSettlement(
    at: SimTimeMs,
    changes: boolean,
  ): { surfaces?: readonly SurfaceRainSettlement[] } {
    if (!changes || policy.surfaces === undefined) return {};
    const surfaces = planSurfaceRainSettlement(policy.surfaces, current(), at, policy.environment);
    return surfaces.length === 0 ? {} : { surfaces };
  }
  function withTraffic(event: WorldEvent): WorldEvent {
    if (event.type !== "movement.region-entered" || policy.surfaces === undefined) return event;
    const notices = planSurfaceNotices(
      policy.surfaces,
      current(),
      event.payload.objectId,
      event.payload.regionId,
      event.simulationTime,
      policy.environment,
    );
    const surfaces = planSurfaceTraffic(
      policy.surfaces,
      current(),
      event.payload.objectId,
      event.payload.regionId,
      event.simulationTime,
      policy.environment,
    );
    if (surfaces.length === 0 && notices.length === 0) return event;
    return {
      ...event,
      payload: {
        ...event.payload,
        ...(surfaces.length === 0 ? {} : { surfaces }),
        ...(notices.length === 0 ? {} : { notices }),
      },
    };
  }
  function emit(planned: WorldEvent, reconcileShelter = true): void {
    const event = withTraffic(planned);
    if (
      context.eventCount() >= payload.maxEvents ||
      current().revision > BigInt(Number.MAX_SAFE_INTEGER)
    )
      throw new RangeError("event adoption budget or deterministic index exhausted");
    const affected = reconcileShelter ? shelterTransition(event) : [];
    if (activeSurfaceStates !== undefined && surfaceChecked(event.type)) {
      const before = current();
      activeSurfaceStates.set(before.revision, before);
    }
    context.emit(event);
    for (const change of affected) {
      emit({ ...event, type: "location.changed", payload: change } as WorldEvent);
    }
    // Entries, exits, remains, deaths and retirements keep the keyed dwell schedules current.
    for (const change of dwellChanges(schedules, current(), event)) {
      scheduleMutations.push(change as WorldScheduleMutation);
      if (change.kind === "cancel") schedules = cancelSchedule(schedules, change.scheduleId);
      else {
        schedules = upsertSchedule(schedules, change.item);
        if (armedDue === undefined || change.dueAt < armedDue) armedDue = change.dueAt;
      }
    }
  }
  /** The earliest dwell armed since the last engine drain; a drain past it must restart there. */
  let armedDue: SimTimeMs | undefined;
  /**
   * Emits the dwells due at or before `at` (after every other event at their time): a
   * `movement.region-remained` when the object is still inside, else just the cancellation.
   * Returns false, leaving the rest queued, when the event budget is spent.
   */
  function fireDwells(at: SimTimeMs): boolean {
    for (const item of schedules.filter((entry) => isDwellItem(entry) && entry.dueAt <= at)) {
      const dwell = item.payload as DwellPayload;
      if (dwellHolds(current(), dwell, item.dueAt)) {
        if (context.eventCount() >= payload.maxEvents) return false;
        emit(event("movement.region-remained", item.dueAt, remainedPayload(dwell)));
      } else {
        schedules = cancelSchedule(schedules, item.id);
        scheduleMutations.push(Object.freeze({ kind: "cancel", scheduleId: item.id }));
      }
    }
    return true;
  }
  const processesAt = (at: SimTimeMs) =>
    (policy.processes ?? [])
      .filter(
        (process) =>
          current().processes?.find((entry) => entry.processId === process.id)?.nextAt === at,
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  function firePromises(at: SimTimeMs): boolean {
    for (const promise of current().promises ?? []) {
      if (promise.deadline > at) continue;
      if (context.eventCount() >= payload.maxEvents) return false;
      emit(event("social.promise-expired", promise.deadline, promise));
    }
    return true;
  }
  function fireProcesses(at: SimTimeMs): boolean {
    const due = processesAt(at);
    if (due.length === 0) return true;
    // Reserve the whole instant, including a possible transfer per occurrence and settled weather.
    const size = due.length * 2 + pendingWater(at).length;
    if (context.eventCount() + size > payload.maxEvents) {
      if (context.eventCount() === 0) invalid("payload.maxEvents");
      return false;
    }
    integrateWaters(at);
    const { continuation: _continuation, ...baseInput } = input;
    for (const process of due) {
      const trial = createWorldState({ ...current(), simulationTime: at });
      const commandId = processCommandId(trial, process.id, at);
      const processAttribution = {
        principalId: process.principalId,
        effectiveActorId: `process:${process.id}`,
        causalRootActionId: attribution.causalRootActionId,
        immediateCauseId: commandId,
        authorityDecisionId: attribution.authorityDecisionId,
      };
      const { authorityDecisionId: _authority, ...intent } = processAttribution;
      const nested = executeWorldKernel({
        ...baseInput,
        simulationTime: at,
        partition: { ...input.partition, revision: trial.revision, state: trial },
        schedules,
        attribution: processAttribution,
        input: {
          kind: "command",
          command: {
            ...context.command,
            commandId,
            expected: { partitionRevision: trial.revision },
            simulationTime: at,
            attribution: intent,
            type: process.command.type,
            payload: process.command.payload,
          },
        },
        ids: createDeterministicIdSource({ commandId, eventIndex: 0, randomStream: "process" }),
      } as ContainmentKernelInput);
      activeProcessVerdicts?.set(commandId, {
        scope: processWorldIdentity(trial),
        revision: trial.revision,
        at,
        payload: canonicalSerialize(process.command.payload),
        refusal: nested.ok ? undefined : nested.error,
      });
      emit({
        ...event("process.command-attempted", at, {
          processId: process.id,
          commandId,
          nextAt: nextProcessTime(process, at),
          refusal: nested.ok ? null : nested.error,
        }),
        attribution: processAttribution,
      });
      if (nested.ok) for (const inner of nested.result.events) emit(inner);
    }
    return true;
  }
  function fireSurface(at: SimTimeMs): boolean {
    const surfaces = policy.surfaces;
    const state = current().surfaces;
    const due =
      surfaces === undefined || state === undefined
        ? null
        : dueSurfaceCrossings(surfaces, state, policy.environment, hold());
    if (surfaces === undefined || state === undefined || due === null || due.time !== at)
      return true;
    if (context.eventCount() + due.crossings.length > payload.maxEvents) {
      if (context.eventCount() === 0) invalid("payload.maxEvents");
      return false;
    }
    const planned = due.crossings.map((c) =>
      planSurfaceCrossing(surfaces, state, c.zoneId, c.channel, at, policy.environment, hold()),
    );
    for (const crossing of planned) emit(event("surface.band-crossed", at, crossing));
    return true;
  }
  function event<T extends WorldEvent["type"]>(
    type: T,
    time: SimTimeMs,
    data: Extract<WorldEvent, { type: T }>["payload"],
  ): WorldEvent {
    const state = current();
    return {
      schemaVersion: worldEventVersion(type),
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      simulationTime: time,
      attribution,
      policyVersions: input.policies.policyVersions,
      type,
      payload: data,
    } as WorldEvent;
  }
  function integrate(actor: WorldEntity, through: SimTimeMs): void {
    const needs = integrateNeeds(current(), actor, through, policy);
    if (needs !== undefined && canonicalSerialize(needs) !== canonicalSerialize(actor.needs))
      emit(event("needs.changed", through, { objectId: actor.objectId, ...needs }));
  }
  /**
   * Wellbeing (RW-0108a) is integrated wherever needs are: one wellbeing system per needs actor,
   * the same arithmetic the engine integrates, journaled as `wellbeing.integrated`.
   */
  const wellbeingPolicy = policy.wellbeing;
  const perActor = wellbeingPolicy === undefined ? 1 : 2;
  const wellbeingSystems = new Map<string, ContinuousSystem>();
  function wellbeingSystemFor(objectId: ObjectId): ContinuousSystem | undefined {
    if (policy.environment === undefined || wellbeingPolicy === undefined) return undefined;
    let system = wellbeingSystems.get(objectId);
    if (system === undefined) {
      system = createWellbeingSystem({
        objectId,
        environment: policy.environment,
        wellbeing: wellbeingPolicy,
        decisionIntervalMs: policy.decisionIntervalMs,
        integrate: (needs, protection, rain, through) =>
          integrateNeedsWith(needs, protection, rain, through, policy),
      });
      wellbeingSystems.set(objectId, system);
    }
    return system;
  }
  /** An actor's thirst and health integrated through `through`; no events. */
  function wellbeingThrough(actor: WorldEntity, through: SimTimeMs) {
    return wellbeingAt(current(), actor, through, wellbeingSystemFor(actor.objectId));
  }
  /** Needs, then wellbeing, integrated through `through` (each only when it changes). */
  function integrateActor(actor: WorldEntity, through: SimTimeMs): void {
    const entity =
      current().entities.find((candidate) => candidate.objectId === actor.objectId) ?? actor;
    const next = wellbeingThrough(entity, through);
    integrate(entity, through);
    const entry = current().wellbeing?.entries.find(
      (candidate) => candidate.objectId === actor.objectId,
    );
    if (next !== undefined && entry !== undefined && entry.integratedAt !== through)
      emit(
        event("wellbeing.integrated", through, {
          objectId: actor.objectId,
          ...next,
          integratedAt: through,
        }),
      );
  }
  /** Events one integration of this actor through `through` would journal. */
  function integrationEvents(actor: WorldEntity, through: SimTimeMs): number {
    const needs = integrateNeeds(current(), actor, through, policy);
    const needsEvent =
      needs !== undefined && canonicalSerialize(needs) !== canonicalSerialize(actor.needs) ? 1 : 0;
    const entry = current().wellbeing?.entries.find(
      (candidate) => candidate.objectId === actor.objectId,
    );
    return needsEvent + (entry !== undefined && entry.integratedAt !== through ? 1 : 0);
  }
  /**
   * Plants (RW-0107b) are integrated wherever the needs actors are. Their growth system calls the
   * same `integrateNeedsWith` through the injected integrator; there is no second wetness formula.
   */
  const ecologyPolicy = policy.ecology;
  const waterTotal = ecologyPolicy?.waterHolders?.length ?? 0;
  const plantTotal = (ecologyPolicy?.plants.length ?? 0) + waterTotal;
  const growthSystems = new Map<string, ContinuousSystem>();
  if (ecologyPolicy !== undefined && policy.environment !== undefined)
    for (const plant of ecologyPolicy.plants)
      growthSystems.set(
        plant.objectId,
        createGrowthSystem({
          plant,
          environment: policy.environment,
          integrate: (needs, protection, rain, through) =>
            integrateNeedsWith(needs, protection, rain, through, policy),
        }),
      );
  /** The plants that a journaled integration through `through` would change. */
  function pendingPlants(through: SimTimeMs): readonly string[] {
    const state = current();
    return (state.ecology?.plants ?? [])
      .filter((entry) => {
        const entity = state.entities.find((candidate) => candidate.objectId === entry.objectId);
        return entity !== undefined && active(entity) && entry.integratedAt < through;
      })
      .map((entry) => entry.objectId);
  }
  function integratePlant(objectId: string, through: SimTimeMs): void {
    const next = plantAt(current(), objectId, through, growthSystems.get(objectId));
    if (next === undefined) return;
    emit(
      event("growth.integrated", through, {
        objectId: objectId as ObjectId,
        ...next,
        integratedAt: through,
      }),
    );
  }
  function integratePlants(through: SimTimeMs, includeWater = true): void {
    if (includeWater) integrateWaters(through);
    for (const objectId of pendingPlants(through)) integratePlant(objectId, through);
  }
  function pendingWater(through: SimTimeMs): readonly string[] {
    return (current().ecology?.waterHolders ?? [])
      .filter((entry) => entry.integratedAt < through)
      .map((entry) => entry.objectId)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }
  function integrateWater(objectId: string, through: SimTimeMs): void {
    const next = waterAt(current(), objectId, through, policy);
    if (next !== undefined) emit(event("resource.weather-integrated", through, next));
  }
  function integrateWaters(through: SimTimeMs): void {
    for (const id of pendingWater(through)) integrateWater(id, through);
  }
  function currentActorOf(objectId: ObjectId): WorldEntity {
    const found = current().entities.find((entity) => entity.objectId === objectId);
    if (found === undefined) throw new RangeError("scheduled actor disappeared");
    return found;
  }
  /** Whether the moving command's mover has died in the time it passed. */
  function moverDied(): boolean {
    if (mover === undefined) return false;
    const entity = current().entities.find((candidate) => candidate.objectId === mover);
    return entity?.lifecycle?.status === "dead";
  }
  function reschedule(item: ScheduledItem<WorldScheduledPayload>, dueAt: SimTimeMs): void {
    const next = Object.freeze({
      ...item,
      dueAt,
      payload: Object.freeze({ ...item.payload }),
      idempotencyKey: `${item.id}:${dueAt}`,
    });
    schedules = upsertSchedule(schedules, next);
    scheduleMutations.push(
      Object.freeze({
        kind: "upsert",
        scheduleId: next.id,
        dueAt: next.dueAt,
        payload: next.payload,
        item: next,
      }),
    );
  }
  /**
   * Utility decisions (RW-0108b): scoring, routine movement plans, arrivals. Everything below is
   * inert without a `utility` policy, so outputs without it are unchanged.
   */
  const utilityPolicy = policy.utility;
  const objectsOf = (state: WorldState, objectId: string): WorldEntity | undefined =>
    state.entities.find((candidate) => candidate.objectId === objectId);
  type Derived = ReturnType<typeof deriveComfort>;
  interface ArrivalPlan {
    readonly consume?: {
      readonly holder: string;
      readonly kind: "food" | "water";
      readonly quantity: number;
    };
    readonly relieve?: { readonly need: "hunger" | "thirst"; readonly value: number };
    readonly location?: string | null;
    readonly comfort?: Derived;
  }
  const arrivalEventCount = (plan: ArrivalPlan): number =>
    (plan.location === undefined ? 0 : 1) +
    (plan.consume === undefined ? 0 : 2) +
    (plan.comfort === undefined ? 0 : 1);
  /**
   * The arrival effects at a target for an actor whose needs are integrated in `state`. A move
   * (`moved`: completed, or a walk stopped at the target) ends in the shelter standing at the
   * target, if any; an actor that was already standing there enters only the shelter it sought.
   */
  function arrivalPlan(
    state: WorldState,
    actor: WorldEntity,
    targetId: string | undefined,
    baseline: Derived["comfort"] | undefined,
    held: ReadonlyMap<string, number>,
    moved: boolean,
    selectedKind: string | undefined = actor.selectedAction?.kind,
    allocation?: number,
  ): ArrivalPlan {
    const target = targetId === undefined ? undefined : objectsOf(state, targetId);
    const entry = state.wellbeing?.entries.find(
      (candidate) => candidate.objectId === actor.objectId,
    );
    const needs = actor.needs;
    const environmentPolicy = policy.environment;
    if (
      utilityPolicy === undefined ||
      target === undefined ||
      !active(target) ||
      needs === undefined ||
      entry === undefined ||
      environmentPolicy === undefined ||
      wellbeingPolicy === undefined
    )
      return {};
    const was = actor.locationId ?? null;
    const location =
      selectedKind === "return-den" &&
      isProtectiveFamilyRefuge(policy, actor, target, target.pose.coordinates)
        ? target.objectId
        : moved
          ? shelterAt(state, actor, target.pose.coordinates, target.objectId)
          : shelterMatches(actor, target)
            ? target.objectId
            : was;
    const located = location === was ? {} : { location };
    const resource = target.resource;
    if (
      !ROUTINE_REPERTOIRE_KINDS.some((kind) => kind === selectedKind) &&
      !isWorkAction(selectedKind) &&
      resource !== undefined &&
      (resource.kind === "food" || resource.kind === "water")
    ) {
      const available = held.get(target.objectId) ?? resource.quantity;
      const quantity = Math.min(utilityPolicy.biteQuantity, available, allocation ?? available);
      if (quantity <= 0) return located;
      const food = resource.kind === "food";
      const current = food ? needs.hunger : entry.thirst;
      const drop =
        BigInt(quantity) *
        BigInt(food ? utilityPolicy.hungerReliefPerUnit : utilityPolicy.thirstReliefPerUnit);
      const value = drop >= BigInt(current) ? 0 : current - Number(drop);
      const derived = deriveComfort(environmentPolicy, wellbeingPolicy, {
        hunger: food ? value : needs.hunger,
        thirst: food ? entry.thirst : value,
        wetness: needs.wetness,
      });
      return {
        ...located,
        consume: { holder: target.objectId, kind: resource.kind, quantity },
        relieve: { need: food ? "hunger" : "thirst", value },
        ...(derived.comfort === (baseline ?? entry.comfort) ? {} : { comfort: derived }),
      };
    }
    return located;
  }
  /** A copy of the state with one actor's needs and wellbeing integrated through `through`. */
  function viewAt(objectId: string, through: SimTimeMs): WorldState {
    const state = current();
    const actor = objectsOf(state, objectId);
    if (actor === undefined) throw new RangeError("view of an unknown actor");
    const needs = integrateNeeds(state, actor, through, policy) ?? actor.needs;
    const extra = wellbeingThrough(actor, through);
    return {
      ...state,
      entities: state.entities.map((entity) =>
        entity.objectId === objectId ? { ...entity, needs } : entity,
      ),
      ...(state.wellbeing === undefined || extra === undefined
        ? {}
        : {
            wellbeing: {
              ...state.wellbeing,
              entries: state.wellbeing.entries.map((entry) =>
                entry.objectId === objectId ? { ...entry, ...extra, integratedAt: through } : entry,
              ),
            },
          }),
    } as unknown as WorldState;
  }
  /**
   * Whether the world time follows an object's walk past its command's events (its cover changes,
   * arrival and crossings): a needs actor under a utility policy.
   */
  const follows = (actor: WorldEntity): boolean =>
    utilityPolicy !== undefined && actor.needs !== undefined;
  /** Where a walking actor's location changes under declared covers at exactly `at`, if it does. */
  function coverChangeAt(
    state: WorldState,
    objectId: string,
    at: bigint,
  ): string | null | undefined {
    const actor = objectsOf(state, objectId);
    const movement = actor?.movement;
    if (actor === undefined || movement === undefined || movement.status !== "active")
      return undefined;
    const change = coverChanges(state, actor, movement, at - 1n, follows(actor))[0];
    return change?.time === at ? change.locationId : undefined;
  }
  function pendingCrossings(movement: MovementRecord, upTo: bigint) {
    return expectedCrossings(movement, startState.spatialRegions ?? [])
      .slice(movement.emitted.length)
      .filter((crossing) => crossing.time <= upTo);
  }
  function emitCrossings(
    objectId: string,
    movementId: string,
    crossings: readonly CrossingRecord[],
  ): void {
    for (const crossing of crossings) {
      const [type, payload] = crossingEvent(objectId, movementId, crossing);
      emit(event(type as never, crossing.time as SimTimeMs, payload as never));
    }
  }
  /**
   * The plan a movement `world.advance` completes belongs to: the decision plan that started or
   * replanned it when its id is the one that decision's dispatch derives (`movementIdFor` of the
   * actor's decision command at the movement's start), else the movement itself, which a moving
   * command started and the world time finished.
   */
  function completedPlanId(objectId: string, movement: MovementRecord): string {
    const start = movement.segment.startTime as SimTimeMs;
    const item = decisionsOf(schedules).find((entry) => entry.payload.objectId === objectId);
    if (item !== undefined) {
      const decision = dispatchWorldDecision({
        ...item,
        dueAt: start,
        idempotencyKey: `${item.id}:${start}`,
      });
      if (movementIdFor(decision.commandId) === movement.movementId)
        return `plan:${objectId}@${start}`;
    }
    return movement.movementId;
  }
  /** The inventory arrivals and decisions observe after this time's water integration. */
  function waterViewAt(state: WorldState, through: SimTimeMs): WorldState {
    const pending = pendingWater(through);
    if (pending.length === 0) return state;
    const changes = new Map(pending.map((id) => [id, waterAt(current(), id, through, policy)!]));
    return {
      ...state,
      entities: state.entities.map((entity) => {
        const change = changes.get(entity.objectId);
        return change === undefined || entity.resource === undefined
          ? entity
          : {
              ...entity,
              resource: {
                ...entity.resource,
                quantity: entity.resource.quantity + change.collected - change.evaporated,
              },
            };
      }),
    };
  }
  /** Actors that arrived in the current group and consumed nothing. */
  const unserved = new Set<string>();
  /**
   * Brings forward the queued decision of each actor whose selected action stopped being possible
   * (`impossibleSelections`). True when a decision other than the mover's moved: the drain over the
   * old queue must then run again.
   */
  function redecideImpossible(
    at: SimTimeMs,
    justDecided: ReadonlySet<string> = new Set(),
  ): boolean {
    let again = false;
    for (const objectId of impossibleSelections(current(), unserved, {
      policy,
      time: at,
      learned: input.learnedCognition,
    })) {
      const queued = decisionsOf(schedules).find(
        (candidate) => candidate.payload.objectId === objectId,
      );
      // A decision that has just been dispatched at `at` is never brought back to `at`: it decided
      // from this very state, so deciding again would only repeat it.
      if (queued === undefined || queued.dueAt <= at || justDecided.has(objectId)) continue;
      reschedule(queued, at);
      if (objectId !== mover) again = true;
    }
    return again;
  }
  /** The immediate-or-completed (`moved`) arrival effects, journaled from the live state. */
  function emitArrival(
    objectId: string,
    planId: string,
    at: SimTimeMs,
    moved: boolean,
    allocation?: number,
  ): void {
    const actor = objectsOf(current(), objectId);
    if (actor === undefined) throw new RangeError("arriving actor disappeared");
    const plan = arrivalPlan(
      current(),
      actor,
      actor.selectedAction?.targetObjectId,
      undefined,
      new Map(),
      moved,
      undefined,
      allocation,
    );
    if (moved && plan.consume === undefined) unserved.add(objectId);
    if (plan.location !== undefined)
      emit(
        event("location.changed", at, {
          objectId: objectId as ObjectId,
          locationId: plan.location as ObjectId | null,
          planId,
        }),
      );
    if (plan.consume !== undefined && plan.relieve !== undefined) {
      emit(
        event("resource.consumed", at, {
          objectId: plan.consume.holder as ObjectId,
          kind: plan.consume.kind,
          quantity: plan.consume.quantity,
          consumerId: objectId as ObjectId,
        } as never),
      );
      emit(
        event("needs.relieved", at, {
          objectId: objectId as ObjectId,
          need: plan.relieve.need,
          sourceObjectId: plan.consume.holder as ObjectId,
          quantity: plan.consume.quantity,
          value: plan.relieve.value,
          planId,
        }),
      );
    }
    if (plan.comfort !== undefined)
      emit(
        event("comfort.changed", at, {
          objectId: objectId as ObjectId,
          comfort: plan.comfort.comfort,
          causes: plan.comfort.causes,
        }),
      );
  }
  type DecisionStep =
    | {
        readonly kind: "crossings";
        readonly movementId: string;
        readonly crossings: readonly CrossingRecord[];
      }
    | {
        readonly kind: "interrupt";
        readonly movementId: string;
        readonly position: readonly bigint[];
      }
    | {
        readonly kind: "replan";
        readonly priorMovementId: string;
        readonly position: readonly bigint[];
        readonly record: MovementRecord;
      }
    | { readonly kind: "unlocate" }
    | { readonly kind: "locate"; readonly locationId: string | null }
    | { readonly kind: "start"; readonly record: MovementRecord }
    | { readonly kind: "arrive"; readonly events: number; readonly walked: boolean };
  interface DecisionPlan {
    readonly steps: readonly DecisionStep[];
    readonly links: readonly string[];
  }
  /** What a selected action does to the actor's routine movement at `t` (pure). */
  function planDecision(
    state: WorldState,
    actor: WorldEntity,
    selected: { readonly kind: string; readonly targetObjectId?: string },
    target: WorldEntity | undefined,
    priorAction: { readonly kind: string; readonly targetObjectId?: string } | undefined,
    t: SimTimeMs,
    commandId: string,
  ): DecisionPlan {
    if (utilityPolicy === undefined) throw new RangeError("decision plan without a utility policy");
    const steps: DecisionStep[] = [];
    const links: string[] = [];
    const prior = actor.movement?.status === "active" ? actor.movement : undefined;
    let stopped: MovementRecord | undefined = prior;
    const stopPrior = (): void => {
      if (prior === undefined) return;
      const crossings = pendingCrossings(prior, t);
      if (crossings.length > 0)
        steps.push({ kind: "crossings", movementId: prior.movementId, crossings });
      stopped = { ...prior, emitted: [...prior.emitted, ...crossings] };
    };
    if (target === undefined) {
      if (prior !== undefined) {
        stopPrior();
        const position = positionAt(prior.segment, t);
        steps.push({ kind: "interrupt", movementId: prior.movementId, position });
        // Where a stopped walk stands, the actor is in the shelter standing there, or on open ground.
        const locationId = shelterAt(state, actor, position);
        if (locationId !== (actor.locationId ?? null)) steps.push({ kind: "locate", locationId });
      }
      return { steps, links };
    }
    if (
      prior !== undefined &&
      priorAction?.kind === selected.kind &&
      priorAction.targetObjectId === selected.targetObjectId
    )
      return { steps, links };
    const planId = `plan:${actor.objectId}@${t}`;
    const position = actorPosition(actor, t);
    if (
      reachedInPlace(
        actor,
        selected.kind,
        target,
        position,
        selected.kind === "return-den" && isProtectiveFamilyRefuge(policy, actor, target, position),
      )
    ) {
      if (prior !== undefined) {
        stopPrior();
        steps.push({
          kind: "interrupt",
          movementId: prior.movementId,
          position: positionAt(prior.segment, t),
        });
      }
      // A walk stopped at the target ends there as a completed one would.
      const walked = prior !== undefined;
      const live = arrivalPlan(
        state,
        actor,
        target.objectId,
        undefined,
        new Map(),
        walked,
        selected.kind,
      );
      steps.push({ kind: "arrive", events: arrivalEventCount(live), walked });
      links.push(planId);
      return { steps, links };
    }
    links.push(planId);
    if (prior !== undefined) {
      stopPrior();
      const flushed = stopped as MovementRecord;
      const exitedAtStart = [
        ...new Set(
          flushed.emitted
            .filter(isRegionCrossing)
            .filter((crossing) => crossing.kind === "exited" && crossing.time === t)
            .map((crossing) => crossing.regionId),
        ),
      ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
      const record = planFor(
        state,
        actor,
        target,
        position,
        utilityPolicy.unitsPerSecond,
        t,
        commandId,
        {
          priorMovementId: prior.movementId,
          initialInside: currentInside(flushed),
          exitedAtStart,
        },
      );
      if (record === undefined) throw new RangeError("selected seek is not plannable");
      // The actor is where the walk's first millisecond puts it: under a declared cover it stays in
      // (or enters) that shelter, and the world time moves it where the walk crosses a cover's
      // boundary; otherwise it leaves its shelter as it sets out.
      const setOut = startLocation(state, actor, record, true);
      if (setOut !== undefined) steps.push({ kind: "locate", locationId: setOut });
      steps.push({ kind: "replan", priorMovementId: prior.movementId, position, record });
      links.push(record.movementId);
      const first = pendingCrossings(record, t);
      if (first.length > 0)
        steps.push({ kind: "crossings", movementId: record.movementId, crossings: first });
      return { steps, links };
    }
    const record = planFor(
      state,
      actor,
      target,
      actor.pose.coordinates,
      utilityPolicy.unitsPerSecond,
      t,
      commandId,
      {
        initialInside: regionsContaining(
          startState.spatialRegions ?? [],
          actor.pose.frameId,
          actor.pose.frameVersion,
          actor.pose.coordinates,
        ),
        exitedAtStart: [],
      },
    );
    if (record === undefined) throw new RangeError("selected seek is not plannable");
    // A move off the spot leaves the shelter it is in as it sets out; under a declared cover it
    // stays in (or enters) that shelter, and leaves where the walk crosses the cover's boundary.
    const setOut = startLocation(state, actor, record, true);
    if (setOut !== undefined) steps.push({ kind: "locate", locationId: setOut });
    steps.push({ kind: "start", record });
    links.push(record.movementId);
    const first = pendingCrossings(record, t);
    if (first.length > 0)
      steps.push({ kind: "crossings", movementId: record.movementId, crossings: first });
    return { steps, links };
  }
  const stepEvents = (steps: readonly DecisionStep[]): number =>
    steps.reduce(
      (total, step) =>
        total +
        (step.kind === "crossings"
          ? step.crossings.length
          : step.kind === "arrive"
            ? step.events
            : 1),
      0,
    );
  /**
   * A resident's act: the ordinary command, from the state its decision left, under every
   * precondition a caller's command meets, caused by the decision. False when one refuses it.
   */
  function performWork(actorId: ObjectId, command: WorkCommand, commandId: string): boolean {
    const state = current();
    const caused = {
      ...(attribution.principalId === undefined ? {} : { principalId: attribution.principalId }),
      effectiveActorId: actorId,
      causalRootActionId: attribution.causalRootActionId,
      immediateCauseId: commandId,
      authorityDecisionId: attribution.authorityDecisionId,
    };
    if (commandRefusal(policy, state, command.type, command.payload, caused) !== undefined)
      return false;
    runContainmentCommand(
      {
        ...context,
        state,
        input: { ...input, attribution: caused, schedules: [] } as unknown as WorldKernelInput,
        workingState: current,
        emit,
      },
      command.type,
      command.payload as unknown as ContainmentPayload,
    );
    return true;
  }
  function executePlan(objectId: string, plan: DecisionPlan, t: SimTimeMs): void {
    const planId = `plan:${objectId}@${t}`;
    for (const step of plan.steps) {
      if (step.kind === "crossings") emitCrossings(objectId, step.movementId, step.crossings);
      else if (step.kind === "interrupt")
        emit(
          event("movement.interrupted", t, {
            objectId: objectId as ObjectId,
            movementId: step.movementId,
            position: step.position,
          } as never),
        );
      else if (step.kind === "replan")
        emit(
          event("movement.replanned", t, {
            objectId: objectId as ObjectId,
            priorMovementId: step.priorMovementId,
            position: step.position,
            movement: step.record,
          } as never),
        );
      else if (step.kind === "unlocate" || step.kind === "locate")
        emit(
          event("location.changed", t, {
            objectId: objectId as ObjectId,
            locationId: (step.kind === "locate" ? step.locationId : null) as ObjectId | null,
            planId,
          }),
        );
      else if (step.kind === "start")
        emit(
          event("movement.started", t, {
            objectId: objectId as ObjectId,
            movement: step.record,
          } as never),
        );
      else emitArrival(objectId, planId, t, step.walked);
    }
  }
  /** Re-seeds the engine states of the given (journaled) actors and re-registers the movers. */
  function refreshRun(target: EnvironmentRun, ids: readonly string[]): void {
    const state = current();
    target.reseed({
      actors: ids.map((objectId) => {
        const actor = objectsOf(state, objectId) as WorldEntity;
        const extra = wellbeingThrough(actor, state.simulationTime);
        return {
          objectId,
          needs: integrateNeeds(state, actor, state.simulationTime, policy) as WorldNeeds,
          protection: rainProtectionOf(state, actor),
          ...(extra === undefined ? {} : { wellbeing: extra }),
        };
      }),
      rainIntensity: state.weather.rainIntensity,
      nextWeatherBoundary: state.environment?.nextWeatherBoundary ?? (MAX_TIME as SimTimeMs),
      // A decision or arrival may change the next spoilage or collection threshold.
      ...(ecologyPolicy === undefined
        ? {}
        : { holders: ecologyHolders(state, ecologyPolicy), waterHolders: ecologyWaters(state) }),
    });
    target.setMovers(
      state.entities
        .filter(
          (entity) =>
            entity.needs !== undefined &&
            entity.movement?.status === "active" &&
            entity.objectId !== mover,
        )
        .map((entity) => ({
          objectId: entity.objectId,
          system: createMovementSystem(
            entity.objectId,
            entity.movement as MovementRecord,
            state.spatialRegions ?? [],
            coverChanges(
              state,
              entity,
              entity.movement as MovementRecord,
              state.simulationTime,
              follows(entity),
            ).map((change) => change.time),
          ),
        })),
    );
  }
  /** Actors that completed a movement in the group just emitted. */
  let arrivedActors: readonly string[] = [];
  /** Whether a spoiling stage emptied a crop in the current group. */
  let cropSpoiled = false;
  let complete = true;
  let stage: WorldContinuation["stage"] = "scheduled";
  const environment = policy.environment;
  /**
   * Environment boundaries and exposure crossings come from the RW-0106 engine, one leg between
   * decision due times at a time. A time group is emitted whole or not at all, so every stopping
   * point leaves the environment record agreeing with the policy at the simulation time.
   */
  let timeline: EnvironmentRun | undefined;
  /**
   * A run built from the working state at its simulation time. Building from any state at any
   * position equals resuming, so the run is rebuilt after a lifecycle change (death or birth).
   */
  function buildRun(): EnvironmentRun {
    const begin = current();
    const position = begin.simulationTime;
    const record = begin.environment;
    if (environment !== undefined && record === undefined)
      throw new RangeError("environment policy without a state record");
    const built = createEnvironmentRun({
      ...(environment === undefined ? {} : { policy: environment }),
      ...(wellbeingPolicy === undefined
        ? {}
        : {
            wellbeing: {
              policy: wellbeingPolicy,
              decisionIntervalMs: policy.decisionIntervalMs,
              ...(lifecyclePolicy === undefined
                ? {}
                : { deathHealth: (objectId: string) => kindOfActor(objectId)?.deathHealth }),
            },
          }),
      actors:
        environment === undefined
          ? []
          : livingActorsOf(begin).map((actor) => {
              const needs = integrateNeeds(begin, actor, position, policy) as WorldNeeds;
              const extra = wellbeingThrough(actor, position);
              return {
                objectId: actor.objectId,
                needs,
                protection: rainProtectionOf(begin, actor),
                ...(extra === undefined ? {} : { wellbeing: extra }),
              };
            }),
      position,
      rainIntensity: begin.weather.rainIntensity,
      nextWeatherBoundary: record?.nextWeatherBoundary ?? (MAX_TIME as SimTimeMs),
      integrate: (needs, protection, rain, through) =>
        integrateNeedsWith(needs, protection, rain, through, policy),
      ...(ecologyPolicy === undefined ? {} : { ecology: ecologyRunOptions(begin, ecologyPolicy) }),
    });
    if (utilityPolicy !== undefined) refreshRun(built, []);
    return built;
  }
  if (spec.type === "world.advance") timeline = buildRun();
  /** Records one decision draft with the simulation time it belongs to. */
  function pushDraft(
    draft: DecisionDraft<DecisionTrace | ConceptionDecision | PlanningRequest>,
    time: bigint,
  ): void {
    decisionDrafts.push(draft);
    draftTimes.push(time);
  }
  /** The lifecycle actions of a group, planned once per group (pure; commits nothing). */
  const sizeOfLifecycle = (plan: LifecyclePlan, at: bigint): number => {
    let total = 0;
    for (const action of plan.actions) {
      total += 1;
      if (action.kind !== "died") continue;
      if (kindOfActor(action.objectId)?.successorRule != null) total += 1;
      const movement = objectsOf(current(), action.objectId)?.movement;
      const crossings =
        movement !== undefined && movement.status === "active"
          ? pendingCrossings(movement, at)
          : [];
      // Terminal interruptions do not reconcile shelter arrivals before the following death.
      if (movement !== undefined && movement.status === "active") total += crossings.length + 1;
      if (carriesAtDeath(action.objectId, crossings)) total += 1;
    }
    return total;
  };
  /** Whether a dying actor still carries matter once its pending crossings' traffic applies. */
  function carriesAtDeath(objectId: string, crossings: readonly CrossingRecord[]): boolean {
    let state = current();
    if (policy.surfaces !== undefined)
      for (const crossing of crossings) {
        if (crossing.kind !== "entered") continue;
        const surfaces = planSurfaceTraffic(
          policy.surfaces,
          state,
          objectId as ObjectId,
          crossing.regionId,
          crossing.time as SimTimeMs,
          policy.environment,
        );
        if (surfaces.length > 0)
          state = {
            ...state,
            surfaces: reduceSurfaceTraffic(state, {
              simulationTime: crossing.time as SimTimeMs,
              payload: { objectId: objectId as ObjectId, surfaces },
            }),
          };
      }
    return (state.surfaces?.carried ?? []).some((row) => row.objectId === objectId);
  }
  let lifecycleChanged = false;
  /** Emits one environment time group; returns false, emitting nothing, when it does not fit. */
  function emitGroup(group: EnvironmentGroup): boolean {
    if (environment === undefined) return true;
    const at = group.time;
    const derived = deriveEnvironmentState(environment, at);
    // Lifecycle (RW-0109): everything due at exactly this time, planned before anything is emitted.
    const lifecycleNow = current().lifecycle;
    const plan: LifecyclePlan | undefined =
      lifecyclePolicy === undefined || lifecycleNow === undefined
        ? undefined
        : planLifecycleAt(
            lifecyclePolicy,
            lifecycleNow,
            archetypesNow(),
            at,
            new Set(group.deaths),
            lifecycleRandom,
            {
              entities: current().entities.length,
              removable: () => removableLifecycleDead(current()).length,
            },
          );
    const dying = new Set<string>(plan?.dying ?? []);
    const involved = new Set<string>([
      ...group.needs.map((entry) => entry.objectId),
      ...group.comforts.map((entry) => entry.objectId),
      ...group.health.map((entry) => entry.objectId),
      ...dying,
    ]);
    // Weather integrates every actor; a wellbeing crossing integrates the actors it concerns.
    const pending = livingActorsOf(current())
      .filter((actor) => group.weather || involved.has(actor.objectId))
      .reduce((total, actor) => total + integrationEvents(actor, at), 0);
    // Plants integrated at the weather boundary, or just before their stage change, add one event each.
    const plantsToIntegrate = new Set(group.weather ? pendingPlants(at) : []);
    for (const change of group.stages)
      if (pendingPlants(at).includes(change.objectId)) plantsToIntegrate.add(change.objectId);
    // Routine movement (utility): region crossings, then arrivals in object id order.
    const moverCrossings: {
      objectId: string;
      movement: MovementRecord;
      crossings: readonly CrossingRecord[];
    }[] = [];
    const arrivalIds: string[] = [];
    const arrivalAllocations = new Map<string, number>();
    const coverMoves: {
      objectId: string;
      movement: MovementRecord;
      locationId: string | null;
    }[] = [];
    let movementSize = 0;
    if (utilityPolicy !== undefined && group.movers.length > 0) {
      const before = current();
      const integratedHere = new Set<string>(
        group.weather ? livingActorsOf(before).map((entity) => entity.objectId) : [...involved],
      );
      const held = new Map<string, number>();
      const comforts = new Map(group.comforts.map((entry) => [entry.objectId, entry.comfort]));
      for (const objectId of group.movers) {
        if (dying.has(objectId)) continue;
        const movement = objectsOf(before, objectId)?.movement;
        if (movement === undefined || movement.status !== "active")
          throw new RangeError("movement system without an active movement");
        const crossings = pendingCrossings(movement, at);
        moverCrossings.push({ objectId, movement, crossings });
        movementSize += crossings.length;
        // A walk crossing a declared cover's boundary here changes its location (`coverChanges`;
        // its arrival, which never coincides with one, relocates it by the stopping rule).
        const change = coverChangeAt(before, objectId, at);
        if (change !== undefined) {
          coverMoves.push({ objectId, movement, locationId: change });
          movementSize +=
            1 +
            (integratedHere.has(objectId)
              ? 0
              : integrationEvents(objectsOf(before, objectId) as WorldEntity, at));
        }
      }
      const sharing = new Set(
        policy.resourceAccess
          ?.filter(({ mode }) => mode === "share")
          .map(({ objectId }) => objectId),
      );
      const arrivalFood = new Map<string, number>();
      for (const { objectId, movement } of moverCrossings) {
        if (movementCompletionTime(movement.segment) !== at) continue;
        const targetId = objectsOf(before, objectId)?.selectedAction?.targetObjectId;
        if (targetId === undefined || arrivalFood.has(targetId)) continue;
        const holder = objectsOf(before, targetId);
        if (holder?.resource?.kind === "food") arrivalFood.set(targetId, holder.resource.quantity);
      }
      for (const objectId of group.spoiled)
        if (arrivalFood.has(objectId)) arrivalFood.set(objectId, 0);
      for (const change of group.stages) {
        const quantity = arrivalFood.get(change.objectId);
        if (quantity === undefined) continue;
        const plant = ecologyPolicy?.plants.find((entry) => entry.objectId === change.objectId);
        const stage = plant?.stages[change.stageIndex];
        arrivalFood.set(
          change.objectId,
          stage?.spoils === true ? 0 : quantity + (stage?.yield?.quantity ?? 0),
        );
      }
      const arrivalViewAt = (objectId: string): WorldState => {
        const view = waterViewAt(viewAt(objectId, at), at);
        if (arrivalFood.size === 0) return view;
        return {
          ...view,
          entities: view.entities.map((entity) => {
            const quantity = arrivalFood.get(entity.objectId);
            return quantity === undefined
              ? entity
              : { ...entity, resource: { ...entity.resource!, quantity } };
          }),
        };
      };
      const contenders = new Map<string, { available: number; actors: string[] }>();
      for (const { objectId, movement } of moverCrossings) {
        if (movementCompletionTime(movement.segment) !== at) continue;
        const targetId = objectsOf(before, objectId)?.selectedAction?.targetObjectId;
        if (targetId === undefined || !sharing.has(targetId)) continue;
        arrivalAllocations.set(objectId, 0);
        const view = arrivalViewAt(objectId);
        const actor = objectsOf(view, objectId) as WorldEntity;
        if (!active(actor)) continue;
        const plan = arrivalPlan(view, actor, targetId, comforts.get(objectId), new Map(), true);
        if (plan.consume === undefined) continue;
        const group = contenders.get(targetId) ?? {
          available: objectsOf(view, targetId)!.resource!.quantity,
          actors: [],
        };
        group.actors.push(objectId);
        contenders.set(targetId, group);
      }
      // Freeze one allocation for both event reservation and emission; recomputing after each
      // consumer would divide a shrinking stock and give later arrivals a different share.
      for (const { available, actors } of contenders.values()) {
        actors.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
        const equal = Math.min(utilityPolicy.biteQuantity, Math.floor(available / actors.length));
        const remainder = equal < utilityPolicy.biteQuantity ? available % actors.length : 0;
        actors.forEach((objectId, index) =>
          arrivalAllocations.set(objectId, equal + (index < remainder ? 1 : 0)),
        );
      }
      let arrivalState = before;
      for (const { objectId, movement } of moverCrossings) {
        if (movementCompletionTime(movement.segment) !== at) continue;
        arrivalIds.push(objectId);
        const view = arrivalViewAt(objectId);
        const actor = objectsOf(view, objectId) as WorldEntity;
        const plan = arrivalPlan(
          view,
          actor,
          actor.selectedAction?.targetObjectId,
          comforts.get(objectId),
          held,
          true,
          undefined,
          arrivalAllocations.get(objectId),
        );
        if (plan.consume !== undefined) {
          const holder = objectsOf(view, plan.consume.holder);
          held.set(
            plan.consume.holder,
            (held.get(plan.consume.holder) ?? holder?.resource?.quantity ?? 0) -
              plan.consume.quantity,
          );
        }
        if (
          plan.location === undefined &&
          shelterAt(arrivalState, actor, positionAt(movement.segment, at)) !==
            (actor.locationId ?? null)
        )
          movementSize += 1;
        const completion = event("movement.completed", at, {
          objectId: objectId as ObjectId,
          movementId: movement.movementId,
        });
        movementSize += shelterEventCount(completion, arrivalState);
        const shelterPlan = shelterChanges(completion, arrivalState);
        const stopped = {
          ...objectsOf(arrivalState, objectId)!,
          pose: {
            ...actor.pose,
            coordinates: positionAt(movement.segment, at) as WorldEntity["pose"]["coordinates"],
          },
          movement: { ...movement, status: "completed" as const, endedAt: at },
        };
        const projected = {
          ...arrivalState,
          entities: arrivalState.entities.map((entity) =>
            entity.objectId === objectId ? stopped : entity,
          ),
        };
        const locations = new Map(
          shelterPlan?.changes.map(({ entity, locationId }) => [entity.objectId, locationId]),
        );
        locations.set(stopped.objectId, shelterAt(projected, stopped, stopped.pose.coordinates));
        arrivalState = {
          ...projected,
          entities: projected.entities.map((entity) => {
            if (!locations.has(entity.objectId)) return entity;
            const { locationId: _old, ...rest } = entity;
            const locationId = locations.get(entity.objectId);
            return locationId == null ? rest : { ...rest, locationId: locationId as ObjectId };
          }),
        };
        movementSize +=
          (integratedHere.has(objectId)
            ? 0
            : integrationEvents(objectsOf(before, objectId) as WorldEntity, at)) +
          1 +
          arrivalEventCount(plan);
      }
    }
    // A crossing due as a held rain ends is journaled under that rain, before the weather settles it.
    const heldDue =
      group.weather &&
      hold() !== undefined &&
      policy.surfaces !== undefined &&
      current().surfaces !== undefined
        ? dueSurfaceCrossings(policy.surfaces, current().surfaces!, policy.environment, hold())
        : null;
    const heldCrossings = heldDue?.time === at ? heldDue.crossings : [];
    const size =
      processesAt(at).length * 2 +
      heldCrossings.length +
      movementSize +
      (group.phase ? 1 : 0) +
      (group.weather ? 1 : 0) +
      pending +
      group.needs.length +
      group.comforts.length +
      group.health.length +
      group.crossings.length +
      plantsToIntegrate.size +
      group.spoiled.length +
      group.stages.length +
      pendingWater(at).length +
      (plan === undefined ? 0 : sizeOfLifecycle(plan, at));
    if (context.eventCount() + size > payload.maxEvents) {
      if (context.eventCount() === 0) invalid("payload.maxEvents");
      return false;
    }
    const waterBeforeWeather = group.weather
      ? pendingWater(at).map((id) => waterAt(current(), id, at, policy)!)
      : [];
    if (group.phase)
      emit(
        event("environment.phase-changed", at, {
          phase: derived.phase,
          lightBand: derived.lightBand,
          nextPhaseBoundary: derived.nextPhaseBoundary,
        }),
      );
    if (group.weather) {
      for (const actor of livingActorsOf(current())) integrateActor(actor, at);
      integratePlants(at, false);
      const segment = environment.weatherSegments[derived.segmentIndex] as NonNullable<
        (typeof environment.weatherSegments)[number]
      >;
      const surfacesNow = current().surfaces;
      const planned = heldCrossings.map((c) =>
        planSurfaceCrossing(
          policy.surfaces!,
          surfacesNow!,
          c.zoneId,
          c.channel,
          at,
          policy.environment,
          hold(),
        ),
      );
      for (const crossing of planned) emit(event("surface.band-crossed", at, crossing));
      emit(
        event("weather.transitioned", at, {
          segmentIndex: derived.segmentIndex,
          rainIntensity: segment.rainIntensity,
          temperatureBand: derived.temperatureBand,
          nextWeatherBoundary: derived.nextWeatherBoundary,
          rainChange: classifyRainChange(current().weather.rainIntensity, segment.rainIntensity),
          ...rainSettlement(at, hold() !== undefined),
        }),
      );
    }
    for (const crossing of group.crossings) {
      const actor = current().entities.find((entity) => entity.objectId === crossing.objectId);
      const wetness =
        actor === undefined ? undefined : integrateNeeds(current(), actor, at, policy)?.wetness;
      const level =
        crossing.threshold === "wet" ? environment.wetThreshold : environment.discomfortThreshold;
      if (wetness === undefined || (crossing.direction === "entered") !== wetness >= level)
        throw new RangeError("exposure crossing disagrees with the needs integrator");
      emit(
        event("exposure.threshold-crossed", at, {
          objectId: crossing.objectId as ObjectId,
          threshold: crossing.threshold,
          direction: crossing.direction,
          wetness,
        }),
      );
    }
    for (const objectId of group.spoiled) {
      const entity = current().entities.find((candidate) => candidate.objectId === objectId);
      const holder = ecologyPolicy?.perishables.find(
        (candidate) => candidate.objectId === objectId,
      );
      const entry = current().ecology?.perishables.find(
        (candidate) => candidate.objectId === objectId,
      );
      if (
        entity?.resource?.kind !== "food" ||
        entity.resource.quantity <= 0 ||
        holder === undefined ||
        entry?.arrivedAt == null ||
        entry.arrivedAt + holder.shelfLifeMs !== at
      )
        throw new RangeError("spoilage disagrees with the perishable holder");
      emit(
        event("resource.spoiled", at, {
          objectId: entity.objectId,
          kind: "food",
          quantity: entity.resource.quantity,
        }),
      );
    }
    for (const next of waterBeforeWeather) emit(event("resource.weather-integrated", at, next));
    integrateWaters(at);
    for (const change of group.stages) {
      integratePlant(change.objectId, at);
      const entry = current().ecology?.plants.find(
        (candidate) => candidate.objectId === change.objectId,
      );
      const plant = ecologyPolicy?.plants.find(
        (candidate) => candidate.objectId === change.objectId,
      );
      const stage = plant?.stages[change.stageIndex];
      if (
        entry === undefined ||
        plant === undefined ||
        stage === undefined ||
        plantStageIndex(plant, entry.growingMs) !== change.stageIndex ||
        entry.stage + 1 !== change.stageIndex
      )
        throw new RangeError("stage change disagrees with the growth integrator");
      const held = current().entities.find((candidate) => candidate.objectId === entry.objectId);
      const spoiled =
        stage.spoils === true && held?.resource?.kind === "food" && held.resource.quantity > 0
          ? held.resource.quantity
          : 0;
      emit(
        event("growth.stage-changed", at, {
          objectId: entry.objectId,
          stageIndex: change.stageIndex,
          stageName: stage.name,
          ...(stage.yield === undefined ? {} : { yield: stage.yield }),
          ...(spoiled === 0 ? {} : { spoiled: { quantity: spoiled } }),
        }),
      );
      if (spoiled > 0) cropSpoiled = true;
    }
    if (wellbeingPolicy !== undefined) {
      // Integrate the concerned actors in object id order, then emit need crossings (hunger before
      // thirst), comfort changes and health crossings, each in object id order.
      for (const objectId of [...involved].sort((left, right) =>
        left === right ? 0 : left < right ? -1 : 1,
      )) {
        const actor = current().entities.find((candidate) => candidate.objectId === objectId);
        if (actor === undefined) throw new RangeError("wellbeing crossing for an unknown actor");
        integrateActor(actor, at);
      }
      const entryOf = (objectId: string) => {
        const entry = current().wellbeing?.entries.find(
          (candidate) => candidate.objectId === objectId,
        );
        const actor = current().entities.find((candidate) => candidate.objectId === objectId);
        if (entry === undefined || actor?.needs === undefined)
          throw new RangeError("wellbeing crossing for an unknown actor");
        return { entry, needs: actor.needs };
      };
      for (const crossing of group.needs) {
        const { entry, needs } = entryOf(crossing.objectId);
        const value = crossing.need === "hunger" ? needs.hunger : entry.thirst;
        const urgent =
          crossing.need === "hunger" ? wellbeingPolicy.urgentHunger : wellbeingPolicy.urgentThirst;
        if (value < urgent) throw new RangeError("need crossing disagrees with the integrator");
        emit(
          event("needs.threshold-crossed", at, {
            objectId: crossing.objectId as ObjectId,
            need: crossing.need,
            value,
          }),
        );
      }
      for (const change of group.comforts) {
        const { entry, needs } = entryOf(change.objectId);
        const derived = deriveComfort(environment, wellbeingPolicy, {
          hunger: needs.hunger,
          thirst: entry.thirst,
          wetness: needs.wetness,
        });
        if (derived.comfort !== change.comfort || entry.comfort === derived.comfort)
          throw new RangeError("comfort change disagrees with the integrator");
        emit(
          event("comfort.changed", at, {
            objectId: change.objectId as ObjectId,
            comfort: derived.comfort,
            causes: derived.causes,
          }),
        );
      }
      for (const crossing of group.health) {
        const { entry } = entryOf(crossing.objectId);
        if ((crossing.direction === "entered") !== entry.health < wellbeingPolicy.criticalHealth)
          throw new RangeError("health crossing disagrees with the integrator");
        emit(
          event("health.threshold-crossed", at, {
            objectId: crossing.objectId as ObjectId,
            threshold: "critical",
            direction: crossing.direction,
            health: entry.health,
          }),
        );
      }
    }
    if (plan !== undefined && lifecyclePolicy !== undefined) {
      for (const action of plan.actions) {
        if (action.kind === "died") {
          const movement = objectsOf(current(), action.objectId)?.movement;
          if (movement !== undefined && movement.status === "active") {
            emitCrossings(action.objectId, movement.movementId, pendingCrossings(movement, at));
            emit(
              event("movement.interrupted", at, {
                objectId: action.objectId,
                movementId: movement.movementId,
                position: positionAt(movement.segment, at),
              } as never),
              false,
            );
          }
          const entry = current().wellbeing?.entries.find(
            (candidate) => candidate.objectId === action.objectId,
          );
          if (entry === undefined) throw new RangeError("dying actor has no wellbeing entry");
          const kind = kindOfActor(action.objectId);
          if (kind === undefined) throw new RangeError("dying actor has no lifecycle kind");
          if (action.cause === "health" && entry.health > kind.deathHealth)
            throw new RangeError("health death disagrees with the integrator");
          emit(
            event("lifecycle.died", at, {
              objectId: action.objectId,
              cause: action.cause,
              health: entry.health,
            }),
          );
          const carried = (current().surfaces?.carried ?? []).filter(
            (row) => row.objectId === action.objectId,
          );
          if (carried.length > 0)
            emit(
              event("surface.carried-drained", at, {
                actorId: action.objectId,
                removed: carried.map(({ channel, amount }) => ({ channel, amount })),
                cause: "died",
              }),
            );
          const queued = decisionsOf(schedules).find(
            (candidate) => candidate.payload.objectId === action.objectId,
          );
          if (queued !== undefined) {
            schedules = cancelSchedule(schedules, queued.id);
            scheduleMutations.push(Object.freeze({ kind: "cancel", scheduleId: queued.id }));
          }
          if (kind.successorRule !== null)
            emit(
              event("lifecycle.successor-intended", at, {
                objectId: action.objectId,
                successorId: lifecycleSuccessorId(action.objectId, kind.successorRule),
                rule: kind.successorRule,
              }),
            );
        } else if (action.kind === "stage") {
          emit(
            event("lifecycle.stage-changed", at, {
              objectId: action.objectId,
              stageIndex: action.stageIndex,
              stageName: action.stageName,
            }),
          );
        } else if (action.kind === "milestone") {
          emit(
            event("lifecycle.gestation-milestone", at, {
              objectId: action.objectId,
              childId: action.childId,
              milestoneIndex: action.milestoneIndex,
              milestoneName: action.milestoneName,
            }),
          );
        } else if (action.kind === "born") {
          emit(
            event("lifecycle.born", at, {
              childId: action.childId,
              gestatingParentId: action.gestatingParentId,
              coParentId: action.coParentId,
            }),
          );
          const item = decisionSchedule(
            current(),
            action.childId,
            lifecycleScheduleId(action.childId),
            (at + policy.decisionIntervalMs) as SimTimeMs,
          );
          schedules = upsertSchedule(schedules, item);
          scheduleMutations.push(
            Object.freeze({
              kind: "upsert",
              scheduleId: item.id,
              dueAt: item.dueAt,
              payload: item.payload,
              item,
            }),
          );
        } else {
          emit({
            ...event("lifecycle.conceived", at, {
              objectId: action.objectId,
              coParentId: action.coParentId,
              childId: action.childId,
              dueAt: action.dueAt as SimTimeMs,
            }),
            randomDraws: Object.freeze([action.draw]),
          } as unknown as WorldEvent);
        }
      }
      for (const { decision, draws } of plan.decisions)
        pushDraft(
          Object.freeze({ kind: CONCEPTION_DECISION_KIND, decision, randomDraws: draws }),
          at,
        );
      lifecycleRandom = plan.random;
      randomLog.push({ time: at, random: plan.random });
      if (plan.dying.length > 0 || plan.births.length > 0) lifecycleChanged = true;
    }
    for (const { objectId, movement, crossings } of moverCrossings)
      emitCrossings(objectId, movement.movementId, crossings);
    for (const { objectId, movement, locationId } of coverMoves) {
      integrateActor(objectsOf(current(), objectId) as WorldEntity, at);
      emit(
        event("location.changed", at, {
          objectId: objectId as ObjectId,
          locationId: locationId as ObjectId | null,
          planId: completedPlanId(objectId, movement),
        }),
      );
      // Its protection changed: the run is rebuilt from here.
      shelterChanged = true;
    }
    for (const objectId of arrivalIds) {
      const actor = objectsOf(current(), objectId) as WorldEntity;
      integrateActor(actor, at);
      const movement = objectsOf(current(), objectId)?.movement as MovementRecord;
      emit(
        event("movement.completed", at, {
          objectId: objectId as ObjectId,
          movementId: movement.movementId,
        } as never),
      );
      emitArrival(
        objectId,
        completedPlanId(objectId, movement),
        at,
        true,
        arrivalAllocations.get(objectId),
      );
    }
    arrivedActors = arrivalIds;
    return true;
  }
  let dispatched = 0;
  let finished = false;
  let run: EnvironmentRun | undefined = timeline;
  /** Lifecycle times at or before this have been planned (and emitted, if they had events). */
  let cursor = current().simulationTime;
  const quiet = (time: SimTimeMs): EnvironmentGroup => ({
    time,
    phase: false,
    weather: false,
    crossings: [],
    spoiled: [],
    water: [],
    stages: [],
    needs: [],
    comforts: [],
    health: [],
    deaths: [],
    movers: [],
  });
  /** Actors with a wellbeing event that brings their queued decision forward, by group. */
  const broughtForward = (group: EnvironmentGroup): ObjectId[] => [
    ...new Set<ObjectId>([
      ...group.needs.map((entry) => entry.objectId as ObjectId),
      ...group.comforts
        .filter((entry) => entry.comfort === "uncomfortable")
        .map((entry) => entry.objectId as ObjectId),
      ...group.health
        .filter((entry) => entry.direction === "entered")
        .map((entry) => entry.objectId as ObjectId),
    ]),
  ];
  /**
   * The decisions a drain may dispatch. A move drains neither its mover's decision nor one already
   * due when it starts: those fall due at its end instead.
   */
  const dispatchable = (): ScheduleQueue<WorldScheduledPayload> =>
    spec.move === undefined
      ? decisionsOf(schedules)
      : decisionsOf(schedules).filter(
          (item) => item.payload.objectId !== mover && item.dueAt > startState.simulationTime,
        );
  /**
   * Passes the world time to `target` as `world.advance` does: environment, ecology, wellbeing and
   * lifecycle groups, routine movers and due decisions, in time order, and the dwells due by
   * `dwellsThrough`. Returns false, with `complete` false, when the budget stops it first.
   */
  function advanceTo(target: SimTimeMs, dwellsThrough: SimTimeMs): boolean {
    if (run === undefined || shelterChanged) run = buildRun();
    shelterChanged = false;
    let engine = run;
    while (true) {
      // One engine call over the real queue; decisions a threshold brings forward are single
      // upserts, after which the same saved system states are drained again.
      const lifeTime =
        lifecyclePolicy === undefined
          ? undefined
          : nextLifecycleTime(
              lifecyclePolicy,
              current().lifecycle as never,
              archetypesNow(),
              cursor,
            );
      const processTime = current().processes?.reduce<SimTimeMs | undefined>(
        (earliest, entry) =>
          entry.nextAt !== null &&
          entry.nextAt <= target &&
          (earliest === undefined || entry.nextAt < earliest)
            ? entry.nextAt
            : earliest,
        undefined,
      );
      const promiseTime = current().promises?.reduce<SimTimeMs | undefined>(
        (earliest, promise) =>
          promise.deadline <= target && (earliest === undefined || promise.deadline < earliest)
            ? promise.deadline
            : earliest,
        undefined,
      );
      const surfaceDue =
        policy.surfaces === undefined || current().surfaces === undefined
          ? null
          : dueSurfaceCrossings(policy.surfaces, current().surfaces!, policy.environment, hold());
      const surfaceTime =
        surfaceDue !== null && surfaceDue.time <= target ? surfaceDue.time : undefined;
      // Surface crossings run after the instant's physical causes and before its processes.
      const physicalHeldTime =
        surfaceTime !== undefined && (processTime === undefined || surfaceTime <= processTime)
          ? surfaceTime
          : processTime;
      const heldTime =
        promiseTime !== undefined &&
        (physicalHeldTime === undefined || promiseTime < physicalHeldTime)
          ? promiseTime
          : physicalHeldTime;
      const nextBarrier =
        heldTime !== undefined && (lifeTime === undefined || heldTime < lifeTime)
          ? heldTime
          : lifeTime;
      const barrier =
        nextBarrier !== undefined && nextBarrier <= target ? (nextBarrier as SimTimeMs) : undefined;
      // Processes run after the instant's physical causes and before its actor decisions.
      const processQueue = () =>
        dispatchable().filter((item) => heldTime === undefined || item.dueAt < heldTime);
      // A queued dwell is a barrier like a lifecycle time: the drain stops there to fire it.
      const dwellAt = schedules.find(isDwellItem)?.dueAt;
      const dwellBarrier = dwellAt !== undefined && dwellAt <= dwellsThrough ? dwellAt : undefined;
      const limit =
        dwellBarrier !== undefined && dwellBarrier < (barrier ?? target)
          ? dwellBarrier
          : (barrier ?? target);
      armedDue = undefined;
      let drain = engine.drain(
        processQueue(),
        limit,
        Math.max(1, payload.maxEvents - context.eventCount()),
      );
      let pulled = true;
      while (pulled) {
        pulled = false;
        for (const group of drain.groups) {
          let again = false;
          for (const objectId of broughtForward(group)) {
            const queued = decisionsOf(schedules).find(
              (candidate) => candidate.payload.objectId === objectId,
            );
            if (queued !== undefined && queued.dueAt > group.time) {
              reschedule(queued, group.time);
              // A move never drains its mover's decision: it falls due at the move's end.
              if (objectId !== mover) again = true;
            }
          }
          if (again) {
            drain = engine.drain(
              processQueue(),
              limit,
              Math.max(1, payload.maxEvents - context.eventCount()),
            );
            pulled = true;
            break;
          }
          // Arrival, or crossing a declared cover's boundary, re-seeds physiology; thresholds
          // beyond it are speculative and may disappear.
          if (
            group.movers.some((objectId) => {
              const movement = objectsOf(current(), objectId)?.movement;
              return (
                movement?.status === "active" &&
                (movementCompletionTime(movement.segment) === group.time ||
                  coverChangeAt(current(), objectId, group.time) !== undefined)
              );
            })
          )
            break;
        }
      }
      const groups =
        barrier !== undefined &&
        drain.time === barrier &&
        !drain.groups.some((group) => group.time === barrier)
          ? [...drain.groups, quiet(barrier)]
          : drain.groups;
      let fits = true;
      let restartAt: SimTimeMs | undefined;
      lifecycleChanged = false;
      let rebuildAt: SimTimeMs | undefined;
      for (const group of groups) {
        arrivedActors = [];
        cropSpoiled = false;
        unserved.clear();
        if (!emitGroup(group)) {
          fits = false;
          break;
        }
        // Food that an arrival ate, spoiled (held or on the plant) or evaporated leaves other actors'
        // selections impossible. This runs before a lifecycle rebuild, which would otherwise skip it
        // when a death or birth falls in the same group.
        const redecided =
          (arrivedActors.length > 0 ||
            group.spoiled.length > 0 ||
            cropSpoiled ||
            group.water.length > 0) &&
          redecideImpossible(group.time);
        if (lifecycleChanged || shelterChanged) {
          rebuildAt = group.time;
          break;
        }
        if (redecided) {
          restartAt = group.time;
          break;
        }
        // An arrival, or an entry whose dwell falls due within this drain, restarts the drain here.
        if (arrivedActors.length > 0 || (armedDue !== undefined && armedDue <= drain.time)) {
          restartAt = group.time;
          break;
        }
      }
      if (!fits) {
        complete = false;
        break;
      }
      if (rebuildAt !== undefined) {
        cursor = rebuildAt;
        // A move ends where its mover dies.
        if (moverDied()) break;
        // A death or birth changed the set of living actors: rebuild the engine run from the state.
        engine = run = buildRun();
        shelterChanged = false;
        continue;
      }
      if (restartAt !== undefined) {
        cursor = restartAt;
        // An arrival changed the actor's needs, location or movement: the engine states beyond this
        // time were computed from the old ones, so advance to it, re-seed and drain again. A newly
        // armed dwell only needs the drain to stop at its due time, which the next limit does.
        engine.step(restartAt);
        refreshRun(engine, arrivedActors);
        continue;
      }
      drain.commit();
      if (drain.time > cursor) cursor = drain.time;
      const item =
        drain.dispatched === undefined
          ? undefined
          : schedules.find((candidate) => candidate.id === drain.dispatched?.scheduleId);
      if (item === undefined) {
        if (promiseTime !== undefined && drain.time === promiseTime) {
          if (!firePromises(promiseTime)) {
            complete = false;
            break;
          }
          continue;
        }
        if (surfaceTime !== undefined && drain.time === surfaceTime) {
          if (!fireSurface(surfaceTime)) {
            complete = false;
            break;
          }
          continue;
        }
        if (processTime !== undefined && drain.time === processTime) {
          if (!fireProcesses(processTime)) {
            complete = false;
            break;
          }
          redecideImpossible(processTime);
          engine = run = buildRun();
          continue;
        }
        // Stopped at a dwell barrier: fire what is due, then continue from it.
        if (dwellBarrier !== undefined && drain.time === dwellBarrier) {
          if (!fireDwells(drain.time)) {
            complete = false;
            break;
          }
          continue;
        }
        // Stopped at a threshold or lifecycle barrier short of the target: continue from it.
        if (drain.time < target) continue;
        break;
      }
      if (dispatched === payload.maxInputs) {
        complete = false;
        break;
      }
      // A decision is decided on the due actor's integrated view first. It is material when it
      // selects a different action or its plan journals an event (a movement, location change or
      // arrival effect). An unchanged re-selection journals nothing: no integration and no
      // `routine.selected`, only its decision trace and the next schedule.
      const dueActor = current().entities.find(
        (entity) => entity.objectId === item.payload.objectId,
      );
      if (dueActor === undefined) throw new RangeError("scheduled actor disappeared");
      const resident = workResident(policy, dueActor.objectId) !== undefined;
      const view = waterViewAt(viewAt(dueActor.objectId, item.dueAt), item.dueAt);
      const viewActor = objectsOf(view, dueActor.objectId) as WorldEntity;
      let scoringState = view;
      let selection: RoutineSelection | undefined;
      let answer: UtilityAnswer;
      let unchanged: DecisionTrace | undefined;
      const decisionRandom = lifecycleRandom;
      let routineRandom: NamedRandomState | undefined;
      let nextDecisionDelay = policy.decisionIntervalMs;
      let decisionSize: number;
      if (utilityPolicy === undefined) {
        const trial = chooseRoutine(view, viewActor, item.dueAt, policy);
        if (sameAction(trial.selectedAction, viewActor.selectedAction)) unchanged = trial;
        decisionSize = 2 + (wellbeingPolicy === undefined ? 0 : 1) + plantTotal;
      } else {
        // The decision is indivisible: its integrations, selection and plan fit whole or not at all.
        const commandId = (drain.dispatched as ScheduledKernelInput).commandId;
        answer = utilityAnswerAt(input, utilityDecisions.length);
        const trial = selectUtility(
          view,
          viewActor,
          item.dueAt,
          policy,
          commandId,
          input.learnedCognition,
          decisionRandom,
          answer,
        );
        selection = trial;
        routineRandom = trial.randomState;
        nextDecisionDelay = trial.nextDecisionDelay ?? policy.decisionIntervalMs;
        const trialPlan = planDecision(
          view,
          viewActor,
          trial.trace.selectedAction,
          trial.work?.inPlace ? undefined : trial.target,
          viewActor.selectedAction,
          item.dueAt,
          commandId,
        );
        if (
          trial.work?.inPlace !== true &&
          stepEvents(trialPlan.steps) === 0 &&
          sameAction(trial.trace.selectedAction, viewActor.selectedAction)
        )
          unchanged = Object.freeze({
            ...trial.trace,
            outcomeLinks: Object.freeze([...trialPlan.links]),
          });
        decisionSize =
          integrationEvents(dueActor, item.dueAt) +
          (resident ? 0 : pendingPlants(item.dueAt).length) +
          pendingWater(item.dueAt).length +
          1 +
          (trial.work?.inPlace ? MAX_WORK_EVENTS : 0) +
          stepEvents(trialPlan.steps);
        for (const step of trialPlan.steps) {
          if (step.kind === "start" || step.kind === "replan")
            decisionSize += shelterEventCount(
              event(step.kind === "start" ? "movement.started" : "movement.replanned", item.dueAt, {
                objectId: dueActor.objectId,
                movement: step.record,
              } as never),
            );
          else if (step.kind === "interrupt")
            decisionSize += shelterEventCount(
              event("movement.interrupted", item.dueAt, {
                objectId: dueActor.objectId,
                movementId: step.movementId,
                position: step.position,
              } as never),
            );
        }
      }
      const commitDecisionTime =
        unchanged !== undefined &&
        spec.move === undefined &&
        lifecyclePolicy !== undefined &&
        utilityPolicy?.repertoire !== undefined &&
        item.dueAt > current().simulationTime;
      const checkpointWater = commitDecisionTime ? pendingWater(item.dueAt).length : 0;
      const requiredEvents =
        unchanged === undefined
          ? decisionSize
          : commitDecisionTime
            ? Math.max(1, checkpointWater)
            : 0;
      if (context.eventCount() + requiredEvents > payload.maxEvents) {
        if (utilityPolicy !== undefined && context.eventCount() === 0) invalid("payload.maxEvents");
        // Replay must size this same plan even though the action remains due.
        if (selection?.live) utilityDecisions.push({ ...selection.live, deferred: true });
        complete = false;
        break;
      }
      if (
        spec.scheduled !== undefined &&
        (item.id !== spec.scheduled.scheduleId || item.dueAt !== spec.scheduled.dueAt)
      )
        throw new RefusalSignal(
          refusal("precondition-failed", "input.scheduled.scheduleId", `${FIRST_DUE_CHECK}@1`),
        );
      const actor = current().entities.find((entity) => entity.objectId === item.payload.objectId);
      if (actor === undefined || item.dueAt < current().simulationTime)
        throw new RangeError("scheduled actor or deadline no longer matches physical state");
      let decision: DecisionTrace;
      if (unchanged !== undefined) {
        // Commit the lifecycle horizon observed by this dispatched draw, including shared streams.
        // Otherwise a continuation would replay its speculative lifecycle draws before the routine.
        if (commitDecisionTime) {
          integrateWaters(item.dueAt);
          if (current().simulationTime < item.dueAt) emit(event("time.advanced", item.dueAt, {}));
        }
        decision = unchanged;
      } else if (utilityPolicy === undefined) {
        integrateActor(actor, item.dueAt);
        integratePlants(item.dueAt);
        const currentActor = currentActorOf(actor.objectId);
        decision = chooseRoutine(current(), currentActor, item.dueAt, policy);
        emit(
          event("routine.selected", item.dueAt, {
            objectId: actor.objectId,
            action: decision.selectedAction,
          }),
        );
      } else {
        integrateActor(actor, item.dueAt);
        // A resident decides many times a day, and an act of its work settles its own plant.
        if (resident) integrateWaters(item.dueAt);
        else integratePlants(item.dueAt);
        const currentActor = currentActorOf(actor.objectId);
        const commandId = (drain.dispatched as ScheduledKernelInput).commandId;
        scoringState = current();
        const scoring = selectUtility(
          scoringState,
          currentActor,
          item.dueAt,
          policy,
          commandId,
          input.learnedCognition,
          decisionRandom,
          answer,
        );
        selection = scoring;
        routineRandom = scoring.randomState;
        nextDecisionDelay = scoring.nextDecisionDelay ?? policy.decisionIntervalMs;
        emit(
          event("routine.selected", item.dueAt, {
            objectId: actor.objectId,
            action: scoring.trace.selectedAction,
          }),
        );
        const plan = planDecision(
          current(),
          currentActor,
          scoring.trace.selectedAction,
          scoring.work?.inPlace ? undefined : scoring.target,
          currentActor.selectedAction,
          item.dueAt,
          commandId,
        );
        executePlan(actor.objectId, plan, item.dueAt);
        const worked =
          scoring.work?.inPlace === true &&
          performWork(actor.objectId, scoring.work.command, commandId);
        decision = Object.freeze({
          ...scoring.trace,
          outcomeLinks: Object.freeze([
            ...plan.links,
            ...(worked ? [`work:${scoring.work!.command.type}:${commandId}`] : []),
          ]),
        });
        if (shelterChanged || worked) {
          engine = run = buildRun();
          shelterChanged = false;
        } else refreshRun(engine, [actor.objectId]);
      }
      if (selection?.live) utilityDecisions.push(selection.live);
      if (input.retainUtilityInputs && utilityPolicy !== undefined) {
        utilityInputs.push({
          schemaVersion: 1,
          evaluator: { name: UTILITY_SCORER, version: UTILITY_SCORER_VERSION },
          manifest: pack,
          state: scoringState,
          actorId: actor.objectId,
          commandId: decodeOpaqueId(
            (drain.dispatched as ScheduledKernelInput).commandId,
            "CommandId",
          ),
          simulationTime: item.dueAt,
          randomState: decisionRandom,
          ...(selection?.live?.record.status === "picked"
            ? { utilityAnswer: selection.live.record.choice }
            : {}),
          ...(input.learnedCognition ? { learnedCognition: input.learnedCognition } : {}),
        });
      }
      if (routineRandom !== undefined) {
        lifecycleRandom = routineRandom;
        randomLog.push({ time: item.dueAt, random: routineRandom, dispatched: true });
      }
      pushDraft(Object.freeze({ kind: "routine", decision }), item.dueAt);
      if (selection?.request)
        pushDraft(
          Object.freeze({ kind: PLANNING_REQUEST_KIND, decision: selection.request }),
          item.dueAt,
        );
      const nextDueAt = item.dueAt + nextDecisionDelay;
      if (utilityPolicy?.repertoire !== undefined && nextDueAt > MAX_TIME)
        throw new RefusalSignal(
          refusal(
            "precondition-failed",
            `schedules[${input.schedules.findIndex((scheduled) => scheduled.id === item.id)}].dueAt`,
          ),
        );
      reschedule(item, nextDueAt as SimTimeMs);
      unserved.clear();
      redecideImpossible(item.dueAt, new Set([actor.objectId]));
      dispatched += 1;
      if (spec.scheduled !== undefined) {
        // A scheduled decision stops once it has been dispatched; it never advances time further.
        finished = true;
        break;
      }
    }
    return complete;
  }
  if (spec.policyProposal !== undefined) {
    if (input.policyProposalAuthorized !== true) invalid("payload.evaluationId");
    const actor = currentActorOf(attribution.effectiveActorId as ObjectId);
    if (actor.needs === undefined || !active(actor) || utilityPolicy === undefined)
      invalid("input.attribution.effectiveActorId");
    const at = current().simulationTime;
    integrateActor(actor, at);
    integratePlants(at);
    const before = currentActorOf(actor.objectId);
    const selected = spec.policyProposal;
    const target =
      selected.kind === "stay" ? undefined : objectsOf(current(), selected.targetObjectId);
    if (
      selected.kind !== "stay" &&
      (target === undefined ||
        !active(target) ||
        target.spaceId !== before.spaceId ||
        target.pose.frameId !== before.pose.frameId ||
        target.pose.frameVersion !== before.pose.frameVersion ||
        (selected.kind === "seek-shelter"
          ? target.shelter === undefined
          : target.resource?.kind !== (selected.kind === "seek-food" ? "food" : "water")))
    )
      invalid("payload.proposal.targetObjectId");
    emit(event("routine.selected", at, { objectId: actor.objectId, action: selected }));
    const plan = planDecision(
      current(),
      before,
      selected,
      target,
      before.selectedAction,
      at,
      context.command.commandId,
    );
    executePlan(actor.objectId, plan, at);
    pushDraft(
      {
        kind: "routine",
        decision: {
          schemaVersion: 1,
          objectId: actor.objectId,
          inputRevision: startRevision,
          simulationTime: at,
          policyVersion: policy.version,
          selectionTier: "policy",
          candidates: [{ action: selected, features: {}, score: 0n }],
          selectedAction: selected,
          perceptionRefs: [],
          beliefRefs: [],
          memoryRefs: [],
          randomDraws: [],
          outcomeLinks: plan.links,
        },
      },
      at,
    );
    const scheduled = decisionsOf(schedules).find(
      (item) => item.payload.objectId === actor.objectId,
    );
    if (scheduled !== undefined)
      reschedule(scheduled, (at + policy.decisionIntervalMs) as SimTimeMs);
    redecideImpossible(at, new Set([actor.objectId]));
  } else if (spec.move !== undefined) {
    // A movement or portal command moves the world time to its last event. Up to each of its
    // events, the world time it passes runs as in `world.advance`, through the same systems and in
    // the same order: environment and ecology boundaries, every actor's exposure and wellbeing
    // crossings, lifecycle (drawing from the `lifecycle` stream in the same order), routine movers,
    // dwells and other actors' decisions. Each lands at its own time, before the command's events at
    // that time. Three things differ:
    // - the mover's movement events come only from the command, never from the routine movers;
    // - its decision, and any decision already due when the command starts, falls due at the
    //   command's end instead;
    // - when the mover dies, its movement is interrupted there (`movement.interrupted`, then
    //   `lifecycle.died`) and the move ends at that time.
    //
    // The time a move may pass is bounded (`movement.passed-time@2`, `precondition-failed`): at most
    // one `decisionIntervalMs` of the policy, and at most `world.advance`'s per-call event and
    // decision budgets.
    const start = current().simulationTime;
    const passedTime = (path: string): never => {
      throw new RefusalSignal(
        refusal("precondition-failed", path, `${PASSED_TIME_CHECK}@${PASSED_TIME_VERSION}`),
      );
    };
    let ended = false;
    /**
     * Journals the mover's location at `at` as a decision's move does. Whatever shelter protects is
     * integrated first under the shelter it was in (a needs actor's needs and wellbeing, a plant's
     * growth) and continues under the new one: an actor's exposure is re-seeded, and a plant's
     * growth is rebuilt with the run. `reserve` events must still fit after it.
     */
    const relocate = (
      at: SimTimeMs,
      locationId: string | null,
      planId: string,
      reserve: number,
    ): void => {
      const actor = objectsOf(current(), mover as string);
      if (actor === undefined || !active(actor)) return;
      if ((actor.locationId ?? null) === locationId) return;
      const plant = pendingPlants(at).includes(actor.objectId);
      const integration = integrationEvents(actor, at) + (plant ? 1 : 0);
      if (context.eventCount() + integration + 1 + reserve > payload.maxEvents)
        passedTime("events");
      integrateActor(actor, at);
      if (plant) integratePlant(actor.objectId, at);
      emit(
        event("location.changed", at, {
          objectId: actor.objectId,
          locationId: locationId as ObjectId | null,
          planId,
        }),
      );
      if (run === undefined) return;
      if (current().ecology?.plants.some((entry) => entry.objectId === actor.objectId))
        run = buildRun();
      else if (actor.needs !== undefined) refreshRun(run, [actor.objectId]);
    };
    spec.move({
      state: startState,
      command: { type: context.command.type, commandId: context.command.commandId },
      payload: context.payload,
      indexFactory: input.spatialIndexFactory ?? createQuadtreeSpatialIndex,
      emit: (type, data, time) => {
        // The world time's events come only from its systems, never from the movement handler.
        if (!handlerTypes(context.command.type).includes(type))
          throw new RangeError("a movement handler emitted an event its command does not own");
        if (ended) return;
        if (time - start > policy.decisionIntervalMs) passedTime("state.simulationTime");
        // Where the walk enters or leaves a shelter's declared cover by this event's time, its
        // location changes there, after the world time up to that millisecond.
        for (;;) {
          const walking = objectsOf(current(), mover as string);
          const walk = walking?.movement?.status === "active" ? walking.movement : undefined;
          const change =
            walk === undefined
              ? undefined
              : coverChanges(
                  current(),
                  walking!,
                  walk,
                  current().simulationTime,
                  follows(walking!),
                )[0];
          if (walk === undefined || change === undefined || change.time > time) break;
          const changeAt = change.time as SimTimeMs;
          if (!advanceTo(changeAt, (changeAt - 1n) as SimTimeMs)) passedTime("events");
          ended = moverDied();
          if (ended) return;
          relocate(changeAt, change.locationId, walk.movementId, 1);
        }
        // Dwells due at `time` fall due after the command's events at that time.
        if (!advanceTo(time as SimTimeMs, (time - 1n) as SimTimeMs)) passedTime("events");
        ended = moverDied();
        if (ended) return;
        if (context.eventCount() + pendingWater(time as SimTimeMs).length >= payload.maxEvents)
          passedTime("events");
        integrateWaters(time as SimTimeMs);
        const at = time as SimTimeMs;
        // A move off the spot leaves the mover's location as it sets out, unless a mover the world
        // time follows starts under a declared cover: then it is in that shelter, and leaves where
        // the walk crosses the cover's boundary (above), if it ever does (`startLocation`).
        if (type === "movement.started" || type === "movement.replanned") {
          const movement = (data as { readonly movement: MovementRecord }).movement;
          const moving = objectsOf(current(), mover as string);
          const setOut =
            moving === undefined
              ? undefined
              : startLocation(current(), moving, movement, follows(moving));
          if (setOut !== undefined) relocate(at, setOut, movement.movementId, 1);
        }
        const changing = event(type as WorldEvent["type"], at, data as never);
        if (context.eventCount() + 1 + shelterEventCount(changing) > payload.maxEvents)
          passedTime("events");
        emit(changing);
        // Where it stops, it is in the shelter standing there, or on open ground.
        if (type === "movement.completed" || type === "movement.interrupted") {
          const actor = objectsOf(current(), mover as string) as WorldEntity;
          const movementId = (data as { readonly movementId: string }).movementId;
          relocate(at, shelterAt(current(), actor, actor.pose.coordinates), movementId, 0);
        }
      },
    });
    const through = current().simulationTime;
    integrateWaters(through);
    if (through > start) {
      if (!fireDwells(through)) passedTime("events");
      // The mover's decision, and any already due at the start, is due at the final time, so the
      // next `world.advance` runs it first, never in the past.
      for (const item of decisionsOf(schedules))
        if (item.dueAt < through) reschedule(item, through);
    }
  } else if (spec.type === "world.weather.set") {
    for (const actor of actors) integrateActor(actor, current().simulationTime);
    // Plants are integrated first, under the rain still in force.
    integratePlants(current().simulationTime);
    emit(
      event("weather.changed", current().simulationTime, {
        rainIntensity: payload.rainIntensity as number,
        ...rainSettlement(
          current().simulationTime,
          payload.rainIntensity !== current().weather.rainIntensity,
        ),
      }),
    );
    for (const item of decisionsOf(schedules)) reschedule(item, current().simulationTime);
  } else {
    advanceTo(payload.targetTime, payload.targetTime);
    if (spec.scheduled !== undefined && !finished)
      throw new RefusalSignal(
        refusal("precondition-failed", "input.scheduled.scheduleId", `${FIRST_DUE_CHECK}@1`),
      );
    if (complete && !finished) {
      if (
        context.eventCount() + perActor * livingActorsOf(current()).length + plantTotal + 1 >
        payload.maxEvents
      ) {
        complete = false;
        stage = "finalize";
      } else {
        integrateWaters(payload.targetTime);
        // A lazy advance leaves needs, wellbeing and plants stored with their `integratedAt`.
        if (payload.lazy !== true) {
          for (const actor of livingActorsOf(current())) integrateActor(actor, payload.targetTime);
          integratePlants(payload.targetTime);
        }
        if (current().simulationTime < payload.targetTime)
          emit(event("time.advanced", payload.targetTime, {}));
      }
    }
  }
  const declared = createWorldState(current());
  // Lifecycle groups planned beyond the state's final time (a stopped call) are rolled back whole.
  // A routine draft (and its planning request) is recorded only for a dispatched decision and is
  // always kept: an unchanged decision journals nothing, so it may lie beyond the state's final time.
  const finalTime = declared.simulationTime;
  const keptDrafts = decisionDrafts.filter(
    (draft, index) =>
      draft.kind === "routine" ||
      draft.kind === PLANNING_REQUEST_KIND ||
      (draftTimes[index] as bigint) <= finalTime,
  );
  let keptRandom: NamedRandomState = input.randomState;
  for (const entry of randomLog)
    if (entry.dispatched || entry.time <= finalTime) keptRandom = entry.random;
  const inputIdentity = spec.inputIdentity(keptRandom);
  return Object.freeze({
    scheduleMutations: Object.freeze(scheduleMutations),
    decisionDrafts: Object.freeze(keptDrafts),
    ...(lifecyclePolicy === undefined && utilityPolicy?.repertoire === undefined
      ? {}
      : { randomState: keptRandom }),
    projectionDelta: Object.freeze({
      schemaVersion: 1,
      partitionId: declared.partitionId,
      fromRevision: startRevision,
      toRevision: declared.revision,
      delta: declared,
    }),
    extra: Object.freeze({
      schedules,
      complete,
      stage,
      inputIdentity,
      ...(utilityDecisions.length ? { utilityDecisions: Object.freeze(utilityDecisions) } : {}),
      ...(utilityInputs.length ? { utilityInputs: Object.freeze(utilityInputs) } : {}),
    }),
  });
}

type WorldPrecondition = PreconditionContext<WorldState, WorldKernelInput>;
type WorldInvariantSubject = InvariantContext<WorldState, WorldEvent> & {
  readonly state: WorldState;
};

function worldPayload(context: WorldPrecondition): WorldCommandPayload {
  return context.payload as WorldCommandPayload;
}

/**
 * A world check. One not tied to commands checks a whole state, as `checkWholeWorld` runs it, so it
 * says whether it reads the pack's behaviour policy (`readsPolicy`): a world with no policy runs
 * those that do not (`worldStateChecks({ policyFree: true })`).
 */
type WorldCheck<TSubject> = NamedCheck<TSubject> &
  (
    | { readonly commands: readonly string[]; readonly readsPolicy?: undefined }
    | { readonly commands?: undefined; readonly readsPolicy: boolean }
  );

/** The world kernel's checks: it refuses a check not tied to commands that leaves out `readsPolicy`. */
class WorldCheckRegistry<TSubject> extends CheckRegistry<TSubject> {
  override register(check: WorldCheck<TSubject>): RegistrationResult {
    const candidate = check as Partial<NamedCheck<TSubject>> | null;
    if (
      candidate !== null &&
      typeof candidate === "object" &&
      candidate.commands === undefined &&
      typeof candidate.readsPolicy !== "boolean"
    )
      return registrationRefusal("missing-registration-part", "check.readsPolicy");
    return super.register(check);
  }
}

function registerWorldChecks(
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  const results = [
    preconditions.register({
      name: "world.advance.no-weather-change",
      version: 1,
      commands: ["world.advance"],
      check: (context) =>
        worldPayload(context).rainIntensity === undefined ? undefined : "payload.rainIntensity",
    }),
    preconditions.register({
      name: "world.weather.bounded-current-time-intensity",
      version: 1,
      commands: ["world.weather.set"],
      check: (context) => {
        const payload = worldPayload(context);
        if (context.input.continuation !== undefined) return "continuation";
        if (
          !Number.isSafeInteger(payload.rainIntensity) ||
          (payload.rainIntensity ?? -1) < 0 ||
          (payload.rainIntensity ?? 10001) > 10000
        )
          return "payload.rainIntensity";
        return undefined;
      },
    }),
    preconditions.register({
      name: "process.state-matches-policy",
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => worldProcessDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: "process.journaled-commands",
      version: 1,
      readsPolicy: true,
      check: ({ initial, state, events }) =>
        activePolicy === undefined
          ? undefined
          : processJournalDisagreement(activePolicy, initial, state, events),
    }),
    preconditions.register({
      name: SURFACE_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => surfaceDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: SURFACE_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        activePolicy === undefined ? undefined : surfaceDisagreement(activePolicy, state),
    }),
    invariants.register({
      name: "surface.journaled",
      version: 1,
      readsPolicy: true,
      check: ({ initial, events }) => surfaceJournalDisagreement(initial, events),
    }),
    preconditions.register({
      name: ENVIRONMENT_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => environmentDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: ENVIRONMENT_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        activePolicy === undefined ? undefined : environmentDisagreement(activePolicy, state),
    }),
    preconditions.register({
      name: ECOLOGY_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) =>
        (activePlace ? ecologyPlaceDisagreement : ecologyDisagreement)(
          input.pack.pack.policy,
          state,
        ),
    }),
    invariants.register({
      name: ECOLOGY_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ initial, state, events }) => {
        if (activePolicy === undefined) return undefined;
        const disagreement = (activePlace ? ecologyPlaceDisagreement : ecologyDisagreement)(
          activePolicy,
          state,
        );
        if (disagreement !== undefined) return disagreement;
        const weatherIndex = events.findIndex(
          (event) =>
            event.type === "resource.weather-integrated" &&
            !activePolicy!.ecology?.waterHolders?.some(
              (holder) => holder.objectId === event.payload.objectId,
            ),
        );
        if (weatherIndex >= 0) return `events[${weatherIndex}].payload.objectId`;
        if ((activePolicy.ecology?.waterHolders?.length ?? 0) > 0) {
          let weatherState = initial;
          const boundaryWater = new Map<string, ReturnType<typeof waterAt>>();
          for (const [index, event] of events.entries()) {
            if (event.type === "weather.transitioned") {
              for (const entry of weatherState.ecology?.waterHolders ?? [])
                boundaryWater.set(
                  entry.objectId,
                  waterAt(weatherState, entry.objectId, event.simulationTime, activePolicy),
                );
            }
            if (event.type === "resource.weather-integrated") {
              const expected =
                boundaryWater.get(event.payload.objectId) ??
                waterAt(weatherState, event.payload.objectId, event.simulationTime, activePolicy);
              boundaryWater.delete(event.payload.objectId);
              if (canonicalSerialize(expected) !== canonicalSerialize(event.payload))
                return `events[${index}].payload`;
            }
            weatherState = reduceWorldEvent(weatherState, event);
          }
        }
        const stages = new Map(
          initial.ecology?.plants.map((plant) => [plant.objectId, plant.stage]),
        );
        const spoiling = ecologySpoils(activePolicy.ecology);
        // The reducer pins a spoiled quantity to the food held; this catches an omitted one.
        let held = spoiling ? initial : undefined;
        for (const [index, event] of events.entries()) {
          const before = held;
          if (held !== undefined) held = reduceWorldEvent(held, event);
          // A plot planted again within the same command grows from its first stage.
          if (event.type === "plot.planted") stages.set(event.payload.plantId, 0);
          if (event.type !== "growth.stage-changed") continue;
          const plant = activePolicy.ecology?.plants.find(
            (candidate) => candidate.objectId === event.payload.objectId,
          );
          const stage = plant?.stages[event.payload.stageIndex];
          if (stage?.spoils !== true && event.payload.spoiled !== undefined)
            return `events[${index}].payload.spoiled`;
          if (
            stage?.spoils === true &&
            event.payload.spoiled === undefined &&
            (before?.entities.find((entity) => entity.objectId === event.payload.objectId)?.resource
              ?.quantity ?? 0) > 0
          )
            return `events[${index}].payload.spoiled`;
          if (
            !plant?.stages.some((candidate) => candidate.yield !== undefined) &&
            event.payload.yield === undefined
          )
            continue;
          if (
            stage === undefined ||
            event.payload.stageIndex !== (stages.get(event.payload.objectId) ?? -1) + 1 ||
            stage.name !== event.payload.stageName ||
            stage.yield?.quantity !== event.payload.yield?.quantity
          )
            return `events[${index}].payload.yield`;
          stages.set(event.payload.objectId, event.payload.stageIndex);
        }
        return undefined;
      },
    }),
    preconditions.register({
      name: WELLBEING_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => wellbeingDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: WELLBEING_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        activePolicy === undefined ? undefined : wellbeingDisagreement(activePolicy, state),
    }),
    preconditions.register({
      name: LIFECYCLE_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => lifecycleDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: LIFECYCLE_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        activePolicy === undefined ? undefined : lifecycleDisagreement(activePolicy, state),
    }),
    invariants.register({
      name: "lifecycle.successor-distinct",
      version: 1,
      readsPolicy: false,
      check: ({ state, events }) => {
        const index = events.findIndex(
          (event) =>
            event.type === "lifecycle.successor-intended" &&
            (event.payload.successorId === event.payload.objectId ||
              state.entities.some((entity) => entity.objectId === event.payload.successorId)),
        );
        return index < 0 ? undefined : `events[${index}].payload.successorId`;
      },
    }),
    preconditions.register({
      name: PLAN_MATCHES_ACTION_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => utilityPlanDisagreement(input.pack.pack.policy, state),
    }),
    invariants.register({
      name: PLAN_MATCHES_ACTION_CHECK,
      version: 1,
      readsPolicy: true,
      check: ({ state }) =>
        activePolicy === undefined ? undefined : utilityPlanDisagreement(activePolicy, state),
    }),
    preconditions.register({
      name: FIRST_DUE_CHECK,
      version: 1,
      commands: ["world.decision"],
      check: ({ input }) => {
        const scheduled = (input.input as { scheduled?: ScheduledKernelInput }).scheduled;
        const first = decisionsOf(createScheduleQueue(input.schedules))[0];
        return first !== undefined && scheduled !== undefined && first.id === scheduled.scheduleId
          ? undefined
          : "input.scheduled.scheduleId";
      },
    }),
    preconditions.register({
      name: "world.entity-budget-and-pinned-archetypes",
      version: 1,
      readsPolicy: false,
      check: ({ state, input }) => {
        if (state.entities.length > WORLD_MAX_THINGS) return "state.entities";
        const index = state.entities.findIndex(
          (entity) =>
            !input.pack.pack.archetypes.includes(entity.archetypeId) &&
            !isBroughtArchetype(entity.archetypeId),
        );
        return index < 0 ? undefined : `state.entities[${index}].archetypeId`;
      },
    }),
    preconditions.register({
      name: "world.entity-limit",
      version: 1,
      commands: ["object.create", "world.entity.create", "world.portal.create"],
      check: ({ state, command, payload }) => {
        // A portal on an existing host adds no entity.
        if (
          command.type === "world.portal.create" &&
          state.entities.some((entity) => entity.objectId === (payload as { id: unknown }).id)
        )
          return undefined;
        // Pending births keep their room, so no creation strands the world past its bound.
        return state.entities.length + gestatingCount(state) >= WORLD_MAX_THINGS
          ? "state.entities"
          : undefined;
      },
    }),
    // Objects made in play raise the world bound, never the actor bound advancing relies on.
    preconditions.register({
      name: "world.actor-limit",
      version: 1,
      commands: ["world.entity.create", "world.portal.create"],
      check: ({ state, command, payload, input }) => {
        const definitions = input.branchAuthoringDefinitions;
        if (!definitions) return undefined;
        let created: { readonly needs?: unknown } | undefined;
        try {
          if (command.type === "world.entity.create")
            created = authoredEntity(state, payload, definitions);
          else {
            const event = authoredPortal(state, payload, definitions, "create");
            created = event.type === "object.created" ? event.payload.object : undefined;
          }
        } catch {
          return undefined; // The command refuses a malformed payload itself.
        }
        if (created?.needs === undefined) return undefined;
        // A pending birth adds a lifecycle entry, one per actor, so it keeps its slot here too.
        return actorCount(state) + gestatingCount(state) >= LIFECYCLE_MAX_ENTRIES
          ? "state.entities"
          : undefined;
      },
    }),
    // However an actor is made, no command leaves more than `world.advance`'s event budget covers.
    invariants.register({
      name: "world.actor-bound",
      version: 1,
      readsPolicy: false,
      check: ({ state }) =>
        actorCount(state) > LIFECYCLE_MAX_ENTRIES ? "state.entities" : undefined,
    }),
    preconditions.register({
      name: "world.need-remainders-within-denominator",
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => {
        const interval = input.pack.pack.policy.decisionIntervalMs;
        const index = state.entities.findIndex(
          (entity) =>
            entity.needs !== undefined &&
            (entity.needs.hungerRemainder >= interval ||
              entity.needs.wetnessRemainder >= interval * WETNESS_SCALE),
        );
        return index < 0 ? undefined : `state.entities[${index}].needs`;
      },
    }),
    invariants.register({
      name: "world.state-valid",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        try {
          validateWorldState(state);
          return undefined;
        } catch {
          return "state";
        }
      },
    }),
    invariants.register({
      name: "world.revision-counts-events",
      version: 1,
      readsPolicy: false,
      check: ({ initial, state, events }) =>
        state.revision === initial.revision + BigInt(events.length) ? undefined : "state.revision",
    }),
    invariants.register({
      name: "world.simulation-time-monotonic",
      version: 1,
      readsPolicy: false,
      check: ({ initial, state }) =>
        state.simulationTime >= initial.simulationTime ? undefined : "state.simulationTime",
    }),
    // Needs are integrated lazily, so an act's state may hold them behind its clock, never ahead.
    // A world with no behaviour policy runs no acts: at its birth and restart they must be up to it.
    invariants.register({
      name: "world.needs-integrated-through-now",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        const index = state.entities.findIndex(
          (entity) =>
            entity.needs !== undefined &&
            (entity.needs.integratedAt > state.simulationTime ||
              (activeActless && entity.needs.integratedAt < state.simulationTime) ||
              entity.needs.hungerRemainder < 0n ||
              entity.needs.wetnessRemainder < 0n),
        );
        return index < 0 ? undefined : `state.entities[${index}].needs`;
      },
    }),
  ];
  return results.find((result) => !result.ok) ?? { ok: true };
}

function worldCommand(
  type: WorldCommandType,
  version: number,
  idempotentNoOp: boolean,
): CommandRegistration<WorldState, WorldKernelInput, WorldEvent, WorldHandlerExtra> {
  return {
    type,
    version,
    owner: WORLD_OWNER,
    expectedRevision: "continuation-or-optional",
    idempotentNoOp,
    validatePayload: version === 2 ? validateWeatherV2 : validateWorldPayload,
    handler: runWorldCommand,
  };
}

export interface PolicyProposalPayload {
  readonly schemaVersion: 1;
  readonly evaluationId: string;
  readonly proposal: CompiledPolicyProposal;
}

function validatePolicyProposalPayload(payload: unknown): void {
  canonicalSerialize(payload);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const value = payload as Record<string, unknown>;
  if (
    Object.keys(value).sort().join() !== "evaluationId,proposal,schemaVersion" ||
    value.schemaVersion !== 1
  )
    invalid("payload");
  if (
    typeof value.evaluationId !== "string" ||
    !/^policy-evaluation:[0-9a-f]{64}$/u.test(value.evaluationId)
  )
    invalid("payload.evaluationId");
  const proposal = value.proposal as Record<string, unknown> | null;
  if (typeof proposal !== "object" || proposal === null || Array.isArray(proposal))
    invalid("payload.proposal");
  if (proposal.kind === "stay") {
    if (Object.keys(proposal).join() !== "kind") invalid("payload.proposal");
  } else if (["seek-food", "seek-water", "seek-shelter"].includes(proposal.kind as string)) {
    if (
      Object.keys(proposal).sort().join() !== "kind,targetObjectId" ||
      typeof proposal.targetObjectId !== "string" ||
      !proposal.targetObjectId
    )
      invalid("payload.proposal");
  } else invalid("payload.proposal.kind");
}

export interface TellPayload {
  readonly schemaVersion: 1;
  readonly recipientId: string;
  readonly subjectId: string;
  readonly relation: BeliefRelation;
}

export interface DemonstratePayload {
  readonly schemaVersion: 1;
  readonly recipientId: string;
  readonly objectId: string;
  readonly kind: "food" | "water";
}

export interface TeachPayload extends TellPayload {
  readonly topic: string;
  readonly learningGoal: string;
  readonly evidence: readonly string[];
}

function validateTeachPayload(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const value = payload as Record<string, unknown>;
  for (const key of Object.keys(value))
    if (
      ![
        "schemaVersion",
        "recipientId",
        "subjectId",
        "relation",
        "topic",
        "learningGoal",
        "evidence",
      ].includes(key)
    )
      invalid("payload");
  validateTellPayload({
    schemaVersion: value.schemaVersion,
    recipientId: value.recipientId,
    subjectId: value.subjectId,
    relation: value.relation,
  });
  for (const key of ["topic", "learningGoal"] as const) {
    const text = value[key];
    if (typeof text !== "string" || text.length === 0 || text.length > 512 || text.trim() !== text)
      invalid(`payload.${key}`);
  }
  if (!Array.isArray(value.evidence) || value.evidence.length === 0 || value.evidence.length > 32)
    invalid("payload.evidence");
  for (const id of value.evidence as unknown[])
    if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.trim() !== id)
      invalid("payload.evidence");
}

const TELL_PRESENT = "social.tell-present";
const TELL_SUBJECT = "social.tell-subject";

function validateTellPayload(payload: unknown): void {
  try {
    canonicalSerialize(payload);
  } catch {
    invalid("payload");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const value = payload as Record<string, unknown>;
  for (const member of Object.keys(value)) {
    if (!["schemaVersion", "recipientId", "subjectId", "relation"].includes(member))
      invalid("payload");
  }
  if (value.schemaVersion !== 1) invalid("payload.schemaVersion");
  for (const member of ["recipientId", "subjectId"] as const) {
    const id = value[member];
    if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.trim() !== id)
      invalid(`payload.${member}`);
  }
  if (!BELIEF_RELATIONS.includes(value.relation as BeliefRelation)) invalid("payload.relation");
}

function tellPresence({ state, input, command }: WorldPrecondition): string | undefined {
  const speaker = state.entities.find(
    (entity) => entity.objectId === input.attribution.effectiveActorId,
  );
  if (speaker?.needs === undefined || !entityIsActive(speaker)) return "input.attribution";
  const { recipientId } = command.payload as TellPayload;
  const recipient = state.entities.find((entity) => entity.objectId === recipientId);
  if (
    recipient?.needs === undefined ||
    !entityIsActive(recipient) ||
    recipient === speaker ||
    recipient.spaceId !== speaker.spaceId ||
    recipient.pose.frameId !== speaker.pose.frameId ||
    recipient.pose.frameVersion !== speaker.pose.frameVersion
  )
    return "payload.recipientId";
  const position = (entity: WorldEntity) =>
    entity.movement?.status === "active"
      ? positionAt(entity.movement.segment, state.simulationTime)
      : entity.pose.coordinates;
  return distanceFloor(position(speaker), position(recipient)) <=
    (input.pack.pack.policy.utility?.perceptionRange ?? 0n)
    ? undefined
    : "payload.recipientId";
}

function validateLeadPayload(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  const keys = Object.hasOwn(fields, "recipientId")
    ? ["recipientId", "destinationId"]
    : ["guideId", "invitationId"];
  if (Object.keys(fields).some((key) => key !== "schemaVersion" && !keys.includes(key)))
    invalid("payload");
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  for (const key of keys) {
    const id = fields[key];
    if (typeof id !== "string" || !id.length || id.length > 512 || id.trim() !== id)
      invalid(`payload.${key}`);
  }
}

function socialChoicePayload(payload: unknown, keys: readonly string[]): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  if (Object.keys(fields).some((key) => key !== "schemaVersion" && !keys.includes(key)))
    invalid("payload");
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  for (const key of keys) {
    const value = fields[key];
    if (
      typeof value !== "string" ||
      !value.length ||
      value.length > 512 ||
      value.trim() !== value ||
      (key === "reason" && value.includes("\u0000"))
    )
      invalid(`payload.${key}`);
  }
}

function socialChoiceEvent(context: WorldContext) {
  return {
    schemaVersion: 1 as const,
    tenantId: context.state.tenantId,
    worldId: context.state.worldId,
    timelineId: context.state.timelineId,
    partitionId: context.state.partitionId,
    simulationTime: context.state.simulationTime,
    attribution: decodeAttributionEnvelope(context.input.attribution),
    policyVersions: context.input.policies.policyVersions,
  };
}

function runPromise(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, command, input } = context;
  const actor = state.entities.find(
    (entity) => entity.objectId === input.attribution.effectiveActorId,
  );
  if (actor?.needs === undefined || !entityIsActive(actor))
    throw new RefusalSignal(refusal("precondition-failed", "input.attribution"));
  const fields = context.payload as {
    recipientId?: string;
    text?: string;
    deadline?: SimTimeMs;
    promiseId?: string;
  };
  let promise: WorldPromise;
  if (command.type === "social.promise") {
    const recipient = state.entities.find((entity) => entity.objectId === fields.recipientId);
    if (recipient?.needs === undefined || !entityIsActive(recipient) || recipient === actor)
      throw new RefusalSignal(refusal("precondition-failed", "payload.recipientId"));
    if (fields.deadline! <= state.simulationTime)
      throw new RefusalSignal(refusal("precondition-failed", "payload.deadline"));
    if (state.promises?.some((p) => p.promiseId === command.commandId))
      throw new RefusalSignal(refusal("precondition-failed", "command.commandId"));
    promise = {
      promiseId: command.commandId,
      promisorId: actor.objectId,
      recipientId: recipient.objectId,
      text: fields.text!,
      createdAt: state.simulationTime,
      deadline: fields.deadline!,
    };
  } else {
    const pending = state.promises?.find((p) => p.promiseId === fields.promiseId);
    if (
      pending === undefined ||
      pending.promisorId !== actor.objectId ||
      pending.deadline <= state.simulationTime
    )
      throw new RefusalSignal(refusal("precondition-failed", "payload.promiseId"));
    promise = pending;
  }
  context.emit({
    ...socialChoiceEvent(context),
    type:
      command.type === "social.promise"
        ? "social.promised"
        : command.type === "social.promise-keep"
          ? "social.promise-kept"
          : "social.promise-broken",
    payload: promise,
  });
  return immediateCommandResult(context);
}

function validatePromisePayload(type: string, payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  const keys =
    type === "social.promise"
      ? ["schemaVersion", "recipientId", "text", "deadline"]
      : ["schemaVersion", "promiseId"];
  if (
    fields.schemaVersion !== 1 ||
    Object.keys(fields).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(fields, key))
  )
    invalid("payload");
  for (const key of keys.filter((key) => key !== "schemaVersion" && key !== "deadline")) {
    const value = fields[key];
    if (
      typeof value !== "string" ||
      !value.length ||
      value.trim() !== value ||
      value.includes("\u0000") ||
      !value.isWellFormed() ||
      (key === "text" && value.length > 512)
    )
      invalid(`payload.${key}`);
  }
  if (
    type === "social.promise" &&
    (typeof fields.deadline !== "bigint" || fields.deadline < 0n || fields.deadline > MAX_TIME)
  )
    invalid("payload.deadline");
}

function runWait(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const actor = context.state.entities.find(
    (entity) => entity.objectId === context.input.attribution.effectiveActorId,
  );
  if (actor?.needs === undefined || !entityIsActive(actor))
    throw new RefusalSignal(refusal("precondition-failed", "input.attribution"));
  if (actor.movement?.status === "active")
    throw new RefusalSignal(refusal("precondition-failed", "actor.movement"));
  context.emit({ ...socialChoiceEvent(context), type: "social.waited", payload: {} });
  return immediateCommandResult(context);
}

function runLead(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { input, command, state } = context;
  const fields = context.payload as LeadPayload;
  const actor = state.entities.find(
    (entity) => entity.objectId === input.attribution.effectiveActorId,
  );
  const offer = "recipientId" in fields;
  const partnerId = offer ? fields.recipientId : fields.guideId;
  const partner = state.entities.find((entity) => entity.objectId === partnerId);
  if (actor?.needs === undefined || !entityIsActive(actor))
    throw new RefusalSignal(refusal("precondition-failed", "input.attribution"));
  if (
    partner?.needs === undefined ||
    !entityIsActive(partner) ||
    partner === actor ||
    actor.spaceId !== partner.spaceId ||
    actor.pose.frameId !== partner.pose.frameId ||
    actor.pose.frameVersion !== partner.pose.frameVersion ||
    distanceFloor(
      actorPosition(actor, state.simulationTime),
      actorPosition(partner, state.simulationTime),
    ) > (input.pack.pack.policy.utility?.perceptionRange ?? 0n)
  )
    throw new RefusalSignal(
      refusal("precondition-failed", offer ? "payload.recipientId" : "payload.guideId"),
    );
  let destination: MovementRecord["destination"];
  let endpoint: readonly bigint[];
  let speed: MovementRecord["segment"]["speed"]["unitsPerSecond"];
  if (offer) {
    const target = state.entities.find((entity) => entity.objectId === fields.destinationId);
    if (
      !target ||
      !entityIsActive(target) ||
      target.spaceId !== actor.spaceId ||
      target.pose.frameId !== actor.pose.frameId ||
      target.pose.frameVersion !== actor.pose.frameVersion
    )
      throw new RefusalSignal(refusal("precondition-failed", "payload.destinationId"));
    const pace = input.pack.pack.policy.utility?.unitsPerSecond;
    if (pace === undefined)
      throw new RefusalSignal(refusal("precondition-failed", "pack.policy.utility"));
    speed = fixedPoint(pace);
    endpoint = actorPosition(target, state.simulationTime);
    destination = {
      kind: "pose",
      pose: {
        frameId: target.pose.frameId,
        frameVersion: target.pose.frameVersion,
        coordinates: endpoint.map(fixedPoint),
      },
    };
  } else {
    const witness = input.witnessedLead;
    if (
      witness?.guideId !== partnerId ||
      witness.recipientId !== actor.objectId ||
      witness.invitationId !== fields.invitationId ||
      partner.movement?.status !== "active" ||
      partner.movement.movementId !== witness.movementId
    )
      throw new RefusalSignal(refusal("precondition-failed", "payload.invitationId"));
    if (command.type === "social.refuse") {
      context.emit({
        ...socialChoiceEvent(context),
        type: "social.refused",
        payload: {
          guideId: partnerId,
          invitationId: fields.invitationId,
          reason: (context.payload as RefusePayload).reason,
        },
      });
      return immediateCommandResult(context);
    }
    destination = partner.movement.destination;
    endpoint = partner.movement.segment.waypoints.at(-1)!;
    speed = partner.movement.segment.speed.unitsPerSecond;
  }
  // An actor may already be walking its own chosen route. Joining an invitation
  // never interrupts that movement or selects a new autonomous goal.
  const active = actor.movement?.status === "active" ? actor.movement : undefined;
  if (active && !sameCoordinates(active.segment.waypoints.at(-1)!, endpoint))
    throw new RefusalSignal(
      refusal("precondition-failed", offer ? "payload.destinationId" : "payload.invitationId"),
    );
  let started: WorldKernelResult | undefined;
  if (!active) {
    const walk = executeWorldKernel({
      ...input,
      input: {
        kind: "command",
        command: {
          ...command,
          type: "movement.start",
          payload: {
            schemaVersion: 1,
            objectId: actor.objectId,
            destination,
            unitsPerSecond: speed,
            observeUntil: state.simulationTime,
          },
        },
      },
    });
    if (!walk.ok) throw new RefusalSignal(walk.error);
    started = walk.result;
  }
  const movementId = active?.movementId ?? movementIdFor(command.commandId);
  // The invitation or its acceptance is the command's first journal event. Its ordinary
  // movement follows only after all of the planner's preconditions have succeeded.
  const common = {
    schemaVersion: 1,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    simulationTime: state.simulationTime,
    attribution: decodeAttributionEnvelope(input.attribution),
    policyVersions: input.policies.policyVersions,
  } as const;
  if (offer)
    context.emit({
      ...common,
      type: "social.lead-offered",
      payload: {
        recipientId: partnerId,
        destinationId: fields.destinationId,
        invitationId: command.commandId,
        movementId,
      },
    });
  else
    context.emit({
      ...common,
      type: "social.lead-followed",
      payload: {
        guideId: partnerId,
        invitationId: fields.invitationId,
        movementId,
      },
    });
  for (const event of started?.events ?? []) context.emit(event);
  return immediateCommandResult(context, started);
}

function validateDemonstratePayload(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  for (const key of Object.keys(fields))
    if (!["schemaVersion", "recipientId", "objectId", "kind"].includes(key)) invalid("payload");
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  for (const key of ["recipientId", "objectId"] as const) {
    const id = fields[key];
    if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.trim() !== id)
      invalid(`payload.${key}`);
  }
  if (fields.kind !== "food" && fields.kind !== "water") invalid("payload.kind");
}

function runDemonstrate(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { input, command, state } = context;
  const { recipientId, objectId, kind } = context.payload as DemonstratePayload;
  const performer = state.entities.find(
    (entity) => entity.objectId === input.attribution.effectiveActorId,
  );
  if (performer?.needs === undefined || !entityIsActive(performer))
    throw new RefusalSignal(refusal("precondition-failed", "input.attribution"));
  const recipient = state.entities.find((entity) => entity.objectId === recipientId);
  if (recipient?.needs === undefined || !entityIsActive(recipient) || recipient === performer)
    throw new RefusalSignal(refusal("precondition-failed", "payload.recipientId"));

  const holder = state.entities.find((entity) => entity.objectId === objectId);
  if (
    holder === undefined ||
    !entityIsActive(holder) ||
    holder.spaceId !== performer.spaceId ||
    holder.pose.frameId !== performer.pose.frameId ||
    holder.pose.frameVersion !== performer.pose.frameVersion ||
    !sameCoordinates(
      actorPosition(performer, state.simulationTime),
      actorPosition(holder, state.simulationTime),
    )
  )
    throw new RefusalSignal(refusal("precondition-failed", "payload.objectId"));
  const consume = executeWorldKernel({
    ...input,
    input: {
      kind: "command",
      command: {
        ...command,
        type: "resource.consume",
        payload: {
          schemaVersion: 1,
          objectId: objectId as ObjectId,
          kind,
          quantity: 1,
          consumerId: performer.objectId,
        },
      },
    },
  });
  if (!consume.ok) throw new RefusalSignal(consume.error);
  const physical = consume.result.events.find((event) => event.type === "resource.consumed");
  if (physical === undefined) throw new Error("accepted demonstration has no consumption event");
  for (const event of consume.result.events) context.emit(event);
  context.emit({
    type: "social.demonstrated",
    schemaVersion: 1,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    simulationTime: state.simulationTime,
    attribution: decodeAttributionEnvelope(input.attribution),
    policyVersions: input.policies.policyVersions,
    payload: { recipientId, objectId, kind, consumptionKernelEventId: physical.eventId },
  });
  return immediateCommandResult(context, consume.result);
}

function runTell(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const { recipientId, subjectId, relation } = context.payload as TellPayload;
  if (context.command.type === "social.teach") {
    const { topic, learningGoal, evidence } = context.payload as TeachPayload;
    context.emit({
      type: "social.taught",
      schemaVersion: 1,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      simulationTime: state.simulationTime,
      attribution: decodeAttributionEnvelope(input.attribution),
      policyVersions: input.policies.policyVersions,
      payload: { recipientId, subjectId, relation, topic, learningGoal, evidence },
    });
  } else {
    context.emit({
      type: "social.told",
      schemaVersion: 1,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      simulationTime: state.simulationTime,
      attribution: decodeAttributionEnvelope(input.attribution),
      policyVersions: input.policies.policyVersions,
      payload: { recipientId, subjectId, relation },
    });
  }
  return immediateCommandResult(context);
}

function emitAuthoredChange(
  context: WorldContext,
  change:
    | { type: "space.authored"; payload: AuthoredSpaceChange }
    | { type: "policy.successor-referenced"; payload: InstalledSuccessorPolicy }
    | { type: "policy.successor-unreferenced"; payload: { slot: "lifecycle.successor" } }
    | { type: "entity.retyped"; payload: { object: WorldEntity } }
    | { type: "relationship.authored"; payload: StructuralRelationshipChange }
    | { type: "portal.authored"; payload: AuthoredPortal }
    | { type: "entity.relocated"; payload: AuthoredMove }
    | { type: "rule.authored"; payload: AuthoredRuleChange }
    | Pick<Extract<WorldEvent, { type: "resource.transferred" }>, "type" | "payload">
    | { type: "asset.bound" | "asset.rebound"; payload: AuthoredAssetBinding }
    | { type: "asset.unbound"; payload: { bindingId: string } }
    | { type: "object.created"; payload: { object: WorldEntity; quantityAdded: number } },
) {
  const { state, input } = context;
  context.emit({
    ...change,
    schemaVersion: 1,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    partitionId: state.partitionId,
    simulationTime: state.simulationTime,
    attribution: input.attribution,
    policyVersions: input.policies.policyVersions,
  });
  if (change.type === "object.created" && change.payload.object.needs) {
    const object = change.payload.object;
    const policy = input.pack.pack.policy;
    if (state.wellbeing && policy.environment && policy.wellbeing) {
      const comfort = deriveComfort(policy.environment, policy.wellbeing, {
        hunger: object.needs!.hunger,
        wetness: object.needs!.wetness,
        thirst: 0,
      });
      if (comfort.comfort !== "comfortable")
        physicalEmitter(context)({
          type: "comfort.changed",
          payload: { objectId: object.objectId, ...comfort },
        });
    }
    const item = decisionSchedule(
      context.workingState(),
      change.payload.object.objectId,
      input.ids.next("ScheduleId"),
      state.simulationTime,
    );
    return immediateCommandResult(context, {
      schedules: upsertSchedule(input.schedules, item),
      scheduleMutations: [
        { kind: "upsert", scheduleId: item.id, dueAt: item.dueAt, payload: item.payload, item },
      ],
    });
  }
  return immediateCommandResult(context);
}

function immediateCommandResult(
  context: WorldContext,
  physical?: Pick<WorldKernelResult, "schedules" | "scheduleMutations">,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const final = context.workingState();
  return {
    scheduleMutations: physical?.scheduleMutations ?? [],
    projectionDelta: {
      schemaVersion: 1,
      partitionId: state.partitionId,
      fromRevision: state.revision,
      toRevision: final.revision,
      delta: final,
    },
    extra: {
      schedules: physical?.schedules ?? input.schedules,
      complete: true,
      stage: "scheduled",
      inputIdentity: "",
    },
  };
}

type WorldKernel = Kernel<WorldState, WorldKernelInput, WorldEvent, WorldHandlerExtra>;

type WorldKernelCreation =
  | Readonly<{ ok: true; kernel: WorldKernel }>
  | Readonly<{ ok: false; error: Refusal }>;

function buildWorldKernel(): WorldKernelCreation {
  const commands = new CommandRegistry<
    WorldState,
    WorldKernelInput,
    WorldEvent,
    WorldHandlerExtra
  >();
  const events = new EventRegistry();
  const reducers = new ReducerRegistry<WorldState, WorldEvent>();
  const preconditions = new WorldCheckRegistry<WorldPrecondition>();
  const invariants = new WorldCheckRegistry<WorldInvariantSubject>();
  for (const { type, version } of WORLD_COMMAND_DEFINITIONS) {
    // Advancing to the current time with nothing due is a declared idempotent no-op.
    const registered = commands.register(worldCommand(type, version, type === "world.advance"));
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  for (const { type, version } of CONFRONTATION_COMMAND_DEFINITIONS) {
    const registration = commands.register({
      type,
      version,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (value) => {
        decodeConfrontationPayload(type, value);
      },
      handler: (context) => {
        physicalEmitter(context)(
          planConfrontation(
            context.state,
            context.input.pack.pack.policy,
            type,
            decodeConfrontationPayload(type, context.payload),
            context.input.attribution.effectiveActorId,
          ),
        );
        return immediateCommandResult(context);
      },
    });
    const present = preconditions.register({
      name: `confrontation.allowed.${type}`,
      version: 1,
      commands: [type],
      check: ({ state, input, payload }) => {
        try {
          planConfrontation(
            state,
            input.pack.pack.policy,
            type,
            decodeConfrontationPayload(type, payload),
            input.attribution.effectiveActorId,
          );
        } catch (error) {
          return confrontationRefusal(error) ?? "payload";
        }
        return undefined;
      },
    });
    const scope = invariants.register({
      name: `confrontation.scope.${type}`,
      version: 1,
      commands: [type],
      check: ({ initial, state, events, payload }) => {
        if (!activePolicy || events.length !== 1) return "events";
        const actual = events[0]!;
        const expected = planConfrontation(
          initial,
          activePolicy,
          type,
          decodeConfrontationPayload(type, payload),
          actual.attribution.effectiveActorId,
        );
        if (
          actual.type !== expected.type ||
          canonicalSerialize(actual.payload) !== canonicalSerialize(expected.payload)
        )
          return "events[0]";
        if (actual.simulationTime !== initial.simulationTime) return "events[0].simulationTime";
        const final = reduceWorldEvent(initial, actual);
        return canonicalSerialize(final) === canonicalSerialize(state) ? undefined : "state";
      },
    });
    for (const result of [registration, present, scope])
      if (!result.ok) return Object.freeze({ ok: false, error: result.error });
  }
  for (const action of ["create", "update", "remove"] as const) {
    const registration = commands.register({
      type: `world.space.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (value, { state }) => {
        const change = decodeAuthoredSpace(action, value);
        createWorldState({ ...state, spatialRegions: applyAuthoredSpace(state, change) });
      },
      handler: (context) =>
        emitAuthoredChange(context, {
          type: "space.authored",
          payload: decodeAuthoredSpace(action, context.payload),
        }),
    });
    if (!registration.ok) return Object.freeze({ ok: false, error: registration.error });
  }
  for (const action of ["create", "update", "remove"] as const) {
    const change = (state: WorldState, value: unknown, input: WorldKernelInput) => {
      if (!input.branchAuthoringDefinitions)
        throw new RangeError("installed portal declarations required");
      return authoredPortal(state, value, input.branchAuthoringDefinitions, action);
    };
    const portal = commands.register({
      type: `world.portal.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (value, { state, input }) => {
        change(state, value, input);
      },
      handler: (context) =>
        emitAuthoredChange(context, change(context.state, context.payload, context.input)),
    });
    if (!portal.ok) return Object.freeze({ ok: false, error: portal.error });
  }
  for (const action of ["create", "update", "remove"] as const) {
    const change = (input: WorldKernelInput, value: unknown) =>
      authoredSuccessor(action, value, input.branchAuthoringDefinitions?.successorPolicies ?? []);
    const registration = commands.register({
      type: `world.policy-reference.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (value, { state, input }) => {
        const lifecycle = input.pack.pack.policy.lifecycle;
        if (!state.lifecycle || !lifecycle) throw new RangeError("lifecycle required");
        const present =
          state.successorPolicy === undefined
            ? lifecycle.kinds.some((kind) => kind.successorRule !== null)
            : state.successorPolicy !== null;
        if ((action === "create") === present)
          throw new RangeError(
            present ? "successor reference already exists" : "successor reference is absent",
          );
        change(input, value);
      },
      handler: (context) => emitAuthoredChange(context, change(context.input, context.payload)),
    });
    if (!registration.ok) return Object.freeze({ ok: false, error: registration.error });
  }
  for (const action of ["create", "update", "remove"] as const) {
    const change = (state: WorldState, value: unknown, input: WorldKernelInput) =>
      authoredComponent(
        action,
        state,
        value,
        input.branchAuthoringDefinitions?.componentTypes ?? [],
      );
    const registration = commands.register({
      type: `world.component.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (value, { state, input }) => {
        const component = change(state, value, input);
        if (component.type === "clockgrove.resource") {
          const donor = input.pack.pack.policy.previewSeedStock;
          for (const kind of ["water", "food"] as const) {
            if (
              donor?.[kind] === component.objectId &&
              (component.action === "remove" ||
                (component.value as { kind?: unknown } | null)?.kind !== kind)
            )
              throw new RangeError("the declared seed donor requires its original resource kind");
          }
        }
        const entities = applyAuthoredComponent(state, component);
        // The existing cover calculation releases its occupants before this component disappears.
        const removing = component.type === "clockgrove.shelter" && action === "remove";
        createWorldState({
          ...state,
          entities: removing
            ? entities.map((entity) => {
                if (entity.locationId !== component.objectId) return entity;
                const { locationId: _previous, ...released } = entity;
                return released;
              })
            : entities,
        });
      },
      handler: (context) =>
        runComponentEdit(context, change(context.state, context.payload, context.input)),
    });
    if (!registration.ok) return Object.freeze({ ok: false, error: registration.error });
  }
  for (const action of ["create", "update", "remove"] as const) {
    const change = (state: WorldState, value: unknown, input: WorldKernelInput) =>
      authoredRelationship(
        action,
        state,
        value,
        input.branchAuthoringDefinitions?.relationshipKinds ?? [],
        input.branchAuthoringDefinitions?.relationshipSpaceId,
      );
    const registration = commands.register({
      type: `world.relationship.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (value, { state, input }) => {
        applyStructuralRelationship(state, change(state, value, input));
      },
      handler: (context) =>
        emitAuthoredChange(context, {
          type: "relationship.authored",
          payload: change(context.state, context.payload, context.input),
        }),
    });
    if (!registration.ok) return Object.freeze({ ok: false, error: registration.error });
  }
  const move = commands.register({
    type: "world.space.move",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: (value, { state }) => {
      createWorldState({ ...state, entities: applyAuthoredMove(state, decodeAuthoredMove(value)) });
    },
    handler: (context) =>
      emitAuthoredChange(context, {
        type: "entity.relocated",
        payload: decodeAuthoredMove(context.payload),
      }),
  });
  if (!move.ok) return Object.freeze({ ok: false, error: move.error });
  for (const action of ["create", "update", "remove"] as const) {
    const decode = (value: unknown, input: WorldKernelInput) =>
      authoredSchedule(
        action,
        value,
        input.branchAuthoringDefinitions?.scheduledRules ?? [],
        input.branchPriorRule,
      );
    const registration = commands.register({
      type: `world.schedule.${action}`,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (value, { input }) => {
        decode(value, input);
      },
      handler: (context) =>
        emitAuthoredChange(context, {
          type: "rule.authored",
          payload: decode(context.payload, context.input),
        }),
    });
    if (!registration.ok) return Object.freeze({ ok: false, error: registration.error });
  }
  for (const type of ["world.rule.put", "world.rule.remove"] as const) {
    const decode = (value: unknown, input: WorldKernelInput) =>
      decodeAuthoredRule(
        value,
        type === "world.rule.remove",
        worldRegistryIdentity().commands.map(([type, version]) => ({ type, version })),
        input.branchPriorRule,
      );
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (value, { input }) => decode(value, input),
      handler: (context) =>
        emitAuthoredChange(context, {
          type: "rule.authored",
          payload: decode(context.payload, context.input),
        }),
    });
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  const removalId = (state: WorldState, value: unknown) => {
    const id = authoredRemovalId(value, "entity");
    const entity = state.entities.find((candidate) => candidate.objectId === id);
    if (
      !entity ||
      !active(entity) ||
      !canRetire(state, entity) ||
      state.entities.some((e) => e.locationId === id)
    )
      throw new RangeError(
        "retirement requires an active, unoccupied object without needs or contained children",
      );
    return entity.objectId;
  };
  const retire = commands.register({
    type: "world.entity.remove",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: (value, { state }) => {
      removalId(state, value);
    },
    handler: (context) =>
      runContainmentCommand(context, "object.retire", {
        schemaVersion: 1,
        objectId: removalId(context.state, context.payload),
        disposition: "discard",
      }),
  });
  if (!retire.ok) return Object.freeze({ ok: false, error: retire.error });
  for (const type of [
    "world.entity.create",
    "world.entity.update",
    "world.asset-binding.create",
    "world.asset-binding.update",
    "world.asset-binding.remove",
  ] as const) {
    const change = (state: WorldState, payload: unknown, input: WorldKernelInput) => {
      if (!input.branchAuthoringDefinitions)
        throw new TypeError("installed authoring declarations required");
      if (type === "world.entity.update") {
        const object = authoredEntity(state, payload, input.branchAuthoringDefinitions, "update");
        createWorldState({
          ...state,
          entities: state.entities.map((entity) =>
            entity.objectId === object.objectId ? object : entity,
          ),
        });
        return { type: "entity.retyped" as const, payload: { object } };
      }
      if (type === "world.entity.create") {
        return {
          type: "object.created" as const,
          payload: {
            object: authoredEntity(state, payload, input.branchAuthoringDefinitions),
            quantityAdded: 0,
          },
        };
      }
      if (type === "world.asset-binding.remove") {
        const bindingId = authoredRemovalId(payload, "asset-binding");
        if (!state.assetBindings?.some((binding) => binding.bindingId === bindingId))
          throw new RangeError("binding does not exist");
        return { type: "asset.unbound" as const, payload: { bindingId } };
      }
      const create = type === "world.asset-binding.create";
      return {
        type: create ? ("asset.bound" as const) : ("asset.rebound" as const),
        payload: authoredAsset(
          state,
          payload,
          input.branchAuthoringDefinitions,
          create ? "create" : "update",
        ),
      };
    };
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (payload, { state, input }) => {
        change(state, payload, input);
      },
      handler: (context) =>
        emitAuthoredChange(context, change(context.state, context.payload, context.input)),
    });
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  const seedTransfer = (state: WorldState, payload: unknown, input: WorldKernelInput) => {
    const transfer = authoredSeedTransfer(state, payload, input.pack.pack.policy.previewSeedStock);
    const commandPayload = { schemaVersion: 1 as const, ...transfer };
    const invalidPath =
      transferReferencePath(state, commandPayload) ?? transferAvailablePath(state, commandPayload);
    if (invalidPath) throw new Error(invalidPath);
    return transfer;
  };
  const resourceSeed = commands.register({
    type: "world.resource.seed",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: (payload, { state, input }) => {
      seedTransfer(state, payload, input);
    },
    handler: (context) =>
      emitAuthoredChange(context, {
        type: "resource.transferred",
        payload: seedTransfer(context.state, context.payload, context.input),
      }),
  });
  if (!resourceSeed.ok) return Object.freeze({ ok: false, error: resourceSeed.error });
  const rainSeed = commands.register({
    type: "world.environment.seed",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: decodeAuthoredRain,
    handler: (context) =>
      runWorldCommand(context, {
        ...context.command,
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: decodeAuthoredRain(context.payload) },
      } as WorldCommand),
  });
  if (!rainSeed.ok) return Object.freeze({ ok: false, error: rainSeed.error });
  for (const type of CONTAINMENT_COMMAND_TYPES) {
    const registered = commands.register({
      type,
      version: 1,
      owner: type.startsWith("resource.") ? "clockgrove.resource" : "clockgrove.containment",
      expectedRevision: "required",
      validatePayload: (payload) => {
        // Canonical checking also rejects accessors, explicit undefined and exotic objects.
        try {
          canonicalSerialize(payload);
        } catch {
          invalid("payload");
        }
        const parsed = CONTAINMENT_PAYLOAD_SCHEMAS[type].safeParse(payload);
        if (!parsed.success) {
          const path = parsed.error.issues[0]?.path.map(String).join(".");
          invalid(path ? `payload.${path}` : "payload");
        }
      },
      handler: runContainmentCommand,
    });
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  for (const type of MOVEMENT_COMMAND_TYPES) {
    const registered = commands.register({
      type,
      version: 1,
      owner: "clockgrove.movement",
      expectedRevision: "required",
      validatePayload: (payload) => {
        try {
          canonicalSerialize(payload);
        } catch {
          invalid("payload");
        }
        const parsed = parseMovementPayloadAtBoundary(type, payload);
        if (!parsed.ok) throw new RefusalSignal(parsed.error);
      },
      handler: runMovementCommand,
    });
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  for (const type of PORTAL_COMMAND_TYPES) {
    const registered = commands.register({
      type,
      version: 1,
      owner: PORTAL_OWNER,
      expectedRevision: "required",
      validatePayload: (payload) => {
        try {
          canonicalSerialize(payload);
        } catch {
          invalid("payload");
        }
        const parsed = guardDomain(() => parsePortalPayload(type, payload));
        if (!parsed.ok) throw new RefusalSignal(parsed.error);
      },
      handler: runPortalCommand,
    });
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  for (const [type, keys, handler] of [
    ["social.invite", ["recipientId", "destinationId"], runLead],
    ["social.follow", ["guideId", "invitationId"], runLead],
    ["social.refuse", ["guideId", "invitationId", "reason"], runLead],
    ["social.wait", [], runWait],
  ] as const) {
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (payload) => socialChoicePayload(payload, keys),
      handler,
    });
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  for (const type of ["social.promise", "social.promise-keep", "social.promise-break"]) {
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      validatePayload: (payload) => validatePromisePayload(type, payload),
      handler: runPromise,
    });
    if (!registered.ok) return Object.freeze({ ok: false, error: registered.error });
  }
  const lead = commands.register({
    type: "social.lead",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: validateLeadPayload,
    handler: runLead,
  });
  const demonstrate = commands.register({
    type: "social.demonstrate",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: validateDemonstratePayload,
    handler: runDemonstrate,
  });
  const teach = commands.register({
    type: "social.teach",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: validateTeachPayload,
    handler: runTell,
  });
  const policyProposal = commands.register({
    type: "actor.policy-propose",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: validatePolicyProposalPayload,
    handler: (context) =>
      runWorld(context, {
        type: "actor.policy-propose",
        policyProposal: (context.payload as PolicyProposalPayload).proposal,
        payload: {
          schemaVersion: 1,
          targetTime: context.state.simulationTime,
          maxInputs: 1,
          maxEvents: MAX_EVENTS_PER_CALL,
        },
        inputIdentity: () => canonicalSerialize(context.command),
      }),
  });
  if (!policyProposal.ok) return Object.freeze({ ok: false, error: policyProposal.error });
  const tell = commands.register({
    type: "social.tell",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "required",
    validatePayload: validateTellPayload,
    handler: runTell,
  });
  const tellPresent = preconditions.register({
    name: TELL_PRESENT,
    version: 1,
    commands: ["social.tell", "social.teach"],
    check: tellPresence,
  });
  const tellSubject = preconditions.register({
    name: TELL_SUBJECT,
    version: 1,
    commands: ["social.tell", "social.teach"],
    check: ({ state, command }) => {
      const { subjectId } = command.payload as TellPayload;
      return state.entities.some(
        (entity) => entity.objectId === subjectId && entityIsActive(entity),
      )
        ? undefined
        : "payload.subjectId";
    },
  });
  for (const registration of [tell, teach, demonstrate, lead, tellPresent, tellSubject])
    if (!registration.ok) return Object.freeze({ ok: false, error: registration.error });
  const movementChecks = registerMovementChecks(preconditions, invariants);
  if (!movementChecks.ok) return Object.freeze({ ok: false, error: movementChecks.error });
  const portalChecks = registerPortalChecks(preconditions, invariants);
  if (!portalChecks.ok) return Object.freeze({ ok: false, error: portalChecks.error });
  const containmentChecks = registerContainmentChecks(preconditions, invariants);
  if (!containmentChecks.ok) return Object.freeze({ ok: false, error: containmentChecks.error });
  const reduced = registerWorldReducers(events, reducers);
  if (!reduced.ok) return Object.freeze({ ok: false, error: reduced.error });
  const checked = registerWorldChecks(preconditions, invariants);
  if (!checked.ok) return Object.freeze({ ok: false, error: checked.error });
  const scheduled = new CommandRegistry<
    WorldState,
    WorldKernelInput,
    WorldEvent,
    WorldHandlerExtra
  >();
  const decision = scheduled.register({
    type: "world.decision",
    version: 1,
    owner: WORLD_OWNER,
    expectedRevision: "none",
    // A decision that repeats the actor's selection journals no event.
    idempotentNoOp: true,
    validatePayload: (payload) => {
      const value = payload as Record<string, unknown>;
      const keys = Reflect.ownKeys(value);
      for (const key of ["schemaVersion", "objectId"])
        if (!keys.includes(key) || value[key] === undefined)
          invalid(`input.scheduled.payload.${key}`);
      const extra = keys.find((key) => key !== "schemaVersion" && key !== "objectId");
      if (extra !== undefined) invalid(`input.scheduled.payload.${String(extra)}`);
      if (value.schemaVersion !== 1) invalid("input.scheduled.payload.schemaVersion");
      if (typeof value.objectId !== "string" || value.objectId.length === 0)
        invalid("input.scheduled.payload.objectId");
    },
    handler: runScheduledDecision,
  });
  if (!decision.ok) return Object.freeze({ ok: false, error: decision.error });
  return createKernel({
    commands,
    scheduled,
    events,
    reducers,
    preconditions,
    invariants,
    decodeInput: decodeWorldInput,
    scope: worldScope,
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
    if (!weather && !((type === "portal.open" || type === "portal.close") && version === 1))
      return [];
    const allowed = weather ? WORLD_COMMAND_AUTHORITY_EVENTS : handlerTypes(type);
    return [
      {
        type,
        version,
        emits: registry.events
          .filter(([eventType]) => allowed.includes(eventType))
          .map(([eventType, eventVersion]) => ({ eventType, eventVersion })),
        // Weather v2 settles actors, plants and water at the current time, without moving
        // an entity or region. An open/close reducer changes only the named portal.
        moves: false,
        quantities: weather ? THRESHOLD_QUANTITIES : [],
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
  const previousSurfaceStates = activeSurfaceStates;
  activeSurfaceStates = undefined;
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
    activeSurfaceStates = previousSurfaceStates;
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
  const previousSurfaceStates = activeSurfaceStates;
  const previousPlace = activePlace;
  const previousActless = activeActless;
  activeSurfaceStates = undefined;
  activePlace = false;
  activeActless = free;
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
    activeSurfaceStates = previousSurfaceStates;
    activePlace = previousPlace;
    activeActless = previousActless;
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
  // Options are untrusted here too: a malformed value goes on to the executor, which refuses it.
  const given =
    typeof options === "object" && options !== null
      ? (options as Partial<ExecuteOptions<WorldState>>)
      : undefined;
  const live = given?.live;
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
  const placeOf = typeof live?.place === "function" ? live.place.bind(live) : undefined;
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
            holds: (state: WorldState): boolean =>
              typeof live.holds === "function" ? live.holds(state) : state === live.state,
            stage: (next: WorldState): StagedRows => hold(live.stage(next)),
            ...(placeOf === undefined
              ? {}
              : {
                  place: (seeds: PlaceSeeds): LivePlace<WorldState> | undefined => {
                    const place = placeOf(seeds);
                    if (place === undefined) return undefined;
                    onPlace = place.whole !== true;
                    activePlace = onPlace;
                    placeBefore = onPlace ? place.state : undefined;
                    return Object.freeze({
                      state: place.state,
                      ...(place.whole === true ? { whole: true } : {}),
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
      const previousSurfaceStates = activeSurfaceStates;
      activeSurfaceStates = policy?.surfaces === undefined ? undefined : new Map();
      const previousPlace = activePlace;
      activePlace = false;
      try {
        return withProcessVerdicts(verdicts, () =>
          withActivePolicy(policy, () => kernel.execute(input, on)),
        );
      } finally {
        activeSurfaceStates = previousSurfaceStates;
        activePlace = previousPlace;
      }
    };
    let outcome = execute(holding);
    // A look that found something due runs again on the whole state, and so does an act whose rows
    // its place cannot take, such as one that empties a batch a policy keeps in order.
    if (
      onPlace &&
      (looksForDueWork(input) ? !(outcome.ok && onlyTimePassed(outcome.result)) : placeRefused)
    ) {
      tried = held === undefined ? (outcome.ok ? undefined : outcome.access) : held.rollback();
      held = undefined;
      onPlace = false;
      placeBefore = undefined;
      const { place: _place, ...whole } = holding.live!;
      outcome = execute(Object.freeze({ ...holding, live: Object.freeze(whole) }));
    }
    if (!outcome.ok) {
      outcome = reported(outcome);
      if (onPlace && checked) {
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
      ...(result.access === undefined ? {} : { access: readBefore(tried, result.access) }),
      ...(extra.utilityDecisions ? { utilityDecisions: extra.utilityDecisions } : {}),
      ...(extra.utilityInputs ? { utilityInputs: extra.utilityInputs } : {}),
      schedules: extra.schedules,
      complete: extra.complete,
      ...(extra.complete
        ? {}
        : {
            continuation: Object.freeze({
              schemaVersion: 1 as const,
              tenantId: result.state.tenantId,
              worldId: result.state.worldId,
              timelineId: result.state.timelineId,
              partitionId: result.state.partitionId,
              inputIdentity: extra.inputIdentity,
              stateIdentity: canonicalSerialize({
                state: result.state,
                schedules: extra.schedules,
              }),
              commandId: (input.input as { command: WorldCommand }).command.commandId,
              targetTime: (input.input as { command: WorldCommand }).command.payload.targetTime,
              packHash: input.pack.pack.contentHash,
              policyVersion: input.pack.pack.policy.version,
              expectedRevision: result.state.revision,
              stage: extra.stage,
            }),
          }),
    };
    const built: WorldKernelOutcome = Object.freeze({
      ok: true,
      result: onPlace
        ? lazily<WorldKernelResult>(
            fields as WorldKernelResult,
            { state: () => result.state, projectionDelta: () => result.projectionDelta },
            { place: placeBefore as WorldState },
          )
        : Object.freeze(fields),
    });
    if (onPlace && checked) {
      const whole = onWhole();
      const { access: _access, ...kept } = built.result;
      if (!whole.ok || canonicalSerialize(kept) !== canonicalSerialize(whole.result))
        throw new RefusalSignal(refusal("invalid-input", "options.live.place"));
    }
    held?.commit();
    held = undefined;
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

function decisionSchedule(
  state: WorldState,
  objectId: ObjectId,
  id: ScheduleId,
  dueAt: SimTimeMs,
): ScheduledItem<WorldScheduledPayload> {
  return Object.freeze({
    id,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    ownerPartitionId: state.partitionId,
    dueAt,
    priority: 10,
    tieBreakKey: objectId,
    kind: "world.decision",
    payloadVersion: 1,
    payload: Object.freeze({ schemaVersion: 1, objectId }),
    idempotencyKey: `${id}:${dueAt}`,
    catchUpClass: "exact",
  });
}
/** The `world.decision` items of a queue, in queue order: everything but remain-in-region dwells. */
function decisionsOf<T>(schedules: ScheduleQueue<T>): ScheduleQueue<T> {
  return schedules.filter((item) => !isDwellItem(item));
}
function validateDecisionQueue(
  state: WorldState,
  schedules: ScheduleQueue<WorldScheduledPayload>,
  actors: readonly WorldEntity[],
  allowHeldDecisions = false,
): void {
  // On a place, `state` holds every actor and every thing a scheduled item names (`worldScope`),
  // so the whole queue is checked against the whole world's actors.
  const decisions = decisionsOf(schedules);
  if (
    decisions.length !== actors.length ||
    new Set(decisions.map((item) => item.payload.objectId)).size !== actors.length
  )
    throw new RangeError("each actor needs exactly one owned decision schedule");
  for (const item of schedules) {
    if (
      isDwellItem(item) &&
      item.tenantId === state.tenantId &&
      item.worldId === state.worldId &&
      item.timelineId === state.timelineId &&
      item.ownerPartitionId === state.partitionId
    ) {
      validateDwellItem(state, item);
      continue;
    }
    if (
      item.tenantId !== state.tenantId ||
      item.worldId !== state.worldId ||
      item.timelineId !== state.timelineId ||
      item.ownerPartitionId !== state.partitionId ||
      item.kind !== "world.decision" ||
      item.payloadVersion !== 1 ||
      item.payload.schemaVersion !== 1 ||
      item.catchUpClass !== "exact" ||
      (!allowHeldDecisions && item.dueAt < state.simulationTime) ||
      !actors.some((actor) => actor.objectId === item.payload.objectId)
    )
      throw new RangeError("unsupported or foreign scheduled input");
  }
}
/** An actor's thirst and health integrated through `through`; no events, nothing stored. */
function wellbeingAt(
  state: WorldState,
  actor: WorldEntity,
  through: SimTimeMs,
  system: ContinuousSystem | undefined,
) {
  const entry = state.wellbeing?.entries.find((candidate) => candidate.objectId === actor.objectId);
  if (entry === undefined) return undefined;
  const record = state.environment;
  const needs = actor.needs;
  if (system === undefined || record === undefined || needs === undefined)
    throw new RangeError("wellbeing actor is missing its system or needs");
  if (entry.integratedAt >= through)
    return Object.freeze({
      thirst: entry.thirst,
      thirstRemainder: entry.thirstRemainder,
      health: entry.health,
      healthRemainder: entry.healthRemainder,
    });
  const next = wellbeingSnapshotOf(
    system.integrate(
      wellbeingSystemState({
        hunger: needs.hunger,
        hungerRemainder: needs.hungerRemainder,
        wetness: needs.wetness,
        wetnessRemainder: needs.wetnessRemainder,
        thirst: entry.thirst,
        thirstRemainder: entry.thirstRemainder,
        health: entry.health,
        healthRemainder: entry.healthRemainder,
        protection: rainProtectionOf(state, actor),
        rain: state.weather.rainIntensity,
        rainUntil: record.nextWeatherBoundary,
      }),
      entry.integratedAt,
      through,
    ),
  );
  return Object.freeze({
    thirst: next.thirst,
    thirstRemainder: next.thirstRemainder,
    health: next.health,
    healthRemainder: next.healthRemainder,
  });
}
/** A plant's growth integrated through `through`; `undefined` when it has nothing to integrate. */
function plantAt(
  state: WorldState,
  objectId: string,
  through: SimTimeMs,
  system: ContinuousSystem | undefined,
) {
  const entry = state.ecology?.plants.find((candidate) => candidate.objectId === objectId);
  const entity = state.entities.find((candidate) => candidate.objectId === objectId);
  const record = state.environment;
  if (entry === undefined || entity === undefined || record === undefined || system === undefined)
    throw new RangeError("plant is missing from the physical state");
  if (!active(entity) || entry.integratedAt >= through) return undefined;
  return growthSnapshotOf(
    system.integrate(
      growthSystemState({
        growingMs: entry.growingMs,
        wetness: entry.wetness,
        wetnessRemainder: entry.wetnessRemainder,
        protection: rainProtectionOf(state, entity),
        rain: state.weather.rainIntensity,
        rainUntil: record.nextWeatherBoundary,
        active: true,
      }),
      entry.integratedAt,
      through,
    ),
  );
}
/**
 * The continuous values at `through`, derived with the same lazy integration the kernel journals
 * (needs, wellbeing, plant growth). Pure: it reads the state and writes nothing, so it is a view,
 * never canonical state. `only`, when given, limits it to those things: an act on a place settles
 * only the things it moves, and a plant elsewhere is not in its state.
 */
export function worldContinuousAt(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  through: SimTimeMs,
  only?: ReadonlySet<string>,
) {
  const at = through > state.simulationTime ? through : state.simulationTime;
  const environment = policy.environment;
  const wellbeing = policy.wellbeing;
  const integrate = (
    needs: WorldNeeds,
    protection: number,
    rain: number,
    to: SimTimeMs,
  ): WorldNeeds => integrateNeedsWith(needs, protection, rain, to, policy);
  const actors = livingActorsOf(state).filter(
    (actor) => only === undefined || only.has(actor.objectId),
  );
  return Object.freeze({
    simulationTime: at,
    needs: actors.map((actor) =>
      Object.freeze({
        objectId: actor.objectId,
        needs: integrateNeeds(state, actor, at, policy) as WorldNeeds,
      }),
    ),
    wellbeing:
      environment === undefined || wellbeing === undefined
        ? []
        : actors.flatMap((actor) => {
            const next = wellbeingAt(
              state,
              actor,
              at,
              createWellbeingSystem({
                objectId: actor.objectId,
                environment,
                wellbeing,
                decisionIntervalMs: policy.decisionIntervalMs,
                integrate,
              }),
            );
            return next === undefined ? [] : [Object.freeze({ objectId: actor.objectId, ...next })];
          }),
    plants:
      environment === undefined || policy.ecology === undefined
        ? []
        : (only === undefined
            ? policy.ecology.plants
            : declaredPlantsAmong(policy.ecology, only)
          ).flatMap((plant) => {
            const next = plantAt(
              state,
              plant.objectId,
              at,
              createGrowthSystem({ plant, environment, integrate }),
            );
            return next === undefined ? [] : [Object.freeze({ objectId: plant.objectId, ...next })];
          }),
  });
}
function integrateNeeds(
  state: WorldState,
  actor: WorldEntity,
  through: SimTimeMs,
  policy: WorldBehaviorPolicy,
): WorldNeeds | undefined {
  const needs = actor.needs;
  if (needs === undefined) return undefined;
  return integrateNeedsWith(
    needs,
    rainProtectionOf(state, actor),
    state.weather.rainIntensity,
    through,
    policy,
  );
}
/** Every perishable holder's contents, arrival and lifecycle in `state`. */
function ecologyHolders(state: WorldState, policy: EcologyPolicy): EcologyHolderInit[] {
  const record = state.ecology;
  if (record === undefined) throw new RangeError("ecology policy without a state record");
  const entities = new Map(state.entities.map((entity) => [entity.objectId as string, entity]));
  const arrivals = new Map(record.perishables.map((entry) => [entry.objectId, entry.arrivedAt]));
  const ids = new Set(policy.perishables.map((entry) => entry.objectId));
  return [...ids].map((objectId) => {
    const entity = entities.get(objectId);
    if (entity === undefined) throw new RangeError("ecology object is missing from the state");
    return {
      objectId,
      quantity: entity.resource?.quantity ?? 0,
      arrival: arrivals.get(objectId) ?? null,
      active: active(entity),
    };
  });
}
/** The dynamic state the ecology systems start from: holder contents, arrivals and plant entries. */
function ecologyRunOptions(state: WorldState, policy: EcologyPolicy): EcologyRunOptions {
  const record = state.ecology;
  if (record === undefined) throw new RangeError("ecology policy without a state record");
  const plants: EcologyPlantInit[] = record.plants.map((entry) => {
    const entity = state.entities.find((candidate) => candidate.objectId === entry.objectId);
    if (entity === undefined) throw new RangeError("ecology object is missing from the state");
    return { entry, protection: rainProtectionOf(state, entity), active: active(entity) };
  });
  return {
    policy,
    holders: ecologyHolders(state, policy),
    plants,
    ...(record.waterHolders === undefined ? {} : { waterHolders: ecologyWaters(state) }),
  };
}
function ecologyWaters(state: WorldState): EcologyWaterInit[] {
  return (state.ecology?.waterHolders ?? []).map((entry) => {
    const entity = state.entities.find((candidate) => candidate.objectId === entry.objectId)!;
    return {
      entry,
      quantity: entity.resource!.quantity,
      protection: rainProtectionOf(state, entity),
      active: active(entity),
    };
  });
}
function waterAt(
  state: WorldState,
  objectId: string,
  through: SimTimeMs,
  policy: WorldBehaviorPolicy,
) {
  const init = ecologyWaters(state).find((candidate) => candidate.entry.objectId === objectId);
  const holder = policy.ecology?.waterHolders?.find((candidate) => candidate.objectId === objectId);
  if (
    init === undefined ||
    holder === undefined ||
    policy.environment === undefined ||
    state.environment === undefined
  )
    throw new RangeError("water holder without policy/state");
  if (init.entry.integratedAt >= through) return undefined;
  const system = createWaterSystem(holder, policy.environment);
  const next = waterSnapshotOf(
    system.integrate(
      waterSystemState({
        ...init.entry,
        quantity: init.quantity,
        protection: init.protection,
        active: init.active,
        rain: state.weather.rainIntensity,
        rainUntil: state.environment.nextWeatherBoundary,
      }),
      init.entry.integratedAt,
      through,
    ),
  );
  return {
    objectId: init.entry.objectId,
    collected: Number(next.collected ?? 0n),
    evaporated: Number(next.evaporated ?? 0n),
    collectionRemainder: next.collectionRemainder,
    evaporationRemainder: next.evaporationRemainder,
    integratedAt: through,
  };
}
/**
 * The world's single needs/wetness arithmetic, given the rain intensity and shelter protection in
 * force. `integrateNeeds` and the environment exposure system both call it.
 */
export function integrateNeedsWith(
  needs: WorldNeeds,
  rainProtection: number,
  rainIntensity: number,
  through: SimTimeMs,
  policy: WorldBehaviorPolicy,
): WorldNeeds {
  const elapsed = through - needs.integratedAt;
  if (elapsed < 0n) throw new RangeError("need integration cannot move backwards");
  const protection = BigInt(rainProtection);
  const hungerUnits = needs.hungerRemainder + elapsed * BigInt(policy.hungerPerInterval);
  const hungerRaw = BigInt(needs.hunger) + hungerUnits / policy.decisionIntervalMs;
  const exposedRain = BigInt(rainIntensity) * (10000n - protection);
  const wetnessRate =
    BigInt(policy.wetnessPerInterval) * exposedRain -
    BigInt(policy.dryingPerInterval) * (WETNESS_SCALE - exposedRain);
  const denominator = policy.decisionIntervalMs * WETNESS_SCALE;
  const wetnessUnits = needs.wetnessRemainder + elapsed * wetnessRate;
  // Floor division retains a nonnegative remainder even when drying crosses an integer boundary.
  const wetnessDelta =
    wetnessUnits >= 0n
      ? wetnessUnits / denominator
      : -((-wetnessUnits + denominator - 1n) / denominator);
  const wetnessRaw = BigInt(needs.wetness) + wetnessDelta;
  return Object.freeze({
    hunger: Number(clamp(hungerRaw)),
    wetness: Number(clamp(wetnessRaw)),
    integratedAt: through,
    hungerRemainder: hungerRaw >= 10000n ? 0n : hungerUnits % policy.decisionIntervalMs,
    wetnessRemainder:
      wetnessRaw < 0n || wetnessRaw >= 10000n ? 0n : wetnessUnits - wetnessDelta * denominator,
  });
}
function clamp(value: bigint): bigint {
  return value < 0n ? 0n : value > 10000n ? 10000n : value;
}
function chooseRoutine(
  state: WorldState,
  actor: WorldEntity,
  time: SimTimeMs,
  policy: WorldBehaviorPolicy,
): DecisionTrace {
  if (actor.needs === undefined) throw new RangeError("routine actor has no needs");
  const hunger = BigInt(actor.needs.hunger);
  const wetness = BigInt(actor.needs.wetness);
  const rain = BigInt(state.weather.rainIntensity);
  const candidates: RoutineCandidate[] = [
    Object.freeze({
      action: Object.freeze({ kind: "stay" as const }),
      features: Object.freeze({ hunger, wetness, rain }),
      score: 0n,
    }),
    Object.freeze({
      action: Object.freeze({ kind: "seek-food" as const }),
      features: Object.freeze({ hunger }),
      score: hunger * BigInt(policy.hungerWeight),
    }),
  ];
  // A retired shelter is no candidate, as in `scoreUtility`: `impossibleSelections` calls it gone,
  // so selecting it again would bring the decision straight back.
  for (const shelter of state.entities.filter(
    (entity) => entity.shelter !== undefined && entityIsActive(entity),
  )) {
    const compatible =
      shelter.spaceId === actor.spaceId &&
      shelter.pose.frameId === actor.pose.frameId &&
      shelter.pose.frameVersion === actor.pose.frameVersion;
    const protection = BigInt(shelter.shelter?.rainProtection ?? 0);
    candidates.push(
      Object.freeze({
        action: Object.freeze({ kind: "seek-shelter" as const, targetObjectId: shelter.objectId }),
        features: Object.freeze({ wetness, rain, protection }),
        score: ((wetness + rain) * protection * BigInt(policy.shelterWeight)) / 10000n,
        ...(!compatible
          ? { excludedReason: "outside-current-space-or-frame" }
          : protection === 0n
            ? { excludedReason: "no-rain-protection" }
            : {}),
      }),
    );
  }
  const eligible = candidates.filter((candidate) => candidate.excludedReason === undefined);
  const reflex =
    wetness >= shelterReflexThreshold(policy.environment)
      ? eligible.filter((candidate) => candidate.action.kind === "seek-shelter")
      : [];
  const pool = reflex.length > 0 ? reflex : eligible;
  const selected = [...pool].sort((left, right) =>
    left.score === right.score
      ? actionKey(left) < actionKey(right)
        ? -1
        : actionKey(left) > actionKey(right)
          ? 1
          : 0
      : left.score > right.score
        ? -1
        : 1,
  )[0];
  if (selected === undefined) throw new RangeError("routine has no eligible invariant-safe action");
  return Object.freeze({
    schemaVersion: 1,
    objectId: actor.objectId,
    inputRevision: state.revision,
    simulationTime: time,
    policyVersion: policy.version,
    selectionTier: reflex.length > 0 ? "reflex" : "utility",
    candidates: Object.freeze(candidates),
    selectedAction: selected.action,
    perceptionRefs: Object.freeze([]),
    beliefRefs: Object.freeze([]),
    memoryRefs: Object.freeze([]),
    randomDraws: Object.freeze([]),
    outcomeLinks: Object.freeze([]),
  });
}
/** Whether a selection repeats the actor's current action (same kind and target). */
function sameAction(
  selected: { readonly kind: string; readonly targetObjectId?: string },
  prior: { readonly kind: string; readonly targetObjectId?: string } | undefined,
): boolean {
  return prior !== undefined && canonicalSerialize(selected) === canonicalSerialize(prior);
}
function actionKey(candidate: RoutineCandidate): string {
  return `${candidate.action.kind}:${candidate.action.targetObjectId ?? ""}`;
}

/** Exact material totals; safe-integer per-holder quantities never lose aggregate precision. */
export function worldResourceTotals(state: WorldState): Readonly<Record<string, bigint>> {
  return Object.freeze(
    Object.fromEntries(
      RESOURCE_KINDS.map((kind) => [
        kind,
        state.entities.reduce(
          (total, entity) =>
            total + (entity.resource?.kind === kind ? BigInt(entity.resource.quantity) : 0n),
          0n,
        ),
      ]),
    ),
  );
}

/**
 * The signed resource quantity journaled events added: per resource kind to the world's total, and
 * per holder and kind. Its size grows with the holders it names, not with the events.
 */
export interface ResourceQuantityChanges {
  readonly totals: Record<string, bigint>;
  readonly holders: Map<ObjectId, Map<string, bigint>>;
}

export function emptyResourceQuantityChanges(): ResourceQuantityChanges {
  return {
    totals: Object.fromEntries(RESOURCE_KINDS.map((kind) => [kind, 0n])),
    holders: new Map(),
  };
}

/**
 * Adds what each event changed to `changes`: the one reading of resource causes the
 * `resource.quantity-conservation@1` invariant applies, per call or over a whole run.
 */
export function addResourceQuantityChanges(
  changes: ResourceQuantityChanges,
  events: readonly WorldSemanticEvent[],
): void {
  const change = (objectId: ObjectId, kind: string, quantity: bigint) => {
    const holder = changes.holders.get(objectId) ?? new Map<string, bigint>();
    holder.set(kind, (holder.get(kind) ?? 0n) + quantity);
    changes.holders.set(objectId, holder);
  };
  for (const event of events) {
    switch (event.type) {
      case "object.created":
        if (event.payload.object.resource !== undefined) {
          changes.totals[event.payload.object.resource.kind]! += BigInt(
            event.payload.quantityAdded,
          );
          change(
            event.payload.object.objectId,
            event.payload.object.resource.kind,
            BigInt(event.payload.quantityAdded),
          );
        }
        break;
      case "object.retired":
        if (event.payload.kind !== null) {
          changes.totals[event.payload.kind]! -= BigInt(event.payload.quantityRemoved);
          change(
            event.payload.objectId,
            event.payload.kind,
            -BigInt(event.payload.quantityRemoved),
          );
        }
        break;
      case "resource.offered":
        changes.totals[event.payload.kind]! += BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.consumed":
        changes.totals[event.payload.kind]! -= BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, -BigInt(event.payload.quantity));
        break;
      case "resource.appeared":
        changes.totals[event.payload.kind]! += BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.weather-integrated": {
        const delta = BigInt(event.payload.collected) - BigInt(event.payload.evaporated);
        changes.totals.water! += delta;
        change(event.payload.objectId, "water", delta);
        break;
      }
      case "growth.stage-changed": {
        const quantity =
          BigInt(event.payload.yield?.quantity ?? 0) - BigInt(event.payload.spoiled?.quantity ?? 0);
        if (event.payload.yield !== undefined || event.payload.spoiled !== undefined) {
          changes.totals.food! += quantity;
          change(event.payload.objectId, "food", quantity);
        }
        break;
      }
      case "plot.watered":
        changes.totals.water! -= BigInt(event.payload.quantity);
        change(event.payload.fromObjectId, "water", -BigInt(event.payload.quantity));
        break;
      case "resource.purchase-granted":
      case "resource.purchase-refunded": {
        const delta =
          BigInt(event.payload.quantity) * (event.type === "resource.purchase-granted" ? 1n : -1n);
        changes.totals[event.payload.kind]! += delta;
        change(event.payload.objectId, event.payload.kind, delta);
        break;
      }
      case "resource.boundary-exchanged": {
        const delta =
          BigInt(event.payload.quantity) * (event.payload.direction === "import" ? 1n : -1n);
        changes.totals[event.payload.kind]! += delta;
        change(event.payload.objectId, event.payload.kind, delta);
        break;
      }
      case "resource.boundary-paid":
        changes.totals[event.payload.kind]! += BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.transferred":
        change(event.payload.fromObjectId, event.payload.kind, -BigInt(event.payload.quantity));
        change(event.payload.toObjectId, event.payload.kind, BigInt(event.payload.quantity));
        break;
      case "resource.spoiled":
        changes.totals[event.payload.kind]! -= BigInt(event.payload.quantity);
        change(event.payload.objectId, event.payload.kind, -BigInt(event.payload.quantity));
        break;
    }
  }
}

/**
 * The `resource.quantity-conservation@1` verdict: every quantity is a valid non-negative safe
 * integer, and from `initial` to `state` each kind's world total and each holder's quantity changed
 * by exactly `changes`. The offending path, or undefined when it holds.
 */
export function checkResourceQuantityConservation(
  initial: WorldState,
  state: WorldState,
  changes: ResourceQuantityChanges,
): string | undefined {
  for (const entity of state.entities) {
    if (
      entity.resource !== undefined &&
      (!RESOURCE_KINDS.includes(entity.resource.kind) ||
        !Number.isSafeInteger(entity.resource.quantity) ||
        entity.resource.quantity < 0 ||
        Object.is(entity.resource.quantity, -0))
    )
      return `${entityPath(state, entity)}.resource.quantity`;
  }
  const before = worldResourceTotals(initial),
    after = worldResourceTotals(state);
  for (const kind of RESOURCE_KINDS)
    if (after[kind]! - before[kind]! !== changes.totals[kind]) return `state.resources.${kind}`;
  const beforeHolders = new Map(initial.entities.map((entity) => [entity.objectId, entity]));
  const afterHolders = new Map(state.entities.map((entity) => [entity.objectId, entity]));
  const holderIds = new Set([
    ...beforeHolders.keys(),
    ...afterHolders.keys(),
    ...changes.holders.keys(),
  ]);
  for (const objectId of [...holderIds].sort()) {
    const beforeHolder = beforeHolders.get(objectId);
    const afterHolder = afterHolders.get(objectId);
    for (const kind of RESOURCE_KINDS) {
      const beforeQuantity =
        beforeHolder?.resource?.kind === kind ? BigInt(beforeHolder.resource.quantity) : 0n;
      const afterQuantity =
        afterHolder?.resource?.kind === kind ? BigInt(afterHolder.resource.quantity) : 0n;
      if (afterQuantity - beforeQuantity !== (changes.holders.get(objectId)?.get(kind) ?? 0n))
        return afterHolder === undefined
          ? "state.entities"
          : `${entityPath(state, afterHolder)}.resource.quantity`;
    }
  }
  return undefined;
}

function active(entity: WorldEntity): boolean {
  return entity.lifecycle === undefined || entity.lifecycle.status === "active";
}
/**
 * Where an actor that has stopped moving at `position` is: an active shelter standing there in its
 * space and frame, other than itself (a moved shelter is never inside itself), else open ground
 * (null). Where several shelters stand together, the actor keeps the one it is in, else takes
 * `preferred` (the shelter it sought), else the first by object id.
 */
function shelterAt(
  state: WorldState,
  actor: WorldEntity,
  position: readonly bigint[],
  preferred?: string,
): string | null {
  const here = state.entities
    .filter((entity) => shelterMatches(actor, entity, position))
    .map((entity) => entity.objectId as string);
  for (const kept of [actor.locationId, preferred])
    if (kept !== undefined && kept !== null && here.includes(kept)) return kept;
  return here[0] ?? null;
}
/** The whole milliseconds of a walk that a shelter's declared cover covers (`coverIntervals`). */
function walkCover(shelter: WorldEntity, movement: MovementRecord) {
  return coverIntervals(
    movement.segment,
    shelter.pose.coordinates,
    shelter.shelter?.coverRadius as bigint,
  );
}
/**
 * Where a movement puts its mover as it sets out, or `undefined` when its location does not change
 * then. A zero-length movement never changes it. A mover the world time follows (`followed`: a
 * needs actor under a utility policy) is, at the walk's first millisecond, in the shelter whose
 * declared cover it is under (`coversWalk`; the one it is in, else the first by object id) or on
 * open ground. Any other mover's walk is not followed past its command's events, so it keeps its
 * shelter only when every waypoint stays within that shelter's cover (a ball, so the straight legs
 * between them do too), and is otherwise unlocated as it sets out.
 */
function startLocation(
  state: WorldState,
  actor: WorldEntity,
  movement: MovementRecord,
  followed: boolean,
): string | null | undefined {
  if (!leavesStart(movement)) return undefined;
  const here = actor.locationId ?? null;
  const location =
    here === null ? undefined : state.entities.find((entity) => entity.objectId === here);
  if (!followed) {
    if (here === null) return undefined;
    return location?.shelter?.coverRadius !== undefined &&
      movement.segment.waypoints.every((point) => shelterMatches(actor, location, point))
      ? undefined
      : null;
  }
  const start = movement.segment.startTime;
  const under = (shelter: WorldEntity): boolean =>
    coversWalk(actor, shelter, movement) && walkCover(shelter, movement)[0]?.[0] === start;
  if (location !== undefined && under(location)) return undefined;
  const next =
    state.entities
      .filter(under)
      .map((entity) => entity.objectId as string)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))[0] ?? null;
  return next === here ? undefined : next;
}
/**
 * The location changes of a walk under declared covers after `from` and before it completes. At
 * each whole millisecond its exact path enters or leaves a shelter's cover (`coverIntervals`), the
 * walker is in the shelter whose cover it is under (the one it is in, else the first by object
 * id) or on open ground; a change is listed where that differs from where it is. Where it stops,
 * the stopping rule places it as before.
 */
function coverChanges(
  state: WorldState,
  actor: WorldEntity,
  movement: MovementRecord,
  from: bigint,
  followed: boolean,
): readonly { readonly time: bigint; readonly locationId: string | null }[] {
  if (!followed || !leavesStart(movement)) return [];
  const end = movementCompletionTime(movement.segment);
  const covers = state.entities
    .filter((entity) => coversWalk(actor, entity, movement))
    .map((entity) => ({ objectId: entity.objectId as string, spans: walkCover(entity, movement) }))
    .filter((cover) => cover.spans.length > 0)
    .sort((left, right) =>
      left.objectId < right.objectId ? -1 : left.objectId > right.objectId ? 1 : 0,
    );
  const times = [
    ...new Set(
      covers.flatMap((cover) => cover.spans.flatMap(([enter, leave]) => [enter, leave + 1n])),
    ),
  ]
    .filter((time) => time > from && time < end)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const changes: { time: bigint; locationId: string | null }[] = [];
  let where: string | null = actor.locationId ?? null;
  for (const time of times) {
    const under = covers
      .filter((cover) => cover.spans.some(([enter, leave]) => enter <= time && time <= leave))
      .map((cover) => cover.objectId);
    const next = where !== null && under.includes(where) ? where : (under[0] ?? null);
    if (next === where) continue;
    changes.push({ time, locationId: next });
    where = next;
  }
  return changes;
}
/**
 * Where a walker is at `at` when a shelter is created, retired, sets out or stops mid-walk. A
 * zero-length walk is placed by the stopping rule at its pose. A walker the world time follows is
 * in the shelter whose declared cover its path is under at that millisecond (`coversWalk`; the one
 * it is in, else the first by object id) or on open ground, as `coverChanges` places it at a
 * boundary. Any other walker keeps its shelter only while that shelter still covers the walk.
 */
function walkLocationAt(
  state: WorldState,
  actor: WorldEntity,
  movement: MovementRecord,
  at: bigint,
  followed: boolean,
): string | null {
  if (!leavesStart(movement)) return shelterAt(state, actor, actor.pose.coordinates);
  const here = actor.locationId ?? null;
  if (!followed) {
    const location = state.entities.find((entity) => entity.objectId === here);
    return location !== undefined && coversWalk(actor, location, movement) ? here : null;
  }
  const under = state.entities
    .filter(
      (entity) =>
        coversWalk(actor, entity, movement) &&
        walkCover(entity, movement).some(([enter, leave]) => enter <= at && at <= leave),
    )
    .map((entity) => entity.objectId as string)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return here !== null && under.includes(here) ? here : (under[0] ?? null);
}
/** Whether a movement takes its mover off the point it starts from (a zero-length one does not). */
function leavesStart(movement: MovementRecord): boolean {
  const [first, ...rest] = movement.segment.waypoints;
  return rest.some((point) => !sameCoordinates(point, first!));
}
function entityPath(state: WorldState, entity: WorldEntity): string {
  return `state.entities[${state.entities.indexOf(entity)}]`;
}
/** Each object id's first entity, as `entities.find` would return it. */
function entitiesById(entities: readonly WorldEntity[]): ReadonlyMap<string, WorldEntity> {
  const byId = new Map<string, WorldEntity>();
  for (const entity of entities) if (!byId.has(entity.objectId)) byId.set(entity.objectId, entity);
  return byId;
}
function children(state: WorldState, id: string): readonly WorldEntity[] {
  return state.entities.filter((entity) => entity.containment?.containerId === id);
}

function canRetire(state: WorldState, entity: WorldEntity) {
  return entity.needs === undefined && children(state, entity.objectId).length === 0;
}

function physicalEmitter(context: WorldContext) {
  const { state, input } = context;
  return (data: { type: string; payload: unknown }) => {
    context.emit({
      schemaVersion: 1,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      simulationTime: state.simulationTime,
      attribution: decodeAttributionEnvelope(input.attribution),
      policyVersions: input.policies.policyVersions,
      ...data,
    } as WorldEvent);
  };
}
function shelterOccupancyChanges(
  state: WorldState,
  after: WorldState,
  shelterId: string,
  followsWalkers: boolean,
  placed = false,
) {
  const shelter = after.entities.find((entity) => entity.objectId === shelterId);
  // A walker the world time follows (a needs actor under a utility policy) is placed by the
  // cover rule at this millisecond, so a cover created over it locates it; any walker in a
  // retired shelter leaves it (`walkLocationAt`).
  const followed = (entity: WorldEntity): boolean => followsWalkers && entity.needs !== undefined;
  return (placed ? after.entities : state.entities)
    .filter(
      (entity) =>
        active(entity) &&
        (entity.movement?.status === "active"
          ? entity.objectId !== shelterId && (followed(entity) || entity.locationId === shelterId)
          : entity.objectId === shelterId ||
            entity.locationId === shelterId ||
            (shelter !== undefined && shelterMatches(entity, shelter))),
    )
    .map((occupant) => ({
      occupant,
      locationId:
        occupant.movement?.status === "active"
          ? walkLocationAt(
              after,
              occupant,
              occupant.movement,
              state.simulationTime,
              followed(occupant),
            )
          : shelterAt(after, occupant, occupant.pose.coordinates),
    }))
    .filter(({ occupant, locationId }) => (occupant.locationId ?? null) !== locationId);
}
function settleOccupant(
  state: WorldState,
  continuous: ReturnType<typeof worldContinuousAt>,
  emit: ReturnType<typeof physicalEmitter>,
  occupant: WorldEntity,
) {
  const at = state.simulationTime;
  const objectId = occupant.objectId;
  const needs = continuous.needs.find((entry) => entry.objectId === objectId)?.needs;
  if (needs !== undefined && canonicalSerialize(needs) !== canonicalSerialize(occupant.needs))
    emit({ type: "needs.changed", payload: { objectId, ...needs } });
  const wellbeing = continuous.wellbeing.find((entry) => entry.objectId === objectId);
  const entry = state.wellbeing?.entries.find((item) => item.objectId === objectId);
  if (wellbeing !== undefined && entry !== undefined && entry.integratedAt !== at)
    emit({ type: "wellbeing.integrated", payload: { ...wellbeing, integratedAt: at } });
  const growth = continuous.plants.find((item) => item.objectId === objectId);
  if (growth !== undefined)
    emit({ type: "growth.integrated", payload: { ...growth, integratedAt: at } });
}
function emitOccupantLocation(
  context: WorldContext,
  emit: ReturnType<typeof physicalEmitter>,
  objectId: ObjectId,
  locationId: string | null,
) {
  emit({
    type: "location.changed",
    payload: { objectId, locationId, planId: context.command.commandId },
  });
}
/** Preserve the old rain exposure to the command time, then project the newly effective cover. */
function runComponentEdit(context: WorldContext, change: AuthoredComponentChange) {
  const { state, input } = context;
  const emit = physicalEmitter(context);
  if (change.type !== "clockgrove.shelter" && change.type !== "clockgrove.weather-exposure") {
    emit({ type: "component.authored", payload: change });
    return immediateCommandResult(context);
  }
  const after = { ...state, entities: applyAuthoredComponent(state, change) };
  const coat = change.type === "clockgrove.weather-exposure";
  const changes =
    change.type === "clockgrove.shelter"
      ? shelterOccupancyChanges(
          state,
          after,
          change.objectId,
          input.pack.pack.policy.utility !== undefined,
        )
      : [];
  const moved = new Set(changes.map((c) => c.occupant.objectId));
  const affected = state.entities.filter(
    (e) =>
      moved.has(e.objectId) ||
      (coat && e.objectId === change.objectId) ||
      (change.type === "clockgrove.shelter" && e.locationId === change.objectId),
  );
  if (affected.length) {
    const continuous = worldContinuousAt(
      state,
      input.pack.pack.policy,
      state.simulationTime,
      new Set(affected.map((entity) => entity.objectId)),
    );
    for (const occupant of affected) settleOccupant(state, continuous, emit, occupant);
  }
  const projectLocations = () => {
    for (const { occupant, locationId } of changes)
      emitOccupantLocation(context, emit, occupant.objectId, locationId);
  };
  if (change.action === "remove") projectLocations();
  emit({ type: "component.authored", payload: change });
  if (change.action !== "remove") projectLocations();
  return immediateCommandResult(context);
}
function runContainmentCommand(
  context: WorldContext,
  type: ContainmentCommandType = context.command.type as ContainmentCommandType,
  payload: ContainmentPayload = context.payload as ContainmentPayload,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  const find = (id: string) => state.entities.find((entity) => entity.objectId === id)!;
  const emit = physicalEmitter(context);
  const reconcile = (after: WorldState, shelterId: string, placed = false): void => {
    const changes = shelterOccupancyChanges(
      state,
      after,
      shelterId,
      input.pack.pack.policy.utility !== undefined,
      placed,
    );
    const continuous = worldContinuousAt(
      state,
      input.pack.pack.policy,
      state.simulationTime,
      new Set(changes.map(({ occupant }) => occupant.objectId)),
    );
    for (const { occupant, locationId } of changes) {
      settleOccupant(state, continuous, emit, occupant);
      emitOccupantLocation(context, emit, occupant.objectId, locationId);
    }
  };
  switch (type) {
    case "object.move_within_space": {
      const move = payload as ContainmentPayload<"object.move_within_space">;
      const plan = planSettlement(state, move, input.attribution);
      if (!plan.ok) throw new RangeError("settlement was not validated");
      const after = {
        ...state,
        entities: state.entities.map((entity) =>
          entity.objectId === move.objectId ? plan.entity : entity,
        ),
      };
      const changes = shelterOccupancyChanges(
        state,
        after,
        move.objectId,
        plan.entity.shelter !== undefined && input.pack.pack.policy.utility !== undefined,
        true,
      );
      if (changes.length) {
        const continuous = worldContinuousAt(
          state,
          input.pack.pack.policy,
          state.simulationTime,
          new Set(changes.map(({ occupant }) => occupant.objectId)),
        );
        for (const { occupant } of changes) settleOccupant(state, continuous, emit, occupant);
      }
      emit({ type: "object.settled", payload: withoutVersion(move) });
      for (const { occupant, locationId } of changes)
        emitOccupantLocation(context, emit, occupant.objectId, locationId);
      break;
    }
    case "object.create": {
      const value = (payload as ContainmentPayload<"object.create">).object;
      const { spatial, ...rest } = value;
      const object = createWorldState({
        ...state,
        entities: [
          {
            ...rest,
            objectId: value.objectId as ObjectId,
            ...spatial,
            lifecycle: { status: "active" },
          } as WorldEntity,
        ],
      }).entities[0]!;
      emit({
        type: "object.created",
        payload: { object, quantityAdded: object.resource?.quantity ?? 0 },
      });
      reconcile(context.workingState(), object.objectId, true);
      break;
    }
    case "object.retire": {
      const p = payload as ContainmentPayload<"object.retire">;
      const entity = find(p.objectId);
      reconcile(
        {
          ...state,
          entities: state.entities.filter((candidate) => candidate.objectId !== entity.objectId),
        },
        entity.objectId,
      );
      emit({
        type: "object.retired",
        payload: {
          objectId: entity.objectId,
          disposition: p.disposition,
          kind: entity.resource?.kind ?? null,
          quantityRemoved: entity.resource?.quantity ?? 0,
        },
      });
      break;
    }
    case "containment.put":
      emit({ type: "containment.put", payload: withoutVersion(payload) });
      break;
    case "containment.remove":
      emit({ type: "containment.removed", payload: withoutVersion(payload) });
      break;
    case "containment.transfer":
      emit({ type: "containment.transferred", payload: withoutVersion(payload) });
      break;
    case "resource.offer":
      emit({ type: "resource.offered", payload: withoutVersion(payload) });
      break;
    case "resource.consume":
      emit({ type: "resource.consumed", payload: withoutVersion(payload) });
      break;
    case "surface.interact": {
      const p = payload as SurfaceInteractPayload;
      const planned = planSurfaceInteraction(
        input.pack.pack.policy.surfaces!,
        state,
        { ...p, actorId: p.actorId as ObjectId },
        state.simulationTime,
        input.pack.pack.policy.environment,
      );
      if (!planned.ok) throw new RangeError("surface interaction was not validated");
      emit({ type: "surface.interacted", payload: planned.payload });
      break;
    }
    case "surface.repair": {
      const planned = planSurfaceRepair(
        input.pack.pack.policy.surfaces!,
        state,
        payload as SurfaceRepairPayload,
        state.simulationTime,
        input.pack.pack.policy.environment,
      );
      if (!planned.ok) throw new RangeError("surface repair was not validated");
      emit({ type: "surface.repaired", payload: planned.payload });
      break;
    }
    case "boundary.exchange": {
      const p = payload as BoundaryExchangePayload;
      const source = input.pack.pack.policy.boundaryExchanges!.find(
        (entry) => entry.id === p.boundaryId,
      )!;
      const crossing = { boundaryId: p.boundaryId, actorId: p.actorId };
      const { paymentObjectId, ...exchanged } = withoutVersion(payload) as BoundaryExchangePayload;
      emit({ type: "boundary.departed", payload: crossing });
      emit({
        type: "resource.boundary-exchanged",
        payload: { ...exchanged, boundaryName: source.name },
      });
      if (paymentObjectId !== undefined)
        emit({
          type: "resource.boundary-paid",
          payload: boundaryPayment(state, source, p, paymentObjectId),
        });
      emit({ type: "boundary.returned", payload: crossing });
      break;
    }
    case "trade.offer":
    case "trade.withdraw":
      emit({
        type: type === "trade.offer" ? "trade.offered" : "trade.withdrawn",
        payload: withoutVersion(payload),
      });
      break;
    case "trade.accept": {
      const p = payload as TradeAcceptPayload;
      const open = state.trades!.find((entry) => entry.tradeId === p.tradeId)!;
      for (const transfer of tradeTransfers(open, p.receiveObjectId))
        emit({ type: "resource.transferred", payload: withoutVersion(transfer) });
      emit({
        type: "trade.settled",
        payload: {
          tradeId: p.tradeId,
          actorId: p.actorId,
          ...offererOf(open),
          receiveObjectId: p.receiveObjectId,
        },
      });
      break;
    }
    case "trade.decline": {
      const { tradeId, actorId } = payload as TradeDeclinePayload;
      const open = state.trades!.find((entry) => entry.tradeId === tradeId)!;
      emit({ type: "trade.declined", payload: { tradeId, actorId, ...offererOf(open) } });
      break;
    }
    case "object.give":
    case "resource.transfer":
      emit({ type: "resource.transferred", payload: withoutVersion(payload) });
      break;
    case "plot.grant": {
      const p = payload as PlotGrantPayload;
      const { schemaVersion: _version, ...granted } = p;
      emit({ type: "plot.granted", payload: { ...granted, uses: [...p.uses].sort() } });
      break;
    }
    case "plot.water": {
      const p = payload as PlotWaterPayload;
      const policy = input.pack.pack.policy;
      const plantId = plotNamed(policy, p.plotId)!.plantId;
      // Growth and wetness settle to the command instant before the water lands.
      const growth = plotGrowthAt(state, policy, plantId);
      if (growth !== undefined) emit({ type: "growth.integrated", payload: growth });
      const before = state.ecology!.plants.find((entry) => entry.objectId === plantId)!;
      emit({
        type: "plot.watered",
        payload: {
          plotId: p.plotId,
          actorId: p.actorId,
          fromObjectId: p.fromObjectId,
          quantity: p.quantity,
          plantId,
          wetness: wateredWetness(policy, growth?.wetness ?? before.wetness, p.quantity),
        },
      });
      break;
    }
    case "plot.harvest": {
      const p = payload as PlotHarvestPayload;
      const plot = plotNamed(input.pack.pack.policy, p.plotId)!;
      emit({
        type: "resource.transferred",
        payload: harvestTransfer(input.pack.pack.policy, p),
      });
      if (plot.seedsPerFood !== undefined)
        emit({
          type: "plot.seeds-gathered",
          payload: {
            plotId: p.plotId,
            actorId: p.actorId as ObjectId,
            plantId: plot.plantId as ObjectId,
            quantity: p.quantity * plot.seedsPerFood,
          },
        });
      break;
    }
    case "plot.clear":
    case "plot.plant": {
      const p = payload as PlotClearPayload;
      const plantId = plotNamed(input.pack.pack.policy, p.plotId)!.plantId as ObjectId;
      // Growth settles to the command instant, so the crop is judged and restarted from there.
      const growth = plotGrowthAt(state, input.pack.pack.policy, plantId);
      if (growth !== undefined) emit({ type: "growth.integrated", payload: growth });
      emit({
        type: type === "plot.clear" ? "plot.cleared" : "plot.planted",
        payload: { plotId: p.plotId, actorId: p.actorId as ObjectId, plantId },
      });
      break;
    }
    case "water.draw":
      emit({
        type: "resource.transferred",
        payload: drawTransfer(state, input.pack.pack.policy, payload as WaterDrawPayload),
      });
      break;
    case "purchase.grant":
      emit({ type: "resource.purchase-granted", payload: withoutVersion(payload) });
      break;
    case "purchase.refund": {
      // A refund removes what is left of the grant in its holder: never more, never below zero.
      const p = payload as ContainmentPayload<"purchase.refund">;
      const holder = state.entities.find((entity) => entity.objectId === p.objectId);
      const left =
        holder !== undefined && active(holder) && holder.resource?.kind === p.kind
          ? holder.resource.quantity
          : 0;
      emit({
        type: "resource.purchase-refunded",
        payload: { ...(withoutVersion(payload) as object), quantity: Math.min(p.quantity, left) },
      });
      break;
    }
  }
  const final = context.workingState();
  let schedules = createScheduleQueue(input.schedules);
  const mutations =
    type === "object.retire" || type === "object.move_within_space"
      ? dwellChanges(schedules, final, {
          type: type === "object.retire" ? "object.retired" : "object.settled",
          simulationTime: state.simulationTime,
          payload: payload,
        })
      : [];
  for (const change of mutations)
    if (change.kind === "cancel") schedules = cancelSchedule(schedules, change.scheduleId);
  // A retired target, or food consumed or moved away (by a transfer, a harvest, watering or a
  // settled trade), brings forward the decision of each actor whose selected action it was.
  const brought: WorldScheduleMutation[] = [];
  if (
    type === "object.retire" ||
    type === "resource.consume" ||
    type === "resource.transfer" ||
    type === "object.give" ||
    type === "plot.harvest" ||
    type === "plot.water" ||
    type === "water.draw" ||
    type === "trade.accept"
  ) {
    for (const objectId of impossibleSelections(final, new Set(), {
      policy: input.pack.pack.policy,
      time: state.simulationTime,
      learned: input.learnedCognition,
    })) {
      const queued = decisionsOf(schedules).find(
        (candidate) => candidate.payload.objectId === objectId,
      );
      if (queued === undefined || queued.dueAt <= state.simulationTime) continue;
      const next = Object.freeze({
        ...queued,
        dueAt: state.simulationTime,
        payload: Object.freeze({ ...queued.payload }),
        idempotencyKey: `${queued.id}:${state.simulationTime}`,
      });
      schedules = upsertSchedule(schedules, next);
      brought.push(
        Object.freeze({
          kind: "upsert",
          scheduleId: next.id,
          dueAt: next.dueAt,
          payload: next.payload,
          item: next,
        }),
      );
    }
  }
  return {
    scheduleMutations: [...(mutations as readonly WorldScheduleMutation[]), ...brought],
    projectionDelta: {
      schemaVersion: 1,
      partitionId: state.partitionId,
      fromRevision: state.revision,
      toRevision: final.revision,
      delta: final,
    },
    extra: {
      schedules,
      complete: true,
      stage: "scheduled",
      inputIdentity: "",
    },
  };
}
/** A movement or portal command, run by `runWorld` so it passes the world time like `world.advance`. */
function runMovingCommand(
  context: WorldContext,
  move: (rt: MovementRuntime) => void,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  return runWorld(context, {
    type: context.command.type as MovementCommandType | PortalCommandType,
    // A moving command is atomic and never continued: over the budget it is refused whole.
    payload: {
      schemaVersion: 1,
      targetTime: context.state.simulationTime,
      maxInputs: MAX_INPUTS_PER_CALL,
      maxEvents: MAX_EVENTS_PER_CALL,
    },
    inputIdentity: () => "",
    move,
  });
}

/** `portal.open` and `portal.close` emit their one event; `portal.use` moves through the portal. */
function runPortalCommand(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  return runMovingCommand(context, (rt) => {
    if (context.command.type === "portal.use") runPortalUse(rt);
    else
      rt.emit(
        context.command.type === "portal.open" ? "portal.opened" : "portal.closed",
        { portalId: (context.payload as PortalTogglePayload).portalId },
        context.state.simulationTime,
      );
  });
}

function runMovementCommand(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  return runMovingCommand(context, runMovementHandler);
}

/** Index of the first emitted crossing that repeats a state or goes back in time, or -1. */
function badCrossingIndex(movement: NonNullable<WorldEntity["movement"]>): number {
  const inside = new Set(movement.initialInside);
  for (const [index, crossing] of movement.emitted.entries()) {
    if (index > 0 && crossing.time < movement.emitted[index - 1]!.time) return index;
    if (crossing.kind === "portal") continue;
    if (crossing.kind === "entered") {
      if (inside.has(crossing.regionId)) return index;
      inside.add(crossing.regionId);
    } else {
      if (!inside.has(crossing.regionId)) return index;
      inside.delete(crossing.regionId);
    }
  }
  return -1;
}

/**
 * The path of the first resource event of a moving command's world time that its ecology does not
 * own, or undefined: food spoils only when its holder's shelf life ends.
 */
function passedTimeDisagreement(
  initial: WorldState,
  events: readonly WorldEvent[],
): string | undefined {
  const ecology = activePolicy?.ecology;
  const arrived = new Map(
    (initial.ecology?.perishables ?? []).map((entry) => [
      entry.objectId as string,
      entry.arrivedAt,
    ]),
  );
  const quantities = new Map(
    initial.entities.map((entity) => [entity.objectId as string, entity.resource?.quantity ?? 0]),
  );
  for (const [index, event] of events.entries()) {
    const time = event.simulationTime;
    const objectId = (event.payload as { objectId?: string }).objectId as string;
    let owned = true;
    if (event.type === "resource.appeared") {
      owned = false;
    } else if (event.type === "resource.spoiled") {
      const holder = ecology?.perishables.find((candidate) => candidate.objectId === objectId);
      const since = arrived.get(objectId);
      owned = holder !== undefined && since != null && since + holder.shelfLifeMs === time;
      arrived.set(objectId, null);
      quantities.set(objectId, 0);
    } else if (event.type === "resource.transferred") {
      const { fromObjectId: from, toObjectId: to, quantity } = event.payload;
      if (arrived.has(to)) arrived.set(to, arrived.get(from) ?? time);
      quantities.set(from, (quantities.get(from) ?? 0) - quantity);
      quantities.set(to, (quantities.get(to) ?? 0) + quantity);
      if (quantities.get(from) === 0 && arrived.has(from)) arrived.set(from, null);
    } else if (event.type === "resource.consumed") {
      quantities.set(objectId, (quantities.get(objectId) ?? 0) - event.payload.quantity);
      if (quantities.get(objectId) === 0 && arrived.has(objectId)) arrived.set(objectId, null);
    } else if (event.type === "growth.stage-changed" && event.payload.spoiled !== undefined) {
      quantities.set(objectId, 0);
    } else if (event.type === "growth.stage-changed" && event.payload.yield !== undefined) {
      quantities.set(objectId, (quantities.get(objectId) ?? 0) + event.payload.yield.quantity);
    }
    if (!owned) return `events[${index}].simulationTime`;
  }
  return undefined;
}

/**
 * The path of the first event a moving command (`movement.*`, `portal.use`) may not emit, or
 * undefined. The mover's own movement events belong to the command alone; the world time's events,
 * including other objects' movement events, come from the systems that run with it. A mover's
 * `movement.interrupted` is also allowed when its `lifecycle.died` follows at the same time.
 */
function movingEventAuthority(
  type: MovementCommandType | "portal.use",
  subject: WorldInvariantSubject,
): string | undefined {
  const mover = (subject.payload as { readonly objectId?: string }).objectId;
  const { events } = subject;
  const index = events.findIndex((event, at) => {
    if (isWorkEvent(events, at)) return false;
    if (!WORLD_TIME_TYPES.includes(event.type)) return true;
    if (
      (event.type === "resource.transferred" || event.type === "process.command-attempted") &&
      !isProcessCommandEvent(events, at)
    )
      return true;
    if (!MOVEMENT_LIFECYCLE_TYPES.has(event.type)) return false;
    if ((event.payload as { readonly objectId?: string }).objectId !== mover) return false;
    if (OWN_MOVEMENT_TYPES[type].includes(event.type)) return false;
    return !(
      event.type === "movement.interrupted" &&
      events
        .slice(at + 1)
        .some(
          (later) =>
            later.type === "lifecycle.died" &&
            later.simulationTime === event.simulationTime &&
            (later.payload as { readonly objectId?: string }).objectId === mover,
        )
    );
  });
  return index < 0 ? undefined : `events[${index}].type`;
}

function registerMovementChecks(
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  /** `portal.use` moves its actor like `movement.start`, so it shares the movement invariants. */
  const moving = [...MOVEMENT_COMMAND_TYPES, "portal.use"] as const;
  const pre = (name: "active-object" | "route" | "timing") =>
    preconditions.register({
      name: `movement.${name}`,
      version: 1,
      commands: MOVEMENT_COMMAND_TYPES,
      check: ({ state, command, payload }) =>
        movementPreconditionPath(name, state, command.type, command.commandId, payload),
    });
  const results = [
    ...MOVEMENT_COMMAND_TYPES.map((type) =>
      invariants.register({
        name: `movement.event-authority.${type}`,
        version: 3,
        commands: [type],
        check: (subject) => movingEventAuthority(type, subject),
      }),
    ),
    pre("active-object"),
    pre("route"),
    pre("timing"),
    preconditions.register({
      name: PASSED_TIME_CHECK,
      version: PASSED_TIME_VERSION,
      commands: ["movement.interrupt", "movement.replan"],
      check: ({ state, input, payload }) =>
        (payload as MovementInterruptPayload).at - state.simulationTime >
        input.pack.pack.policy.decisionIntervalMs
          ? "payload.at"
          : undefined,
    }),
    invariants.register({
      name: "movement.events-ordered-and-unique",
      version: 3,
      commands: moving,
      check: ({ initial, state, events }) => {
        // Every event is in time order and none repeats, except a consumption: two actors eating
        // from one holder at one time journaled the same `resource.consumed` before it named its
        // eater (`consumerId`), and replay still reads those journals.
        let last = initial.simulationTime;
        const seen = new Set<string>();
        for (const [index, event] of events.entries()) {
          if (event.simulationTime < last) return `events[${index}].simulationTime`;
          last = event.simulationTime;
          if (REPEATABLE_MOVING_TYPES.has(event.type)) continue;
          const key = canonicalSerialize({
            type: event.type,
            time: event.simulationTime,
            payload: event.payload,
          });
          if (seen.has(key)) return `events[${index}]`;
          seen.add(key);
        }
        return events.length > 0 && state.simulationTime !== last
          ? "state.simulationTime"
          : undefined;
      },
    }),
    invariants.register({
      name: "movement.crossings-consistent",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        for (const entity of state.entities) {
          if (entity.movement === undefined) continue;
          const bad = badCrossingIndex(entity.movement);
          if (bad >= 0) return `${entityPath(state, entity)}.movement.emitted[${bad}]`;
        }
        return undefined;
      },
    }),
    invariants.register({
      name: "movement.scope",
      version: 5,
      commands: moving,
      check: ({ initial, state, events, payload }) => {
        // The command moves one object: its own events name its mover, and the only other objects
        // with movement events are needs actors, the ones the routine movers move, and objects whose
        // dwell falls due (`movement.region-remained` changes no entity field). The world time it
        // passes changes, on each object an event names, only the fields that event type owns
        // (`MOVING_ENTITY_FIELDS`); the mover's movement and pose change only through movement
        // events. Food appears and spoils only at the times its ecology owns. The frames, regions
        // and anchor graphs never change, and the weather only at a weather transition. An entity
        // leaves only as a dead actor moved to the lifecycle lineage, or evicted from a full one
        // (#358), and the only new ones are those born.
        const unowned = passedTimeDisagreement(initial, events);
        if (unowned !== undefined) return unowned;
        const mover = (payload as { readonly objectId?: string }).objectId;
        const born = new Set(
          events
            .filter((event) => event.type === "lifecycle.born")
            .map((event) => (event.payload as { childId: string }).childId),
        );
        const objectOf = (event: WorldEvent) =>
          (event.payload as { readonly objectId?: string }).objectId;
        const moved = new Set(
          events
            .filter(
              (event) =>
                event.type.startsWith("movement.") && event.type !== "movement.region-remained",
            )
            .map(objectOf),
        );
        if (!moved.has(mover)) return "events";
        const initialById = entitiesById(initial.entities);
        for (const objectId of moved)
          if (
            objectId !== mover &&
            !born.has(objectId as string) &&
            initialById.get(objectId as string)?.needs === undefined
          )
            return "events";
        const weather = events.some((event) => event.type === "weather.transitioned");
        for (const key of ["weather", "spatialFrames", "spatialRegions", "anchorGraphs"] as const)
          if (
            !(key === "weather" && weather) &&
            canonicalSerialize(initial[key] ?? null) !== canonicalSerialize(state[key] ?? null)
          )
            return `state.${key}`;
        const released = new Map<string, Set<string>>();
        for (const event of events) {
          if (event.type === "resource.transferred") {
            for (const id of [event.payload.fromObjectId, event.payload.toObjectId]) {
              const set = released.get(id) ?? new Set<string>();
              set.add("resource");
              released.set(id, set);
            }
          }
          if (event.type === "plot.watered")
            released.set(
              event.payload.fromObjectId,
              (released.get(event.payload.fromObjectId) ?? new Set<string>()).add("resource"),
            );
          const objectId = objectOf(event);
          const fields = MOVING_ENTITY_FIELDS[event.type];
          if (objectId === undefined || fields === undefined) continue;
          const set = released.get(objectId) ?? new Set<string>();
          for (const field of fields) set.add(field);
          released.set(objectId, set);
        }
        if (removedEntityDisagreement(initial, state)) return "state.entities";
        for (const entity of state.entities) {
          const before = initialById.get(entity.objectId);
          if (before === undefined) {
            if (!born.has(entity.objectId)) return "state.entities";
            continue;
          }
          const free = released.get(entity.objectId);
          const kept = (value: WorldEntity) =>
            canonicalSerialize(
              Object.fromEntries(Object.entries(value).filter(([key]) => free?.has(key) !== true)),
            );
          if (kept(before) !== kept(entity)) return entityPath(state, entity);
        }
        return undefined;
      },
    }),
  ];
  return results.find((result) => !result.ok) ?? { ok: true };
}

/**
 * Whether `state` lost an entity of `initial` other than the way #358 lets one leave: a dead actor
 * moved to the lifecycle lineage, or, while that lineage is at its bound, gone altogether (one call
 * can move a dead actor at one birth and evict it from the full lineage at a later birth). Shared by
 * `object.immutable-scope@1` and `movement.scope@5`.
 */
function removedEntityDisagreement(initial: WorldState, state: WorldState): boolean {
  const kept = new Set(state.entities.map((entity) => entity.objectId));
  const lineage = state.lifecycle?.lineage ?? [];
  for (const dead of lineage) kept.add(dead.objectId);
  const full = lineage.length >= LIFECYCLE_MAX_LINEAGE;
  return initial.entities.some(
    (entity) => !kept.has(entity.objectId) && !(full && entity.lifecycle?.status === "dead"),
  );
}

/**
 * Portal preconditions (`portal.<check>@1`, see `portalPreconditionPath`), per-command event
 * authority, and the global `portal.transit-open@1`: no active movement still has to cross a
 * portal that is not open, so actors cross only through open portals.
 */
function registerPortalChecks(
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  const results = [
    ...PORTAL_CHECKS.map((name: PortalCheck) =>
      preconditions.register({
        name: `portal.${name}`,
        version: 1,
        commands: PORTAL_COMMAND_TYPES,
        check: ({ state, command, payload }) =>
          portalPreconditionPath(
            name,
            state,
            command.type as PortalCommandType,
            command.commandId,
            payload,
          ),
      }),
    ),
    ...PORTAL_COMMAND_TYPES.map((type) =>
      invariants.register({
        name: `portal.event-authority.${type}`,
        // `portal.use` allows the world time's events: those of `world.advance` since version 3.
        version: type === "portal.use" ? 3 : 1,
        commands: [type],
        check: (subject) => {
          if (type === "portal.use") return movingEventAuthority(type, subject);
          const allowed = handlerTypes(type);
          const index = subject.events.findIndex((event) => !allowed.includes(event.type));
          return index < 0 ? undefined : `events[${index}].type`;
        },
      }),
    ),
    invariants.register({
      name: "portal.transit-open",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        for (const entity of state.entities) {
          if (entity.movement === undefined) continue;
          const steps = pendingPortalSteps(entity.movement);
          const index = steps.findIndex((step) => !portalIsOpen(state, step.portalId));
          if (index >= 0) {
            const at = (entity.movement.portalSteps ?? []).length - steps.length + index;
            return `${entityPath(state, entity)}.movement.portalSteps[${at}]`;
          }
        }
        return undefined;
      },
    }),
  ];
  return results.find((result) => !result.ok) ?? { ok: true };
}

function withoutVersion(payload: ContainmentPayload): unknown {
  const { schemaVersion: _version, ...rest } = payload;
  return rest;
}

function surfaceRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: "surface.interact" | "surface.repair",
  payload: SurfaceInteractPayload | SurfaceRepairPayload,
  effectiveActorId: string | undefined,
): { readonly path: string; readonly check: string } | undefined {
  const surfaces = policy.surfaces;
  if (surfaces === undefined) return { path: "payload.zoneId", check: "surface.zone@1" };
  if (type === "surface.repair") {
    const planned = planSurfaceRepair(
      surfaces,
      state,
      payload as SurfaceRepairPayload,
      state.simulationTime,
      policy.environment,
    );
    return planned.ok ? undefined : planned;
  }
  const p = payload as SurfaceInteractPayload;
  const planned = planSurfaceInteraction(
    surfaces,
    state,
    { ...p, actorId: p.actorId as ObjectId },
    state.simulationTime,
    policy.environment,
  );
  if (!planned.ok && planned.check !== "surface.reach@1") return planned;
  const actor = state.entities.find((entry) => entry.objectId === p.actorId);
  if (actor === undefined || !active(actor) || effectiveActorId !== p.actorId)
    return { path: "payload.actorId", check: "surface.actor@1" };
  return planned.ok ? undefined : planned;
}

function surfaceJournalDisagreement(
  initial: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const surfaces = activePolicy?.surfaces;
  const first = events.findIndex(
    (event) =>
      event.type.startsWith("surface.") ||
      ((event.type === "movement.region-entered" ||
        event.type === "weather.changed" ||
        event.type === "weather.transitioned") &&
        (event.payload.surfaces !== undefined ||
          (event.type === "movement.region-entered" && event.payload.notices !== undefined))),
  );
  if (surfaces === undefined) return first < 0 ? undefined : `events[${first}]`;
  // Only checked events need the state before them: it is the executing call's recorded working
  // state when there is one for that revision, else the replay of the events before it.
  let state = initial;
  let applied = 0;
  for (const [index, event] of events.entries()) {
    if (!surfaceChecked(event.type)) continue;
    try {
      const recorded = activeSurfaceStates?.get(initial.revision + BigInt(index));
      if (recorded !== undefined && index >= applied) {
        state = recorded;
        applied = index;
      }
      for (; applied < index; applied++) {
        try {
          state = reduceWorldEvent(state, events[applied]!);
        } catch {
          return `events[${applied}]`;
        }
      }
      if (event.type === "surface.interacted") {
        const planned = planSurfaceInteraction(
          surfaces,
          state,
          event.payload,
          event.simulationTime,
          activePolicy?.environment,
        );
        if (
          !planned.ok ||
          canonicalSerialize(planned.payload) !== canonicalSerialize(event.payload)
        )
          return `events[${index}]`;
      } else if (event.type === "surface.repaired") {
        const planned = planSurfaceRepair(
          surfaces,
          state,
          event.payload,
          event.simulationTime,
          activePolicy?.environment,
        );
        if (
          !planned.ok ||
          canonicalSerialize(planned.payload) !== canonicalSerialize(event.payload)
        )
          return `events[${index}]`;
      } else if (event.type === "surface.carried-drained") {
        const held = (state.surfaces?.carried ?? [])
          .filter((row) => row.objectId === event.payload.actorId)
          .map(({ channel, amount }) => ({ channel, amount }));
        // The drain follows its actor's death at the same instant (a shelter change may sit between).
        const died = events
          .slice(0, index)
          .some(
            (prior) =>
              prior.type === "lifecycle.died" &&
              prior.simulationTime === event.simulationTime &&
              prior.payload.objectId === event.payload.actorId,
          );
        if (
          held.length === 0 ||
          event.payload.cause !== "died" ||
          canonicalSerialize(held) !== canonicalSerialize(event.payload.removed) ||
          !died
        )
          return `events[${index}]`;
      } else if (event.type === "lifecycle.died") {
        const drained = events
          .slice(index + 1)
          .some(
            (later) =>
              later.type === "surface.carried-drained" &&
              later.simulationTime === event.simulationTime &&
              later.payload.actorId === event.payload.objectId,
          );
        if (
          state.surfaces?.carried.some((row) => row.objectId === event.payload.objectId) === true &&
          !drained
        )
          return `events[${index}]`;
      } else if (event.type === "weather.changed" || event.type === "weather.transitioned") {
        const environment = activePolicy?.environment;
        const changes =
          event.type === "weather.changed"
            ? event.payload.rainIntensity !== state.weather.rainIntensity
            : surfaceRainHold(state, environment) !== undefined;
        const planned = changes
          ? planSurfaceRainSettlement(surfaces, state, event.simulationTime, environment)
          : [];
        if (
          canonicalSerialize(planned.length === 0 ? null : planned) !==
          canonicalSerialize(event.payload.surfaces ?? null)
        )
          return `events[${index}]`;
      } else if (event.type === "movement.region-entered") {
        const planned = planSurfaceTraffic(
          surfaces,
          state,
          event.payload.objectId,
          event.payload.regionId,
          event.simulationTime,
          activePolicy?.environment,
        );
        const notices = planSurfaceNotices(
          surfaces,
          state,
          event.payload.objectId,
          event.payload.regionId,
          event.simulationTime,
          activePolicy?.environment,
        );
        if (
          canonicalSerialize(planned.length === 0 ? null : planned) !==
            canonicalSerialize(event.payload.surfaces ?? null) ||
          canonicalSerialize(notices.length === 0 ? null : notices) !==
            canonicalSerialize(event.payload.notices ?? null)
        )
          return `events[${index}]`;
      } else if (event.type === "surface.band-crossed") {
        const { zoneId, channel } = event.payload;
        const due =
          state.surfaces === undefined
            ? null
            : dueSurfaceCrossings(
                surfaces,
                state.surfaces,
                activePolicy?.environment,
                surfaceRainHold(state, activePolicy?.environment),
              );
        if (
          due?.time !== event.simulationTime ||
          !due.crossings.some((c) => c.zoneId === zoneId && c.channel === channel) ||
          canonicalSerialize(
            planSurfaceCrossing(
              surfaces,
              state.surfaces!,
              zoneId,
              channel,
              event.simulationTime,
              activePolicy?.environment,
              surfaceRainHold(state, activePolicy?.environment),
            ),
          ) !== canonicalSerialize(event.payload)
        )
          return `events[${index}]`;
      }
    } catch {
      return `events[${index}]`;
    }
  }
  return undefined;
}

function plotNamed(policy: WorldBehaviorPolicy, plotId: string) {
  return policy.plots?.entries.find((entry) => entry.id === plotId);
}
/** The plant's wetness after watering, capped at the ceiling of the needs/wetness arithmetic. */
export function wateredWetness(
  policy: WorldBehaviorPolicy,
  wetness: number,
  quantity: number,
): number {
  return Number(
    clamp(BigInt(wetness) + BigInt(quantity) * BigInt(policy.plots!.wetnessPerWaterUnit)),
  );
}
/** The plant's `growth.integrated` payload at the command instant, or undefined when settled. */
function plotGrowthAt(state: WorldState, policy: WorldBehaviorPolicy, plantId: string) {
  const growth = worldContinuousAt(state, policy, state.simulationTime).plants.find(
    (entry) => entry.objectId === plantId,
  );
  return growth === undefined ? undefined : { ...growth, integratedAt: state.simulationTime };
}
/** A vessel's draw capacity: its declared one, or less when it is also a smaller ecology water holder. */
export function vesselCapacity(policy: WorldBehaviorPolicy, vesselObjectId: string): number {
  const declared = policy.plots!.water!.vessels.find(
    (vessel) => vessel.objectId === vesselObjectId,
  )!.capacity;
  const holder = policy.ecology?.waterHolders?.find((entry) => entry.objectId === vesselObjectId);
  return holder === undefined ? declared : Math.min(declared, holder.capacity);
}
/** A draw fills the vessel as far as the source and the vessel's capacity allow. */
function drawTransfer(state: WorldState, policy: WorldBehaviorPolicy, payload: WaterDrawPayload) {
  const held = (id: string) =>
    state.entities.find((entry) => entry.objectId === id)?.resource?.quantity ?? 0;
  const capacity = vesselCapacity(policy, payload.vesselObjectId);
  return {
    fromObjectId: payload.sourceObjectId as ObjectId,
    toObjectId: payload.vesselObjectId as ObjectId,
    kind: "water" as const,
    quantity: Math.min(held(payload.sourceObjectId), capacity - held(payload.vesselObjectId)),
  };
}
/**
 * The first `water.*` check a `water.draw` fails ([plots](../../domain/docs/plots.md#drawing-water)):
 * a declared source and a declared vessel the actor carries, the actor beside the source, water in
 * the source and room in the vessel.
 */
function waterRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: unknown,
  effectiveActorId: string | undefined,
): { readonly path: string; readonly check: string } | undefined {
  if (type !== "water.draw") return undefined;
  const p = payload as WaterDrawPayload;
  const water = policy.plots?.water;
  const source = state.entities.find((entry) => entry.objectId === p.sourceObjectId);
  if (
    water === undefined ||
    !water.sources.includes(p.sourceObjectId) ||
    source === undefined ||
    !active(source) ||
    source.resource?.kind !== "water"
  )
    return { path: "payload.sourceObjectId", check: "water.source@1" };
  const actor = state.entities.find((entry) => entry.objectId === p.actorId);
  if (
    actor === undefined ||
    actor.needs === undefined ||
    !active(actor) ||
    actor.movement?.status === "active"
  )
    return { path: "payload.actorId", check: "water.actor@1" };
  if (effectiveActorId !== p.actorId)
    return { path: "attribution.effectiveActorId", check: "water.actor@1" };
  const vessel = water.vessels.find((entry) => entry.objectId === p.vesselObjectId);
  const holder = heldBy(state, p.vesselObjectId, actor.objectId);
  if (vessel === undefined || holder === undefined || holder.resource?.kind !== "water")
    return { path: "payload.vesselObjectId", check: "water.vessel@1" };
  if (
    actor.containment?.containerId !== undefined ||
    source.containment?.containerId !== undefined ||
    actor.spaceId !== source.spaceId ||
    actor.pose.frameId !== source.pose.frameId ||
    actor.pose.frameVersion !== source.pose.frameVersion ||
    distanceFloor(actor.pose.coordinates, source.pose.coordinates) > BigInt(water.reach)
  )
    return { path: "payload.actorId", check: "water.reach@1" };
  if (source.resource.quantity === 0)
    return { path: "payload.sourceObjectId", check: "water.empty@1" };
  if (holder.resource.quantity >= vesselCapacity(policy, vessel.objectId))
    return { path: "payload.vesselObjectId", check: "water.full@1" };
  return undefined;
}
function harvestTransfer(policy: WorldBehaviorPolicy, payload: PlotHarvestPayload) {
  return {
    fromObjectId: plotNamed(policy, payload.plotId)!.plantId as ObjectId,
    toObjectId: payload.toObjectId as ObjectId,
    kind: "food" as const,
    quantity: payload.quantity,
  };
}
/** The open plot's own can or basket when `objectId` names it and it is in place. */
function openHolder(
  state: WorldState,
  plot: PlotDeclaration,
  key: "waterObjectId" | "foodObjectId",
  objectId: string,
): WorldEntity | undefined {
  return plot[key] === objectId && openPlotHolderInPlace(state, plot, key)
    ? state.entities.find((entry) => entry.objectId === objectId && active(entry))
    : undefined;
}
/** The holder `objectId` when it is `actorId` itself or carried, through containment, by it. */
export function heldBy(
  state: WorldState,
  objectId: string,
  actorId: string,
): WorldEntity | undefined {
  const holder = state.entities.find((entry) => entry.objectId === objectId);
  let ancestor: WorldEntity | undefined = holder;
  const seen = new Set<string>();
  while (ancestor !== undefined && ancestor.objectId !== actorId && !seen.has(ancestor.objectId)) {
    if (!active(ancestor)) return undefined;
    seen.add(ancestor.objectId);
    ancestor = state.entities.find(
      (entry) => entry.objectId === ancestor!.containment?.containerId,
    );
  }
  return ancestor?.objectId === actorId && active(holder!) ? holder : undefined;
}
/**
 * The first plot check a command fails ([plots](../../domain/docs/plots.md)): a `plot.*` command,
 * or a transfer out of a plot's plant by an actor that is neither its owner nor granted `harvest`.
 */
function plotRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: unknown,
  effectiveActorId: string | undefined,
): { readonly path: string; readonly check: string } | undefined {
  if (type === "resource.transfer" || type === "object.give") {
    const { fromObjectId: from, toObjectId: to } = payload as {
      fromObjectId: string;
      toObjectId: string;
    };
    // Only its crop's growth puts food on a plot's plant, so harvested seed is always grown.
    if (policy.plots?.entries.some((entry) => entry.plantId === to) === true)
      return { path: "payload.toObjectId", check: "plot.crop@1" };
    const plot = policy.plots?.entries.find((entry) => entry.plantId === from);
    if (plot === undefined) return undefined;
    if (!plotAllows(policy, state, plot.id, effectiveActorId, "harvest"))
      return { path: "uses.harvest", check: "plot.permission@1" };
    // What a helper picks on a visitor's plot is the visitor's.
    return plot.ownerActorId === undefined && to !== plot.foodObjectId
      ? { path: "payload.toObjectId", check: "plot.holder@1" }
      : undefined;
  }
  if (
    type !== "plot.grant" &&
    type !== "plot.water" &&
    type !== "plot.harvest" &&
    type !== "plot.clear" &&
    type !== "plot.plant"
  )
    return undefined;
  const p = payload as PlotGrantPayload & PlotWaterPayload & PlotHarvestPayload;
  const plot = plotNamed(policy, p.plotId);
  const plant = state.entities.find((entry) => entry.objectId === plot?.plantId);
  if (plot === undefined || plant === undefined || !active(plant))
    return { path: "payload.plotId", check: "plot.plot@1" };
  const actor = state.entities.find((entry) => entry.objectId === p.actorId);
  if (
    actor === undefined ||
    actor.needs === undefined ||
    !active(actor) ||
    actor.movement?.status === "active"
  )
    return { path: "payload.actorId", check: "plot.actor@1" };
  if (effectiveActorId !== p.actorId)
    return { path: "attribution.effectiveActorId", check: "plot.actor@1" };
  if (type === "plot.grant") {
    if (plot.ownerActorId !== p.actorId) return { path: "payload.actorId", check: "plot.owner@1" };
    const grantee = state.entities.find((entry) => entry.objectId === p.granteeActorId);
    return grantee?.needs === undefined || p.granteeActorId === p.actorId
      ? { path: "payload.granteeActorId", check: "plot.actor@1" }
      : undefined;
  }
  const use = type.slice("plot.".length) as PlotUse;
  if (!plotAllows(policy, state, plot.id, p.actorId, use))
    return { path: `uses.${use}`, check: "plot.permission@1" };
  if (actor.containment?.containerId !== undefined || actor.spaceId !== plant.spaceId)
    return { path: "payload.actorId", check: "plot.reach@1" };
  const cursor = state.plots?.find((entry) => entry.plotId === plot.id);
  if (type === "plot.harvest" && cursor?.fallow === true)
    return { path: "payload.plotId", check: "plot.fallow@1" };
  if (type === "plot.clear") {
    if (cursor?.fallow === true) return { path: "payload.plotId", check: "plot.fallow@1" };
    return cropSpent(policy, state, plot.plantId)
      ? undefined
      : { path: "payload.plotId", check: "plot.spent@1" };
  }
  if (type === "plot.plant") {
    if (cursor?.fallow !== true) return { path: "payload.plotId", check: "plot.occupied@1" };
    return (cursor.seeds ?? 0) < 1 ? { path: "payload.plotId", check: "plot.seed@1" } : undefined;
  }
  const key = type === "plot.water" ? "fromObjectId" : "toObjectId";
  // A helper on an open plot uses that plot's own can and basket, where they stand.
  const holder =
    plot.ownerActorId === undefined
      ? openHolder(state, plot, use === "water" ? "waterObjectId" : "foodObjectId", p[key])
      : heldBy(state, p[key], actor.objectId);
  if (holder?.resource?.kind !== (use === "water" ? "water" : "food"))
    return { path: `payload.${key}`, check: "plot.holder@1" };
  if (type === "plot.water")
    return holder.resource.quantity < p.quantity
      ? { path: "payload.quantity", check: "plot.quantity@1" }
      : undefined;
  const transfer = { schemaVersion: 1 as const, ...harvestTransfer(policy, p) };
  if (transferBatchPath(state, transfer) !== undefined)
    return { path: "payload.toObjectId", check: "plot.holder@1" };
  if (transferAvailablePath(state, transfer) !== undefined)
    return { path: "payload.quantity", check: "plot.quantity@1" };
  // The seed the harvest gathers must still fit the plot's store.
  return plot.seedsPerFood === undefined ||
    Number.isSafeInteger((cursor?.seeds ?? 0) + p.quantity * plot.seedsPerFood)
    ? undefined
    : { path: "payload.quantity", check: "plot.quantity@1" };
}
/** `plots.journaled@1`: every plot event and every transfer out of a plot's plant was allowed. */
function plotJournalDisagreement(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const policy = activePolicy;
  const plantPlot = (id: string) => policy?.plots?.entries.find((entry) => entry.plantId === id);
  const relevant = events.some(
    (event) =>
      event.type === "plot.granted" ||
      event.type === "plot.watered" ||
      event.type === "plot.cleared" ||
      event.type === "plot.planted" ||
      event.type === "plot.seeds-gathered" ||
      (event.type === "resource.transferred" &&
        (plantPlot(event.payload.fromObjectId) !== undefined ||
          plantPlot(event.payload.toObjectId) !== undefined)),
  );
  if (policy === undefined || !relevant)
    return relevant
      ? "events"
      : canonicalSerialize(initial.plots ?? null) === canonicalSerialize(final.plots ?? null)
        ? policy === undefined
          ? undefined
          : plotDisagreement(policy, final)
        : "state.plots";
  const mismatch = plotDisagreement(policy, final);
  if (mismatch !== undefined) return mismatch;
  let state = initial;
  for (const [index, event] of events.entries()) {
    const actor = event.attribution.effectiveActorId;
    let problem: string | undefined;
    if (event.type === "plot.granted") {
      problem = plotRefusal(state, policy, "plot.grant", event.payload, actor)?.path;
    } else if (event.type === "plot.watered") {
      const { plantId, wetness, ...ordinary } = event.payload;
      problem = plotRefusal(state, policy, "plot.water", ordinary, actor)?.path;
      const entry = state.ecology?.plants.find((plant) => plant.objectId === plantId);
      if (
        plotNamed(policy, ordinary.plotId)?.plantId !== plantId ||
        entry === undefined ||
        wetness !== wateredWetness(policy, entry.wetness, ordinary.quantity)
      )
        problem ??= "payload.wetness";
    } else if (event.type === "plot.cleared" || event.type === "plot.planted") {
      const { plantId, ...ordinary } = event.payload;
      const command = event.type === "plot.cleared" ? "plot.clear" : "plot.plant";
      problem = plotRefusal(state, policy, command, ordinary, actor)?.path;
      if (plotNamed(policy, ordinary.plotId)?.plantId !== plantId) problem ??= "payload.plantId";
    } else if (event.type === "plot.seeds-gathered") {
      // Seed follows, in the same command, the harvest transfer it was gathered from.
      const harvest = events[index - 1];
      const plot = plotNamed(policy, event.payload.plotId);
      if (
        plot?.seedsPerFood === undefined ||
        harvest?.type !== "resource.transferred" ||
        harvest.payload.fromObjectId !== plot.plantId ||
        event.payload.plantId !== plot.plantId ||
        event.payload.actorId !== actor ||
        event.payload.quantity !== harvest.payload.quantity * plot.seedsPerFood
      )
        problem = "payload.quantity";
      else if (state.plots?.find((entry) => entry.plotId === plot.id)?.fallow === true)
        problem = "payload.plotId";
    } else if (event.type === "resource.transferred") {
      const plot = plantPlot(event.payload.fromObjectId);
      if (plantPlot(event.payload.toObjectId) !== undefined) problem = "payload.toObjectId";
      else if (plot !== undefined && !plotAllows(policy, state, plot.id, actor, "harvest"))
        problem = "attribution.effectiveActorId";
      else if (
        plot !== undefined &&
        plot.ownerActorId === undefined &&
        event.payload.toObjectId !== plot.foodObjectId
      )
        problem = "payload.toObjectId";
    }
    if (problem !== undefined) return `events[${index}].${problem}`;
    state = reduceWorldEvent(state, event);
  }
  return canonicalSerialize(state.plots ?? null) === canonicalSerialize(final.plots ?? null)
    ? undefined
    : "state.plots";
}

function offererOf(open: TradeOffer) {
  return isVisitorTradeOffer(open)
    ? { offererPersonaId: open.personaId }
    : { offererActorId: open.actorId as ObjectId };
}
/** The two ordinary transfers that settle `open` when its counterpart receives into `receiveObjectId`. */
function tradeTransfers(
  open: TradeOffer,
  receiveObjectId: string,
): readonly [ContainmentPayload<"resource.transfer">, ContainmentPayload<"resource.transfer">] {
  return [
    {
      schemaVersion: 1 as const,
      fromObjectId: open.give.objectId,
      toObjectId: receiveObjectId,
      kind: open.give.kind,
      quantity: open.give.quantity,
    },
    {
      schemaVersion: 1 as const,
      fromObjectId: open.want.objectId,
      toObjectId: open.receiveObjectId,
      kind: open.want.kind,
      quantity: open.want.quantity,
    },
  ];
}
function afterTransfer(
  state: WorldState,
  transfer: ContainmentPayload<"resource.transfer">,
): WorldState {
  const delta = (id: string) =>
    id === transfer.fromObjectId
      ? -transfer.quantity
      : id === transfer.toObjectId
        ? transfer.quantity
        : 0;
  return {
    ...state,
    entities: state.entities.map((entity) =>
      delta(entity.objectId) === 0
        ? entity
        : {
            ...entity,
            resource: {
              ...entity.resource!,
              quantity: entity.resource!.quantity + delta(entity.objectId),
            },
          },
    ),
  };
}
/**
 * The first trade check a `trade.*` command fails ([trades](../../domain/docs/trades.md)). Every
 * holder is the trader's own or carried by it and never a plant, so a plot's harvest gate holds.
 */
function tradeRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  type: string,
  payload: unknown,
  effectiveActorId: string | undefined,
): { readonly path: string; readonly check: string } | undefined {
  if (
    type !== "trade.offer" &&
    type !== "trade.accept" &&
    type !== "trade.withdraw" &&
    type !== "trade.decline"
  )
    return undefined;
  const refuse = (path: string, check: string) => ({ path, check: `trade.${check}@1` });
  if (policy.trading === undefined || state.trades === undefined)
    return refuse("policy.trading", "trading");
  const trader = (id: string) => {
    const entity = state.entities.find((entry) => entry.objectId === id);
    return entity?.needs !== undefined && active(entity) && entity.movement?.status !== "active"
      ? entity
      : undefined;
  };
  const holds = (objectId: string, ownerId: string, kind: string) =>
    !state.ecology?.plants.some((plant) => plant.objectId === objectId) &&
    heldBy(state, objectId, ownerId)?.resource?.kind === kind;
  const p = payload as TradeOfferPayload &
    TradeAcceptPayload & { readonly toActorId?: string; readonly toPersonaId?: string };
  const actor = trader(p.actorId);
  if (actor === undefined) return refuse("payload.actorId", "actor");
  if (effectiveActorId !== p.actorId) return refuse("attribution.effectiveActorId", "actor");
  if (type === "trade.offer") {
    if (state.trades.some((entry) => entry.tradeId === p.tradeId))
      return refuse("payload.tradeId", "offer");
    if (state.trades.length >= MAX_OPEN_TRADES) return refuse("state.trades", "offer");
    const { toActorId, toPersonaId } = p;
    const counterpart = state.entities.find((entry) => entry.objectId === toActorId);
    const theirs =
      toPersonaId === undefined
        ? undefined
        : visitorTradeHolder(policy, state, toPersonaId, p.want.kind);
    if (toPersonaId !== undefined) {
      if (theirs === undefined) return refuse("payload.toPersonaId", "actor");
    } else if (toActorId === p.actorId || counterpart?.needs === undefined || !active(counterpart))
      return refuse("payload.toActorId", "actor");
    if (!holds(p.give.objectId, p.actorId, p.give.kind))
      return refuse("payload.give.objectId", "holder");
    if (!holds(p.receiveObjectId, p.actorId, p.want.kind))
      return refuse("payload.receiveObjectId", "holder");
    if (
      theirs === undefined
        ? !holds(p.want.objectId, toActorId!, p.want.kind)
        : theirs.objectId !== p.want.objectId
    )
      return refuse("payload.want.objectId", "holder");
    return heldBy(state, p.give.objectId, p.actorId)!.resource!.quantity < p.give.quantity
      ? refuse("payload.give.quantity", "quantity")
      : undefined;
  }
  const index = state.trades.findIndex((entry) => entry.tradeId === p.tradeId);
  const open = state.trades[index];
  if (open === undefined) return refuse("payload.tradeId", "offer");
  if (type === "trade.withdraw")
    return "actorId" in open && open.actorId === p.actorId
      ? undefined
      : refuse("payload.actorId", "actor");
  const at = `state.trades[${index}]`;
  if (!("toActorId" in open) || open.toActorId !== p.actorId)
    return refuse("payload.actorId", "actor");
  if (type === "trade.decline") return undefined;
  if (isVisitorTradeOffer(open)) {
    // A visitor's goods are its plot's can and basket, still in place, where its plot grows.
    const give = visitorTradeHolder(policy, state, open.personaId, open.give.kind);
    const receive = visitorTradeHolder(policy, state, open.personaId, open.want.kind);
    if (give?.objectId !== open.give.objectId) return refuse(`${at}.give.objectId`, "holder");
    if (receive?.objectId !== open.receiveObjectId)
      return refuse(`${at}.receiveObjectId`, "holder");
    if (give.spaceId !== actor.spaceId) return refuse("payload.actorId", "reach");
  } else {
    const offerer = trader(open.actorId);
    if (offerer === undefined) return refuse(`${at}.actorId`, "actor");
    if (offerer.spaceId !== actor.spaceId) return refuse("payload.actorId", "reach");
    if (!holds(open.give.objectId, open.actorId, open.give.kind))
      return refuse(`${at}.give.objectId`, "holder");
    if (!holds(open.receiveObjectId, open.actorId, open.want.kind))
      return refuse(`${at}.receiveObjectId`, "holder");
  }
  if (!holds(open.want.objectId, p.actorId, open.want.kind))
    return refuse(`${at}.want.objectId`, "holder");
  if (!holds(p.receiveObjectId, p.actorId, open.give.kind))
    return refuse("payload.receiveObjectId", "holder");
  const [give, want] = tradeTransfers(open, p.receiveObjectId);
  if (transferBatchPath(state, give) !== undefined)
    return refuse("payload.receiveObjectId", "holder");
  if (transferAvailablePath(state, give) !== undefined)
    return refuse(`${at}.give.quantity`, "quantity");
  // Each side pays from what it holds before the trade, never from what the trade brings it.
  if (transferAvailablePath(state, want) !== undefined)
    return refuse(`${at}.want.quantity`, "quantity");
  const moved = afterTransfer(state, give);
  if (transferBatchPath(moved, want) !== undefined)
    return refuse(`${at}.receiveObjectId`, "holder");
  return transferAvailablePath(moved, want) === undefined
    ? undefined
    : refuse(`${at}.want.quantity`, "quantity");
}
/**
 * `trades.journaled@1`: every trade event was allowed where it was journaled, and a settlement
 * follows exactly the two transfers its offer and receiving holder name.
 */
function tradeJournalDisagreement(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
): string | undefined {
  const policy = activePolicy;
  const relevant = events.some((event) => event.type.startsWith("trade."));
  if (policy === undefined || !relevant)
    return relevant
      ? "events"
      : canonicalSerialize(initial.trades ?? null) === canonicalSerialize(final.trades ?? null)
        ? policy === undefined
          ? undefined
          : tradeDisagreement(policy, final)
        : "state.trades";
  const mismatch = tradeDisagreement(policy, final);
  if (mismatch !== undefined) return mismatch;
  const states: WorldState[] = [];
  let state = initial;
  for (const [index, event] of events.entries()) {
    states.push(state);
    const actor = event.attribution.effectiveActorId;
    let problem: string | undefined;
    if (event.type === "trade.offered" || event.type === "trade.withdrawn") {
      const type = event.type === "trade.offered" ? "trade.offer" : "trade.withdraw";
      const command = { schemaVersion: 1, ...event.payload };
      problem = tradeRefusal(state, policy, type, command, actor)?.path;
    } else if (event.type === "trade.declined") {
      const { tradeId, actorId, ...offerer } = event.payload;
      const open = state.trades?.find((entry) => entry.tradeId === tradeId);
      const command = { schemaVersion: 1, tradeId, actorId };
      problem = tradeRefusal(state, policy, "trade.decline", command, actor)?.path;
      if (open === undefined || canonicalSerialize(offererOf(open)) !== canonicalSerialize(offerer))
        problem ??= "payload.tradeId";
    } else if (event.type === "trade.settled") {
      const start = states[index - 2];
      const open = start?.trades?.find((entry) => entry.tradeId === event.payload.tradeId);
      const { tradeId, actorId, receiveObjectId } = event.payload;
      const accepted = { tradeId, actorId, receiveObjectId };
      const offerer =
        "offererActorId" in event.payload
          ? event.payload.offererActorId
          : event.payload.offererPersonaId;
      problem =
        start === undefined ||
        open === undefined ||
        (isVisitorTradeOffer(open) ? open.personaId : open.actorId) !== offerer
          ? "payload.tradeId"
          : tradeRefusal(start, policy, "trade.accept", { schemaVersion: 1, ...accepted }, actor)
              ?.path;
      const expected = open === undefined ? [] : tradeTransfers(open, accepted.receiveObjectId);
      for (const [offset, transfer] of expected.entries()) {
        const journaled = events[index - 2 + offset]!;
        if (
          journaled.type !== "resource.transferred" ||
          canonicalSerialize(journaled.attribution) !== canonicalSerialize(event.attribution) ||
          canonicalSerialize(journaled.payload) !== canonicalSerialize(withoutVersion(transfer))
        )
          problem ??= "type";
      }
    }
    if (problem !== undefined) return `events[${index}].${problem}`;
    try {
      state = reduceWorldEvent(state, event);
    } catch {
      return `events[${index}].payload`;
    }
  }
  return canonicalSerialize(state.trades ?? null) === canonicalSerialize(final.trades ?? null)
    ? undefined
    : "state.trades";
}

function boundaryExchangeRefusal(
  state: WorldState,
  policy: WorldBehaviorPolicy,
  payload: BoundaryExchangePayload,
  effectiveActorId: string | undefined,
): string | undefined {
  if (!CONTAINMENT_PAYLOAD_SCHEMAS["boundary.exchange"].safeParse(payload).success)
    return "payload";
  const source = policy.boundaryExchanges?.find((entry) => entry.id === payload.boundaryId);
  if (source === undefined) return "payload.boundaryId";
  const actor = state.entities.find((entry) => entry.objectId === payload.actorId);
  if (
    actor === undefined ||
    actor.needs === undefined ||
    !active(actor) ||
    actor.containment?.containerId !== undefined ||
    !source.actorIds.includes(payload.actorId) ||
    actor.movement?.status === "active"
  )
    return "payload.actorId";
  if (effectiveActorId !== payload.actorId) return "attribution.effectiveActorId";
  const holder = state.entities.find((entry) => entry.objectId === payload.objectId);
  if (holder === undefined || !active(holder) || holder.spaceId !== actor.spaceId)
    return "payload.objectId";
  let ancestor: WorldEntity | undefined = holder;
  const seen = new Set<string>();
  while (
    ancestor !== undefined &&
    ancestor.objectId !== actor.objectId &&
    !seen.has(ancestor.objectId)
  ) {
    if (!active(ancestor)) return "payload.objectId";
    seen.add(ancestor.objectId);
    ancestor = state.entities.find(
      (entry) => entry.objectId === ancestor!.containment?.containerId,
    );
  }
  if (ancestor?.objectId !== actor.objectId) return "payload.objectId";
  if (source.kind !== payload.kind || holder.resource?.kind !== payload.kind) return "payload.kind";
  const cursor = state.boundaryExchanges?.find((entry) => entry.boundaryId === source.id);
  const remaining =
    payload.direction === "import" ? cursor?.supplyRemaining : cursor?.absorbRemaining;
  if (remaining === undefined || remaining < payload.quantity) return "payload.quantity";
  if (payload.direction === "export" && holder.resource.quantity < payload.quantity)
    return "payload.quantity";
  if (payload.direction === "import") {
    if (!Number.isSafeInteger(holder.resource.quantity + payload.quantity))
      return "payload.quantity";
    if (
      holder.resource.quantity > 0 &&
      state.ecology?.perishables.some((entry) => entry.objectId === holder.objectId)
    )
      return "payload.objectId";
  }
  const payment = payload.direction === "export" ? source.payment : undefined;
  if ((payload.paymentObjectId !== undefined) !== (payment !== undefined))
    return "payload.paymentObjectId";
  if (payment === undefined) return undefined;
  const purse = heldBy(state, payload.paymentObjectId!, actor.objectId);
  if (
    purse === undefined ||
    purse === holder ||
    purse.resource?.kind !== payment.kind ||
    (purse.resource.quantity > 0 &&
      state.ecology?.perishables.some((entry) => entry.objectId === purse.objectId))
  )
    return "payload.paymentObjectId";
  const amount = payload.quantity * payment.perUnit;
  return Number.isSafeInteger(amount) &&
    Number.isSafeInteger(purse.resource.quantity + amount) &&
    (cursor?.purseRemaining ?? 0) >= amount
    ? undefined
    : "payload.quantity";
}
/** The `resource.boundary-paid@1` payload of an export to a paying boundary. */
function boundaryPayment(
  state: WorldState,
  source: BoundaryExchange,
  payload: BoundaryExchangePayload,
  paymentObjectId: string,
) {
  const quantity = payload.quantity * source.payment!.perUnit;
  const cursor = state.boundaryExchanges?.find((entry) => entry.boundaryId === source.id);
  return {
    boundaryId: source.id,
    boundaryName: source.name,
    actorId: payload.actorId as ObjectId,
    objectId: paymentObjectId as ObjectId,
    kind: source.payment!.kind,
    quantity,
    purseRemaining: (cursor?.purseRemaining ?? 0) - quantity,
  };
}

function boundaryJournalDisagreement(
  initial: WorldState,
  final: WorldState,
  events: readonly WorldSemanticEvent[],
  commandPayload: unknown,
): string | undefined {
  const crossing = (event: WorldSemanticEvent) =>
    event.type === "boundary.departed" ||
    event.type === "boundary.returned" ||
    event.type === "resource.boundary-exchanged" ||
    event.type === "resource.boundary-paid";
  if (
    initial.boundaryExchanges === undefined &&
    final.boundaryExchanges === undefined &&
    !events.some(crossing)
  )
    return undefined;
  if (activePolicy === undefined) {
    if (events.some(crossing)) return "events";
    return canonicalSerialize(initial.boundaryExchanges ?? null) ===
      canonicalSerialize(final.boundaryExchanges ?? null)
      ? undefined
      : "state.boundaryExchanges";
  }
  const mismatch = boundaryExchangeDisagreement(activePolicy, final);
  if (mismatch !== undefined) return mismatch;
  // Only a crossing changes the ledger, so a day without one needs no replay.
  if (!events.some(crossing))
    return canonicalSerialize(initial.boundaryExchanges ?? null) ===
      canonicalSerialize(final.boundaryExchanges ?? null)
      ? undefined
      : "state.boundaryExchanges";
  const command = commandPayload as { boundaryId?: string; paymentObjectId?: string } | null;
  if (
    command?.boundaryId !== undefined &&
    events.length !== (command.paymentObjectId === undefined ? 3 : 4)
  )
    return "events";
  let state = initial;
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    if (event.type === "boundary.departed") {
      if (event.simulationTime !== state.simulationTime) return `events[${index}].simulationTime`;
      const exchange = events[index + 1];
      const paid = events[index + 2]?.type === "resource.boundary-paid" ? events[index + 2]! : null;
      const returned = events[index + (paid === null ? 2 : 3)];
      if (
        exchange?.type !== "resource.boundary-exchanged" ||
        returned?.type !== "boundary.returned"
      )
        return `events[${index}].type`;
      const payload = { schemaVersion: 1 as const, ...exchange.payload };
      const source = activePolicy.boundaryExchanges?.find(
        (entry) => entry.id === payload.boundaryId,
      );
      if (source === undefined || source.name !== payload.boundaryName)
        return `events[${index + 1}].payload.boundaryId`;
      const { boundaryName: _boundaryName, ...exchanged } = payload;
      const ordinaryPayload =
        paid?.type === "resource.boundary-paid"
          ? { ...exchanged, paymentObjectId: paid.payload.objectId }
          : exchanged;
      const problem = boundaryExchangeRefusal(
        state,
        activePolicy,
        ordinaryPayload,
        exchange.attribution.effectiveActorId,
      );
      if (problem !== undefined) return `events[${index + 1}].${problem}`;
      if (
        paid?.type === "resource.boundary-paid" &&
        (canonicalSerialize(paid.payload) !==
          canonicalSerialize(
            boundaryPayment(state, source, ordinaryPayload, paid.payload.objectId),
          ) ||
          paid.simulationTime !== exchange.simulationTime ||
          canonicalSerialize(paid.attribution) !== canonicalSerialize(exchange.attribution))
      )
        return `events[${index + 2}].payload`;
      for (const companion of [event, returned]) {
        if (
          canonicalSerialize(companion.payload) !==
            canonicalSerialize({ actorId: payload.actorId, boundaryId: payload.boundaryId }) ||
          companion.simulationTime !== exchange.simulationTime ||
          canonicalSerialize(companion.attribution) !== canonicalSerialize(exchange.attribution)
        )
          return `events[${index}].payload`;
      }
      if (
        command?.boundaryId !== undefined &&
        canonicalSerialize(commandPayload) !== canonicalSerialize(ordinaryPayload)
      )
        return `events[${index + 1}].payload`;
    } else if (event.type === "resource.boundary-exchanged") {
      if (events[index - 1]?.type !== "boundary.departed") return `events[${index}].type`;
    } else if (event.type === "resource.boundary-paid") {
      if (events[index - 1]?.type !== "resource.boundary-exchanged") return `events[${index}].type`;
    } else if (event.type === "boundary.returned") {
      const previous = events[index - 1]?.type;
      if (previous !== "resource.boundary-exchanged" && previous !== "resource.boundary-paid")
        return `events[${index}].type`;
    }
    try {
      state = reduceWorldEvent(state, event);
    } catch {
      return `events[${index}].payload`;
    }
  }
  return canonicalSerialize(state.boundaryExchanges ?? null) ===
    canonicalSerialize(final.boundaryExchanges ?? null)
    ? undefined
    : "state.boundaryExchanges";
}

function registerContainmentChecks(
  preconditions: WorldCheckRegistry<WorldPrecondition>,
  invariants: WorldCheckRegistry<WorldInvariantSubject>,
): RegistrationResult {
  const registerPre = (name: string, check: (context: WorldPrecondition) => string | undefined) =>
    preconditions.register({
      name,
      version: 1,
      commands:
        name === "resource.perishable-single-batch"
          ? [...CONTAINMENT_COMMAND_TYPES, "world.resource.seed"]
          : CONTAINMENT_COMMAND_TYPES,
      check,
    });
  const authority: Record<ContainmentCommandType, readonly string[]> = {
    "boundary.exchange": [
      "boundary.departed",
      "resource.boundary-exchanged",
      "resource.boundary-paid",
      "boundary.returned",
    ],
    "surface.interact": ["surface.interacted"],
    "surface.repair": ["surface.repaired"],
    "object.move_within_space": [
      "object.settled",
      "needs.changed",
      "wellbeing.integrated",
      "growth.integrated",
      "location.changed",
    ],
    "purchase.grant": ["resource.purchase-granted"],
    "purchase.refund": ["resource.purchase-refunded"],
    "object.create": [
      "object.created",
      "needs.changed",
      "wellbeing.integrated",
      "growth.integrated",
      "location.changed",
    ],
    // Retiring a shelter integrates and evicts whatever is in it first.
    "object.retire": [
      "needs.changed",
      "wellbeing.integrated",
      "growth.integrated",
      "location.changed",
      "object.retired",
    ],
    "containment.put": ["containment.put"],
    "containment.remove": ["containment.removed"],
    "containment.transfer": ["containment.transferred"],
    "resource.offer": ["resource.offered"],
    "resource.consume": ["resource.consumed"],
    "object.give": ["resource.transferred"],
    "resource.transfer": ["resource.transferred"],
    "plot.grant": ["plot.granted"],
    "plot.water": ["growth.integrated", "plot.watered"],
    "plot.harvest": ["resource.transferred", "plot.seeds-gathered"],
    "plot.clear": ["growth.integrated", "plot.cleared"],
    "plot.plant": ["growth.integrated", "plot.planted"],
    "water.draw": ["resource.transferred"],
    "trade.offer": ["trade.offered"],
    "trade.accept": ["resource.transferred", "trade.settled"],
    "trade.withdraw": ["trade.withdrawn"],
    "trade.decline": ["trade.declined"],
  };
  const authorityChecks = [
    ...CONTAINMENT_COMMAND_TYPES,
    ...new Set(WORLD_COMMAND_DEFINITIONS.map(({ type }) => type)),
  ].map((type) =>
    invariants.register({
      name: `resource.event-authority.${type}`,
      version: type === "object.retire" || type === "object.create" ? 2 : 1,
      commands: [type],
      check: ({ events }) => {
        const allowed =
          type in authority
            ? authority[type as ContainmentCommandType]
            : WORLD_COMMAND_AUTHORITY_EVENTS;
        const index = events.findIndex(
          (event, index) =>
            !allowed.includes(event.type) &&
            !(
              type !== "world.weather.set" &&
              !(type in authority) &&
              (isProcessCommandEvent(events, index) || isWorkEvent(events, index))
            ),
        );
        return index < 0 ? undefined : `events[${index}].type`;
      },
    }),
  );
  const results = [
    ...authorityChecks,
    preconditions.register({
      name: "boundary.state-matches-policy",
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => boundaryExchangeDisagreement(input.pack.pack.policy, state),
    }),
    ...["surface.zone", "surface.interaction", "surface.actor", "surface.reach"].map((name) =>
      registerPre(name, ({ state, payload, input, command }) => {
        if (command.type !== "surface.interact" && command.type !== "surface.repair")
          return undefined;
        const refused = surfaceRefusal(
          state,
          input.pack.pack.policy,
          command.type,
          payload as SurfaceInteractPayload | SurfaceRepairPayload,
          input.attribution.effectiveActorId,
        );
        return refused?.check === `${name}@1` ? refused.path : undefined;
      }),
    ),
    registerPre("physics.settlement", ({ state, payload, input, command }) => {
      if (command.type !== "object.move_within_space") return undefined;
      const move = payload as ContainmentPayload<"object.move_within_space">;
      if (
        !input.authorizedSpaceId ||
        !state.entities.some(
          (entity) =>
            entity.objectId === move.objectId && entity.spaceId === input.authorizedSpaceId,
        )
      )
        return "payload.objectId";
      const plan = planSettlement(state, move, input.attribution);
      return plan.ok ? undefined : plan.path;
    }),
    preconditions.register({
      name: "plots.state-matches-policy",
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => plotDisagreement(input.pack.pack.policy, state),
    }),
    ...[
      "plot.actor",
      "plot.holder",
      "plot.owner",
      "plot.permission",
      "plot.plot",
      "plot.quantity",
      "plot.reach",
      "plot.spent",
      "plot.fallow",
      "plot.occupied",
      "plot.seed",
      "plot.crop",
    ].map((name) =>
      registerPre(name, ({ state, payload, input, command }) => {
        const refused = plotRefusal(
          state,
          input.pack.pack.policy,
          command.type,
          payload,
          // A declared process's transfer is re-checked without an attribution: never an owner.
          (input.attribution as { effectiveActorId?: string } | undefined)?.effectiveActorId,
        );
        return refused?.check === `${name}@1` ? refused.path : undefined;
      }),
    ),
    ...[
      "water.source",
      "water.actor",
      "water.vessel",
      "water.reach",
      "water.empty",
      "water.full",
    ].map((name) =>
      registerPre(name, ({ state, payload, input, command }) => {
        const refused = waterRefusal(
          state,
          input.pack.pack.policy,
          command.type,
          payload,
          (input.attribution as { effectiveActorId?: string } | undefined)?.effectiveActorId,
        );
        return refused?.check === `${name}@1` ? refused.path : undefined;
      }),
    ),
    invariants.register({
      name: "plots.journaled",
      version: 1,
      readsPolicy: true,
      check: ({ initial, state, events }) => plotJournalDisagreement(initial, state, events),
    }),
    preconditions.register({
      name: "trades.state-matches-policy",
      version: 1,
      readsPolicy: true,
      check: ({ state, input }) => tradeDisagreement(input.pack.pack.policy, state),
    }),
    ...[
      "trade.actor",
      "trade.holder",
      "trade.offer",
      "trade.quantity",
      "trade.reach",
      "trade.trading",
    ].map((name) =>
      registerPre(name, ({ state, payload, input, command }) => {
        const refused = tradeRefusal(
          state,
          input.pack.pack.policy,
          command.type,
          payload,
          // A declared process's transfer is re-checked without an attribution.
          (input.attribution as { effectiveActorId?: string } | undefined)?.effectiveActorId,
        );
        return refused?.check === `${name}@1` ? refused.path : undefined;
      }),
    ),
    invariants.register({
      name: "trades.journaled",
      version: 1,
      readsPolicy: true,
      check: ({ initial, state, events }) => tradeJournalDisagreement(initial, state, events),
    }),
    registerPre("boundary.exchange", ({ state, payload, input, command }) =>
      command.type === "boundary.exchange"
        ? boundaryExchangeRefusal(
            state,
            input.pack.pack.policy,
            payload as BoundaryExchangePayload,
            input.attribution.effectiveActorId,
          )
        : undefined,
    ),
    invariants.register({
      name: "boundary.journaled-exchange",
      version: 1,
      readsPolicy: true,
      check: ({ initial, state, events, payload }) =>
        boundaryJournalDisagreement(initial, state, events, payload),
    }),
    invariants.register({
      name: "resource.closed-world",
      version: 1,
      readsPolicy: false,
      check: ({ events }) => {
        const index = events.findIndex(
          (event) =>
            event.type === "resource.offered" ||
            event.type === "resource.appeared" ||
            (event.type === "object.created" &&
              (event.payload.quantityAdded !== 0 ||
                (event.payload.object.resource?.quantity ?? 0) !== 0)),
        );
        return index < 0 ? undefined : `events[${index}].type`;
      },
    }),
    registerPre("resource.closed-world", ({ payload, command }) =>
      closedWorldRefusal({ type: command.type, payload }),
    ),
    // A consumption's named eater becomes the event's actor, which perceives it and may learn from
    // it, so a command attributed to an object of the world (an actor's own command) may name only
    // itself; one attributed to an authority outside the world (an operator, a scenario) may name any.
    registerPre("resource.consumer", ({ state, payload, input, command }) => {
      if (command.type !== "resource.consume") return undefined;
      const consumerId = (payload as ContainmentPayload<"resource.consume">).consumerId;
      const sender = input.attribution.effectiveActorId;
      return consumerId !== undefined &&
        consumerId !== sender &&
        state.entities.some((entity) => entity.objectId === sender)
        ? "payload.consumerId"
        : undefined;
    }),
    // One purchase id is one journal command ID, so the journal's command identity grants it once.
    registerPre("resource.purchase-identity", ({ payload, command }) =>
      (command.type === "purchase.grant" || command.type === "purchase.refund") &&
      command.commandId !==
        purchaseCommandId(
          command.type,
          (payload as ContainmentPayload<"purchase.grant">).purchaseId,
        )
        ? "commandId"
        : undefined,
    ),
    registerPre("containment.fixture-and-references", ({ state, payload, input, command }) => {
      if (input.continuation !== undefined) return "continuation";
      // A refund of a holder since retired removes nothing; it is still recorded.
      if (command.type === "purchase.refund") return undefined;
      if (command.type === "resource.transfer" || command.type === "object.give")
        return transferReferencePath(state, payload as ContainmentPayload<"resource.transfer">);
      const p = payload as Record<string, unknown>;
      if (command.type === "object.create") {
        const value = (payload as ContainmentPayload<"object.create">).object;
        if (state.entities.some((entity) => entity.objectId === value.objectId))
          return "payload.object.objectId";
        if (!input.pack.pack.archetypes.includes(value.archetypeId))
          return "payload.object.archetypeId";
        if (value.spatial.locationId !== undefined) return "payload.object.spatial.locationId";
        try {
          createWorldState({
            ...state,
            entities: [
              { ...value, ...value.spatial, objectId: value.objectId as ObjectId } as WorldEntity,
            ],
          });
        } catch {
          return "payload.object.spatial.pose";
        }
        if (value.containment?.containerId !== undefined) {
          const parent = state.entities.find(
            (entity) => entity.objectId === value.containment!.containerId,
          );
          if (parent === undefined || !active(parent) || parent.containment === undefined)
            return "payload.object.containment.containerId";
          if (parent.spaceId !== value.spatial.spaceId) return "payload.object.spatial.spaceId";
          if (children(state, parent.objectId).length >= parent.containment.capacity)
            return "payload.object.containment.containerId";
        }
        return undefined;
      }
      for (const key of [
        "objectId",
        "containerId",
        "fromContainerId",
        "toContainerId",
        "fromObjectId",
        "toObjectId",
      ]) {
        if (p[key] === undefined) continue;
        const entity = state.entities.find((candidate) => candidate.objectId === p[key]);
        if (entity === undefined || !active(entity)) return `payload.${key}`;
      }
      return undefined;
    }),
    registerPre("containment.operation", ({ state, payload, command }) => {
      const p = payload as Record<string, string>;
      const object = state.entities.find((entity) => entity.objectId === p.objectId);
      if (command.type === "object.retire" && !canRetire(state, object!)) return "payload.objectId";
      if (!command.type.startsWith("containment.")) return undefined;
      if (object!.containment === undefined) return "payload.objectId";
      const old = object!.containment.containerId;
      if (command.type === "containment.put" && old !== undefined) return "payload.objectId";
      if (command.type !== "containment.put" && old !== (p.containerId ?? p.fromContainerId))
        return command.type === "containment.remove"
          ? "payload.containerId"
          : "payload.fromContainerId";
      if (command.type === "containment.remove") return undefined;
      const key = command.type === "containment.put" ? "containerId" : "toContainerId";
      const destination = state.entities.find((entity) => entity.objectId === p[key])!;
      if (destination.containment === undefined) return `payload.${key}`;
      if (destination.spaceId !== object!.spaceId) return `payload.${key}`;
      if (children(state, destination.objectId).length >= destination.containment.capacity)
        return `payload.${key}`;
      let ancestor: WorldEntity | undefined = destination;
      const seen = new Set<string>();
      while (ancestor !== undefined) {
        if (ancestor.objectId === object!.objectId || seen.has(ancestor.objectId))
          return `payload.${key}`;
        seen.add(ancestor.objectId);
        ancestor = state.entities.find(
          (entity) => entity.objectId === ancestor!.containment?.containerId,
        );
      }
      return undefined;
    }),
    preconditions.register({
      name: "object.gift-accepted",
      version: 1,
      commands: ["object.give"],
      check: ({ input, payload, state }) => {
        const gift = payload as ContainmentPayload<"object.give">;
        const routes = input.pack.pack.policy.processes?.filter(
          ({ command }) =>
            command.payload.fromObjectId === gift.fromObjectId &&
            command.payload.toObjectId === gift.toObjectId &&
            command.payload.kind === gift.kind,
        );
        if (!routes?.length) return "payload.toObjectId";
        if (!routes.some(({ principalId }) => principalId === input.attribution.principalId))
          return "payload.fromObjectId";
        // No cross-space or container access is implied by a replenishment route.
        for (const key of ["fromObjectId", "toObjectId"] as const) {
          const holder = state.entities.find((entity) => entity.objectId === gift[key]);
          if (holder?.spaceId !== gift.spaceId || holder.containment?.containerId !== undefined)
            return `payload.${key}`;
        }
        return undefined;
      },
    }),
    registerPre("resource.available-and-bounded", ({ state, payload, command }) => {
      if (command.type === "purchase.grant") {
        const p = payload as ContainmentPayload<"purchase.grant">;
        const holder = state.entities.find((entity) => entity.objectId === p.objectId)!;
        if (holder.resource?.kind !== p.kind) return "payload.kind";
        return holder.resource.quantity > Number.MAX_SAFE_INTEGER - p.quantity
          ? "payload.quantity"
          : undefined;
      }
      if (command.type === "resource.transfer" || command.type === "object.give")
        return transferAvailablePath(state, payload as ContainmentPayload<"resource.transfer">);
      if (!command.type.startsWith("resource.")) return undefined;
      const p = payload as ContainmentPayload<"resource.transfer"> &
        ContainmentPayload<"resource.offer">;
      const source = state.entities.find(
        (entity) => entity.objectId === (p.objectId ?? p.fromObjectId),
      )!;
      if (source.resource?.kind !== p.kind) return "payload.kind";
      if (command.type !== "resource.offer" && source.resource.quantity < p.quantity)
        return "payload.quantity";
      if (
        command.type === "resource.offer" &&
        source.resource.quantity > Number.MAX_SAFE_INTEGER - p.quantity
      )
        return "payload.quantity";
      return undefined;
    }),
    registerPre("resource.perishable-single-batch", ({ state, payload, command, input }) => {
      if (command.type === "world.resource.seed")
        return transferBatchPath(state, {
          schemaVersion: 1,
          ...authoredSeedTransfer(state, payload, input.pack.pack.policy.previewSeedStock),
        });
      if (command.type === "resource.transfer" || command.type === "object.give")
        return transferBatchPath(state, payload as ContainmentPayload<"resource.transfer">);
      if (
        command.type !== "resource.offer" &&
        command.type !== "resource.transfer" &&
        command.type !== "purchase.grant"
      )
        return undefined;
      const p = payload as { objectId?: string; toObjectId?: string };
      const offer = command.type === "resource.offer" || command.type === "purchase.grant";
      const id = offer ? p.objectId : p.toObjectId;
      if (state.ecology?.perishables.some((entry) => entry.objectId === id) !== true)
        return undefined;
      const holder = state.entities.find((entity) => entity.objectId === id);
      return (holder?.resource?.quantity ?? 0) > 0
        ? offer
          ? "payload.objectId"
          : "payload.toObjectId"
        : undefined;
    }),
    invariants.register({
      name: "containment.structure",
      version: 1,
      readsPolicy: false,
      check: ({ state }) => {
        const byId = entitiesById(state.entities);
        const sound = new Set<WorldEntity>();
        const childCounts = new Map<string, number>();
        for (const entity of state.entities) {
          const parentId = entity.containment?.containerId;
          if (parentId !== undefined)
            childCounts.set(parentId, (childCounts.get(parentId) ?? 0) + 1);
        }
        for (const [index, entity] of state.entities.entries()) {
          const path = `state.entities[${index}]`;
          if (typeof entity.spaceId !== "string" || entity.spaceId.length === 0)
            return `${path}.spaceId`;
          const containment = entity.containment;
          if (containment === undefined) continue;
          if (!Number.isSafeInteger(containment.capacity) || containment.capacity < 1)
            return `${path}.containment.capacity`;
          if ((childCounts.get(entity.objectId) ?? 0) > containment.capacity)
            return `${path}.containment.capacity`;
          // A chain already found sound ends the walk, so each entity is walked once overall.
          let ancestor: WorldEntity | undefined = entity;
          const seen = new Set<string>();
          const chain: WorldEntity[] = [];
          while (ancestor?.containment?.containerId !== undefined && !sound.has(ancestor)) {
            if (seen.has(ancestor.objectId)) return `${path}.containment.containerId`;
            seen.add(ancestor.objectId);
            chain.push(ancestor);
            const parent: WorldEntity | undefined = byId.get(ancestor.containment.containerId);
            if (parent?.containment === undefined || !active(parent))
              return `${path}.containment.containerId`;
            if (parent.spaceId !== entity.spaceId) return `${path}.spaceId`;
            ancestor = parent;
          }
          for (const link of chain) sound.add(link);
        }
        return undefined;
      },
    }),
    invariants.register({
      name: "object.immutable-scope",
      version: 1,
      readsPolicy: false,
      check: ({ initial, state }) => {
        for (const key of ["tenantId", "worldId", "timelineId", "partitionId"] as const)
          if (initial[key] !== state[key]) return `state.${key}`;
        if (removedEntityDisagreement(initial, state)) return "state.entities";
        // Entity scope is inherited exclusively from its immutable partition envelope.
        for (const entity of state.entities)
          for (const key of ["tenantId", "worldId", "timelineId", "partitionId"])
            if (Object.hasOwn(entity, key)) return `${entityPath(state, entity)}.${key}`;
        return undefined;
      },
    }),
    invariants.register({
      name: "object.lifecycle",
      version: 1,
      readsPolicy: false,
      check: ({ initial, state }) => {
        const initialById = entitiesById(initial.entities);
        const activeParents = new Set<string>();
        for (const entity of state.entities) {
          const parentId = entity.containment?.containerId;
          if (parentId !== undefined && active(entity)) activeParents.add(parentId);
        }
        for (const [index, entity] of state.entities.entries()) {
          const path = `state.entities[${index}]`;
          const before = initialById.get(entity.objectId);
          if (
            before !== undefined &&
            !active(before) &&
            canonicalSerialize(before) !== canonicalSerialize(entity)
          )
            return path;
          if (!active(entity) && activeParents.has(entity.objectId))
            return `${path}.lifecycle.status`;
          if (
            !active(entity) &&
            (entity.resource?.quantity ?? 0) !== 0 &&
            before?.lifecycle?.status !== entity.lifecycle?.status
          )
            return `${path}.resource.quantity`;
        }
        return undefined;
      },
    }),
    invariants.register({
      name: RESOURCE_CONSERVATION_INVARIANT,
      version: RESOURCE_CONSERVATION_VERSION,
      readsPolicy: false,
      check: ({ initial, state, events }) => {
        const changes = emptyResourceQuantityChanges();
        addResourceQuantityChanges(changes, events);
        return checkResourceQuantityConservation(initial, state, changes);
      },
    }),
  ];
  return results.find((result) => !result.ok) ?? { ok: true };
}
