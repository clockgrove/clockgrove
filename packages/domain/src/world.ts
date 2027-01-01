import { canonicalSerialize } from "./components/registry/index.js";
// package-export: *

import type {
  AttributionEnvelope,
  BeliefRelation,
  DeedClaim,
  DeedKind,
  ObjectId,
  PartitionId,
  PlanClaim,
  PolicyVersionSet,
  SimTimeMs,
  SpaceId,
  TenantId,
  TimelineId,
  VoiceMode,
  WorldId,
} from "@clockgrove/contracts";
import { decodeAttributionEnvelope } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";
import { afterPour, withoutSpent, withResourceQuantity } from "./amounts.js";
import {
  applyBeliefAct,
  type BeliefActEventData,
  beliefActDisagreement,
  isBeliefAct,
} from "./belief-acts.js";
import {
  type AuthoredComponentChange,
  type AuthoredComponentIds,
  applyAuthoredComponent,
  sameComponentIdentities,
  validateComponentIdentities,
} from "./changesets/component.js";
import { type AuthoredSpaceChange, applyAuthoredSpace } from "./changesets/physical.js";
import { type AuthoredMove, applyAuthoredMove } from "./changesets/placement.js";
import { type AuthoredPortal, applyPortalComponent } from "./changesets/portal.js";
import type { AuthoredRuleChange } from "./changesets/rule.js";
import { withoutExchangesOf } from "./characters.js";
import { applyCommonsFact, type CommonsFact, closeCommonsProposals } from "./commons.js";
import {
  type ContainmentState,
  containmentSchema,
  conversationModeSchema,
  type LifecycleState as LifecycleComponentState,
  lifecycleSchema,
  needsSchema,
  type PersonalityState,
  type PhysicsState,
  type PortalState,
  personalitySchema,
  physicsSchema,
  type ResourceState,
  resourceSchema,
} from "./components/catalog/index.js";
import { settleHandover, validateDeliveriesAt } from "./deliveries.js";
import { settleArrivals } from "./ecology/ecology.js";
import {
  changesFrom,
  type EntityChange,
  type EntityChanges,
  entitiesNaming,
  entityIndex,
  findEntity,
  indexChanged,
  indexEntities,
  orderedAround,
  regionalEntities,
  withEntities,
} from "./entity-list.js";
import type { ContainmentEventData } from "./events/containment-events.js";
import type { MovementEventData } from "./events/movement-events.js";
import type { PortalEventData } from "./events/portal-events.js";
import { worldEventVersion } from "./events/world-events.js";
import { bracesAfter } from "./fastenings.js";
import { type Attempt, note, together } from "./faults.js";
import { footprintsAfter } from "./footprints.js";
import { remainingGifts } from "./gifts.js";
import { type HarmChange, replayHarm } from "./harm.js";
import { remainingHolds } from "./holding-for.js";
import { isIntrinsicAction } from "./intrinsic-action.js";
import { type Elsewhere, NOTHING_ELSEWHERE } from "./lifecycle/lifecycle.js";
import { isSealedLifecycleLineage, sealLifecycleLineage } from "./lifecycle/sealed-lineage.js";
import { validateOrdersAt } from "./orders.js";
import { recordColdCrossings, withoutLiftsOf } from "./people.js";
import { validatePromisesAt } from "./promises.js";
import type { PurchaseEventData } from "./purchase.js";
import type { RandomDrawMetadata } from "./random.js";
import type { SectionEventData, SectionReducer } from "./section.js";
import {
  POLICY_CHECKS,
  POLICY_FIELDS,
  PRIVATE_STATE_FIELDS,
  SECTION_REDUCERS,
  STATE_FIELDS,
  THING_FIELDS,
} from "./section-list.js";
import { isStructuralContact } from "./sections/damage.js";
import { lifecycleDeath } from "./sections/lifecycle.js";
import { liftsAfter } from "./sections/people.js";
import { isResidentContact } from "./sections/residentRounds.js";
import { validateResourcePerception } from "./sections/resources.js";
import { wellbeingAfterMovement } from "./sections/wellbeing.js";
import { type AnchorGraph, parseAnchorGraph } from "./spatial/anchors.js";
import { validateSemanticHierarchy } from "./spatial/hierarchy.js";
import type { MovementRecord } from "./spatial/movement.js";
import { fixed } from "./spatial/parse.js";
import { reducePortalEvent, validatePortal, validatePortals } from "./spatial/portal.js";
import {
  reduceMovementEvent,
  sameCoordinates,
  validateEntityMovement,
  validateSpatialCollections,
} from "./spatial/reduce.js";
import { parseSpatialRegion, type SpatialRegion } from "./spatial/region.js";
import { reduceSettlement, type SettlementEventData } from "./spatial/settlement.js";
import {
  type FixedPoint,
  type SemanticPose,
  type SpatialFrame,
  validateSpatialBinding,
  validateSpatialFrame,
} from "./spatial.js";
import {
  compareNames,
  countRecords,
  isOwnedFrozen,
  ownedFrozenValues,
  requireBasisPoints,
  requireEntity,
  requireName,
  requireShelter,
  requireTime,
  requireVersion,
  uniqueNames,
  validateOwnedPart,
  withEcology,
} from "./state-checks.js";
import {
  reduceSurfaceRainSettlement,
  reduceSurfaceTraffic,
  type SurfaceRainSettlement,
} from "./surface.js";
import { type UtilityEventData } from "./utility/utility.js";
import { applyVitals, type Holder, type PlayerVitals } from "./visitor-body.js";

/** First physical-behavior capability; this is not the complete World Pack manifest. */
export interface WorldBehaviorPack {
  readonly schemaVersion: 1;
  readonly packId: string;
  readonly packVersion: string;
  readonly contentHash: string;
  readonly archetypes: readonly string[];
  readonly policy: WorldBehaviorPolicy;
}

/** Need/exposure values and policy weights use integer basis points (0..10,000). */
export interface WorldBehaviorPolicy {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly decisionIntervalMs: bigint;
  readonly hungerPerInterval?: number;
  readonly wetnessPerInterval?: number;
  readonly dryingPerInterval?: number;
}

export interface RoutineAction {
  readonly kind: string;
  /** Public description supplied by the pack for a habit or an act of work. */
  readonly words?: string;
  readonly habit?: true;
  readonly workAct?: string;
  readonly targetObjectId?: ObjectId;
  /** Exactly with a belief act: the thing it is done to. The target is the place. */
  readonly thingId?: ObjectId;
  /** Exactly with a belief act: the belief revision that led to it. */
  readonly beliefRef?: string;
}

export interface WorldEntity {
  readonly authoredComponentIds?: AuthoredComponentIds;
  readonly objectId: ObjectId;
  readonly spaceId: SpaceId;
  /** Includes the pinned archetype version, such as reference.actor@1. */
  readonly archetypeId: string;
  readonly pose: SemanticPose;
  /** Inclusive walking exclusion distance around this active object's pose. */
  readonly blockingRadius?: FixedPoint;
  readonly containment?: ContainmentState;
  readonly resource?: ResourceState;
  readonly lifecycle?: LifecycleComponentState;
  readonly actor?: WorldNeeds;
  readonly personality?: PersonalityState;
  readonly physics?: PhysicsState;
  /** This object is a shelter; `coverRadius` (fixed point) extends it from its own coordinates to everything within that distance. */
  readonly shelter?: Readonly<{ rainProtection: number; coverRadius?: bigint }>;
  /** Protection this object carries itself (a coat); it never makes the object a shelter. */
  readonly weatherProtection?: Readonly<{ rainProtection: number }>;
  /** Current physical location; choosing a target never changes this field or the pose. */
  readonly locationId?: ObjectId;
  readonly selectedAction?: RoutineAction;
  /** Current route and crossings, cleared when settlement changes the pose. */
  readonly movement?: MovementRecord;
  /** A prior route may establish only that entry occurred by its start, not the exact time. */
  readonly settledDwells?: readonly Readonly<{
    regionId: string;
    time: bigint;
    inherited: boolean;
  }>[];
  /** Present only on an object carrying the Portal component. */
  readonly portal?: PortalState;
  /**
   * The voice it answers Talk in, from the Conversation mode component
   * (`clockgrove.conversation-mode`). Absent: the entity is not talkable.
   */
  readonly conversationMode?: VoiceMode;
  readonly scriptedConversationLines?: readonly string[];
}

export interface ResidentNeed {
  readonly name: string;
  readonly value: number;
  readonly remainder: bigint;
  readonly perInterval: number;
  readonly urgent?: number | undefined;
  readonly harm?: number | undefined;
  readonly weight?: number | undefined;
  readonly relief?: "food" | "water" | "rest" | "shelter" | undefined;
  readonly reliefPerUnit?: number | undefined;
  readonly rain?: boolean | undefined;
  readonly dryingPerInterval?: number | undefined;
}
export interface WorldNeeds {
  readonly integratedAt: SimTimeMs;
  readonly meters: readonly ResidentNeed[];
}
export interface PhysicalNeeds {
  readonly hunger: number;
  readonly wetness: number;
  readonly integratedAt: SimTimeMs;
  readonly hungerRemainder: bigint;
  readonly wetnessRemainder: bigint;
}

export interface WorldState {
  readonly schemaVersion: 1;
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly partitionId: PartitionId;
  readonly revision: bigint;
  readonly simulationTime: SimTimeMs;
  readonly weather: Readonly<{ rainIntensity: number }>;
  readonly spatialFrames: readonly SpatialFrame[];
  /** Optional so states without spatial regions keep their canonical encoding unchanged. */
  readonly spatialRegions?: readonly SpatialRegion[];
  readonly anchorGraphs?: readonly AnchorGraph[];
  readonly entities: readonly WorldEntity[];
}

export interface RoutineCandidate {
  readonly action: RoutineAction;
  readonly features: Readonly<Record<string, bigint>>;
  readonly score: bigint;
  readonly excludedReason?: string;
}

/** Structured Why data captured when choosing, before any future explanatory rendering. */
export interface DecisionTrace {
  readonly schemaVersion: 1;
  readonly objectId: ObjectId;
  readonly inputRevision: bigint;
  readonly simulationTime: SimTimeMs;
  readonly policyVersion: string;
  readonly selectionTier: "reflex" | "utility" | "policy";
  readonly candidates: readonly RoutineCandidate[];
  readonly selectedAction: RoutineAction;
  readonly perceptionRefs: readonly string[];
  readonly beliefRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly randomDraws: readonly RandomDrawMetadata[];
  readonly outcomeLinks: readonly string[];
}

export interface WorldEventScope {
  readonly handedBy?: Holder;
  readonly onRound?: true;
  readonly waterHarm?: { readonly changes: readonly HarmChange[]; readonly criticalHealth: number };
  readonly playerVitals?: readonly PlayerVitals[];
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly partitionId: PartitionId;
  readonly simulationTime: SimTimeMs;
  readonly attribution: AttributionEnvelope;
  readonly policyVersions: PolicyVersionSet;
}

type RoutineSelectedData = Readonly<{
  type: "routine.selected";
  payload: Readonly<{
    objectId: ObjectId;
    action: RoutineAction;
    errand?: WorldEntity["errand"] | null;
    workSites?: WorldEntity["workSites"];
  }>;
}>;

/**
 * Intersects the existing kernel SemanticEventDraft; journal sequence assignment is external.
 * `schemaVersion` is the event type's current version (`WORLD_EVENT_DEFINITIONS`).
 */
export type WorldEvent = CoreWorldEvent | SectionWorldEvent;

/** The events of a world's sections ([sections](../docs/sections.md)). */
type SectionWorldEvent = WorldEventScope & Readonly<{ schemaVersion: 1 }> & SectionEventData;

/** The events of what every world has. */
export type CoreWorldEvent = WorldEventScope &
  (
    | (Readonly<{ schemaVersion: 1 }> &
        (
          | Readonly<{ type: "component.authored"; payload: AuthoredComponentChange }>
          | Readonly<{ type: "rule.authored"; payload: AuthoredRuleChange }>
          | Readonly<{ type: "portal.authored"; payload: AuthoredPortal }>
          | Readonly<{ type: "entity.retyped"; payload: { object: WorldEntity } }>
          | Readonly<{ type: "entity.relocated"; payload: AuthoredMove }>
          | Readonly<{ type: "space.authored"; payload: AuthoredSpaceChange }>
          | Readonly<{
              type: "weather.changed";
              payload: Readonly<{
                rainIntensity: number;
                /** Rain-driven surfaces settled as the rain changes; present only when non-empty. */
                surfaces?: readonly SurfaceRainSettlement[];
              }>;
            }>
          | Readonly<{
              type: "needs.changed";
              payload: Readonly<{ objectId: ObjectId }> & WorldNeeds;
            }>
          | Readonly<{
              type: "time.advanced";
              payload: {
                readonly ballots?: readonly Extract<CommonsFact, { action: "vote" | "propose" }>[];
              };
            }>
          | Readonly<{
              type: "social.told";
              payload: Readonly<{
                recipientId: string;
                subjectId: string;
                relation: BeliefRelation | DeedKind | "plan";
                /** What the speaker says of the deed `subjectId`, for a kind of deed. */
                deed?: DeedClaim;
                plan?: PlanClaim;
                /** Exactly with `is-at`: where the subject is said to be. */
                placeId?: string;
              }>;
            }>
          | Readonly<{
              type: "social.taught";
              payload: Readonly<{
                recipientId: string;
                subjectId: string;
                relation: BeliefRelation;
                placeId?: string;
                topic: string;
                learningGoal: string;
                evidence: readonly string[];
              }>;
            }>
          | Readonly<{
              type: "social.demonstrated";
              payload: Readonly<{
                recipientId: string;
                objectId: string;
                kind: string;
                consumptionKernelEventId: string;
              }>;
            }>
          | Readonly<{
              type: "social.lead-offered";
              payload: Readonly<{
                recipientId: string;
                destinationId: string;
                invitationId: string;
                movementId: string;
              }>;
            }>
          | Readonly<{
              type: "social.lead-followed";
              payload: Readonly<{ guideId: string; invitationId: string; movementId: string }>;
            }>
          | Readonly<{ type: "social.waited"; payload: Readonly<Record<string, never>> }>
          | Readonly<{
              type: "social.refused";
              payload: Readonly<{ guideId: string; invitationId: string; reason: string }>;
            }>
          | PurchaseEventData
          | SettlementEventData
          | ContainmentEventData
          | MovementEventData
          | PortalEventData
          | UtilityEventData
          | BeliefActEventData
        ))
    | (Readonly<{ schemaVersion: 2 }> & RoutineSelectedData)
  );

export { checkedStateRecords, shelterMatches } from "./state-checks.js";

/** Every field a policy may carry beside its sections'; anything else is refused before it can be hashed. */
const CORE_POLICY_FIELDS = [
  "schemaVersion",
  "version",
  "decisionIntervalMs",
  "hungerPerInterval",
  "wetnessPerInterval",
  "dryingPerInterval",
] as const satisfies readonly (keyof WorldBehaviorPolicy)[];
const POLICY_FIELD_NAMES: ReadonlySet<string> = new Set<string>([
  ...CORE_POLICY_FIELDS,
  ...POLICY_FIELDS.map(([key]) => key),
]);
export type CorePolicyField = (typeof CORE_POLICY_FIELDS)[number];
/** The fields every state has, or its space. A section's file declares any other. */
export type CoreStateField =
  | "schemaVersion"
  | "tenantId"
  | "worldId"
  | "timelineId"
  | "partitionId"
  | "revision"
  | "simulationTime"
  | "weather"
  | "spatialFrames"
  | "spatialRegions"
  | "anchorGraphs"
  | "entities";
/** The fields of a thing itself and of its core components. A section's file declares any other. */
export type CoreThingField =
  | "authoredComponentIds"
  | "objectId"
  | "spaceId"
  | "archetypeId"
  | "pose"
  | "blockingRadius"
  | "containment"
  | "resource"
  | "lifecycle"
  | "actor"
  | "personality"
  | "physics"
  | "shelter"
  | "weatherProtection"
  | "locationId"
  | "selectedAction"
  | "movement"
  | "settledDwells"
  | "portal"
  | "conversationMode"
  | "scriptedConversationLines";

/** Pin the same validated perception inputs for installed worlds and simulator decisions. */
export function withResourcePerception(
  behavior: WorldBehaviorPolicy,
  declaration: unknown,
): WorldBehaviorPolicy {
  if (Object.hasOwn(behavior, "resourcePerception"))
    throw new DomainValidationError("policy.resourcePerception", "derived from perception policy");
  if (
    typeof declaration !== "object" ||
    declaration === null ||
    !("resourceModalities" in declaration)
  )
    return behavior;
  const { actors, resourceModalities, policy } = declaration as Record<string, unknown>;
  const resourcePerception = { actors, modalities: resourceModalities, policy };
  validateResourcePerception(resourcePerception);
  return { ...behavior, resourcePerception };
}

export function validateWorldBehaviorPack(pack: WorldBehaviorPack): void {
  together<void>((attempt) => checkBehaviorPack(pack, attempt));
}

function checkBehaviorPack(pack: WorldBehaviorPack, attempt: Attempt): void {
  attempt(() => requireVersion(pack.schemaVersion, "pack.schemaVersion"));
  attempt(() => requireName(pack.packId, "pack.packId"));
  attempt(() => requireName(pack.packVersion, "pack.packVersion"));
  const bad = (path: string, message: string) =>
    note(attempt, new DomainValidationError(path, message));
  if (!/^[a-f0-9]{64}$/u.test(pack.contentHash))
    bad("pack.contentHash", "must be a lowercase SHA-256 digest");
  if (pack.archetypes.length === 0)
    bad("pack.archetypes", "must declare at least one pinned archetype");
  attempt(() => uniqueNames(pack.archetypes, "pack.archetypes"));
  const policy = pack.policy;
  for (const key of Object.keys(policy).sort())
    if (!POLICY_FIELD_NAMES.has(key)) bad(`policy.${key}`, "unknown policy section");
  attempt(() => requireVersion(policy.schemaVersion, "policy.schemaVersion"));
  attempt(() => requireName(policy.version, "policy.version"));
  attempt(() => requireTime(policy.decisionIntervalMs, "policy.decisionIntervalMs"));
  if (policy.decisionIntervalMs === 0n) bad("policy.decisionIntervalMs", "must be positive");
  for (const key of ["hungerPerInterval", "wetnessPerInterval", "dryingPerInterval"] as const)
    if (policy[key] !== undefined) attempt(() => requireBasisPoints(policy[key]!, `policy.${key}`));
  const unread = new Set<string>();
  for (const check of POLICY_CHECKS) attempt(() => check(policy, pack, unread));
}

/**
 * The physical world state: everything but the actors' private cognition (`scriptedCognition`, class
 * `private_cognition`). State hashes cover this view, so a reader that cannot read private cognition
 * still reproduces them by replay (issue 483, Wave 6 §2 amendment).
 */
export function physicalWorldState(state: WorldState): WorldState {
  if (!PRIVATE_STATE_FIELDS.some((key) => Object.hasOwn(state, key))) return state;
  const physical: Partial<Record<string, unknown>> = { ...state };
  for (const key of PRIVATE_STATE_FIELDS) delete physical[key];
  return physical as unknown as WorldState;
}

const validatedOwnedStates = new WeakSet<WorldState>();
const canonicalOwnedStates = new WeakSet<WorldState>();
const canonicalFrames = new WeakSet<object>();
const canonicalRegions = new WeakSet<object>();
const canonicalGraphs = new WeakSet<object>();
const validatedFrames = new WeakSet<object>();
const validatedSpatial = new WeakMap<
  object,
  { readonly regions: WorldState["spatialRegions"]; readonly graphs: WorldState["anchorGraphs"] }
>();

function ownCanonicalCollection<K extends "spatialFrames" | "spatialRegions" | "anchorGraphs">(
  state: WorldState,
  key: K,
  known: WeakSet<object>,
): WorldState[K] | undefined {
  const value = Object.getOwnPropertyDescriptor(state, key)?.value;
  return value !== undefined && known.has(value) ? value : undefined;
}

export function validateWorldState(state: WorldState): void {
  if (validatedOwnedStates.has(state)) return;
  requireVersion(state.schemaVersion, "state.schemaVersion");
  for (const key of ["tenantId", "worldId", "timelineId", "partitionId"] as const) {
    requireName(state[key], `state.${key}`);
  }
  if (typeof state.revision !== "bigint" || state.revision < 0n) {
    throw new DomainValidationError("state.revision", "must be a nonnegative bigint");
  }
  requireTime(state.simulationTime, "state.simulationTime");
  requireBasisPoints(state.weather.rainIntensity, "state.weather.rainIntensity");
  for (const [key, field] of STATE_FIELDS) if (Object.hasOwn(state, key)) field.check(state);
  uniqueNames(
    state.spatialFrames.map((frame) => frame.frameId),
    "state.spatialFrames",
  );
  uniqueNames(
    state.entities.map((entity) => entity.objectId),
    "state.entities",
  );
  validateComponentIdentities(state);
  const framesValue = state.spatialFrames;
  const regionsValue = state.spatialRegions;
  const graphsValue = state.anchorGraphs;
  const ownedFrames = framesValue !== undefined && ownedFrozenValues.has(framesValue);
  if (!ownedFrames || !validatedFrames.has(framesValue)) {
    for (const frame of framesValue) {
      if (
        (frame.dimensions !== 2 && frame.dimensions !== 3) ||
        frame.gravity.kind !== "constant-vector"
      ) {
        throw new DomainValidationError(
          "spatialFrame",
          "must declare supported dimensions and constant-vector gravity",
        );
      }
      validateSpatialFrame(frame);
      for (const coordinate of [
        ...frame.origin,
        ...frame.gravity.vector,
        ...(frame.parentTransform?.translation ?? []),
        ...(frame.parentTransform?.basis.flat() ?? []),
      ]) {
        if (typeof coordinate !== "bigint") {
          throw new DomainValidationError(
            "spatialFrame.coordinates",
            "must use bigint fixed point",
          );
        }
      }
      if (
        frame.parentFrameId !== undefined &&
        !framesValue.some((candidate) => candidate.frameId === frame.parentFrameId)
      ) {
        throw new DomainValidationError(
          "spatialFrame.parentFrameId",
          "does not reference a declared frame",
        );
      }
      let ancestor = frame;
      const ancestors = new Set<string>();
      while (ancestor.parentFrameId !== undefined) {
        if (ancestors.has(ancestor.frameId)) {
          throw new DomainValidationError(
            "spatialFrame.parentFrameId",
            "parent frames must be acyclic",
          );
        }
        ancestors.add(ancestor.frameId);
        const parent = framesValue.find(
          (candidate) => candidate.frameId === ancestor.parentFrameId,
        );
        if (parent === undefined) {
          throw new DomainValidationError(
            "spatialFrame.parentFrameId",
            "does not reference a declared frame",
          );
        }
        ancestor = parent;
      }
    }
    if (ownedFrames) validatedFrames.add(framesValue);
  }
  const ownedSpatial =
    ownedFrames &&
    (regionsValue === undefined || ownedFrozenValues.has(regionsValue)) &&
    (graphsValue === undefined || ownedFrozenValues.has(graphsValue));
  const spatial = ownedSpatial ? validatedSpatial.get(framesValue) : undefined;
  if (spatial === undefined || spatial.regions !== regionsValue || spatial.graphs !== graphsValue) {
    // Cache only the exact collections validated, including when the caller supplies a Proxy.
    validateSpatialCollections({
      spatialFrames: framesValue,
      ...(regionsValue === undefined ? {} : { spatialRegions: regionsValue }),
      ...(graphsValue === undefined ? {} : { anchorGraphs: graphsValue }),
    });
    if (ownedSpatial)
      validatedSpatial.set(framesValue, {
        regions: regionsValue,
        graphs: graphsValue,
      });
  }
  validateSemanticHierarchy(state);
  for (const [entityIndex, entity] of state.entities.entries())
    validateEntity(state, entity, entityIndex);
  validatePortals(state);
  if (ownedFrozenValues.has(state)) validatedOwnedStates.add(state);
}

function validateEntity(state: WorldState, entity: WorldEntity, entityIndex: number): void {
  countRecords(1);
  const knownFrame = validatedEntities.get(entity);
  const known =
    knownFrame !== undefined &&
    knownFrame ===
      state.spatialFrames.find((candidate) => candidate.frameId === entity.pose.frameId);
  const frame = known ? knownFrame : validateEntityShape(state, entity);
  if (entity.actor !== undefined && entity.actor.integratedAt > state.simulationTime)
    throw new DomainValidationError(
      "entity.actor.integratedAt",
      "must not exceed the state simulation time",
    );
  if (!known) {
    validateEntityProtection(entity);
    if (ownedFrozenValues.has(entity) && ownedFrozenValues.has(frame))
      validatedEntities.set(entity, frame);
  }
  if (entity.locationId !== undefined) requireShelter(state, entity, entity.locationId);
  if (entity.selectedAction !== undefined) validateAction(state, entity, entity.selectedAction);
  validateEntityMovement(state, entity, `state.entities[${entityIndex}]`, isOwnedFrozen);
}

// Owned entities whose state-independent checks passed, keyed to the owned frame they were bound to.
const validatedEntities = new WeakMap<WorldEntity, SpatialFrame>();

function validateEntityShape(state: WorldState, entity: WorldEntity): SpatialFrame {
  if (entity.containment !== undefined)
    validateOwnedPart(entity.containment, containmentSchema.parse);
  if (entity.resource !== undefined) validateOwnedPart(entity.resource, resourceSchema.parse);
  if (entity.lifecycle !== undefined) validateOwnedPart(entity.lifecycle, lifecycleSchema.parse);
  requireName(entity.spaceId, "entity.spaceId");
  requireName(entity.archetypeId, "entity.archetypeId");
  const frame = state.spatialFrames.find((candidate) => candidate.frameId === entity.pose.frameId);
  if (frame === undefined) {
    throw new DomainValidationError("entity.pose.frameId", "does not reference a declared frame");
  }
  validateSpatialBinding(frame, { identity: { objectId: entity.objectId }, pose: entity.pose });
  if (entity.blockingRadius !== undefined)
    fixed(entity.blockingRadius, "entity.blockingRadius", 0n);
  if (entity.pose.coordinates.some((coordinate) => typeof coordinate !== "bigint")) {
    throw new DomainValidationError("entity.pose.coordinates", "must use bigint fixed point");
  }
  if (entity.personality !== undefined)
    validateOwnedPart(entity.personality, personalitySchema.parse);
  if (entity.physics !== undefined) validateOwnedPart(entity.physics, physicsSchema.parse);
  if (entity.scriptedConversationLines !== undefined)
    conversationModeSchema.parse({
      mode: entity.conversationMode,
      scriptedLines: entity.scriptedConversationLines,
    });
  if (entity.actor !== undefined) {
    validateOwnedPart(entity.actor, needsSchema.parse);
  }
  for (const [key, field] of THING_FIELDS) if (entity[key] !== undefined) field.check(entity);
  return frame;
}

function validateEntityProtection(entity: WorldEntity): void {
  if (entity.shelter !== undefined)
    requireBasisPoints(entity.shelter.rainProtection, "entity.shelter.rainProtection");
  if (entity.shelter?.coverRadius !== undefined && entity.shelter.coverRadius < 0n)
    throw new DomainValidationError(
      "entity.shelter.coverRadius",
      "must be a nonnegative fixed-point distance",
    );
  if (entity.weatherProtection !== undefined)
    requireBasisPoints(
      entity.weatherProtection.rainProtection,
      "entity.weatherProtection.rainProtection",
    );
}

/** Copies and canonicalizes owned collections without mutating or freezing the caller's input. */
export function createWorldState(state: WorldState): WorldState {
  if (canonicalOwnedStates.has(state) && validatedOwnedStates.has(state)) {
    const created = Object.freeze({ ...state });
    ownedFrozenValues.add(created);
    validatedOwnedStates.add(created);
    canonicalOwnedStates.add(created);
    return created;
  }
  // Capture caller getters and proxies once before validation and canonicalization share the data.
  state = frozenCopy(state);
  validateWorldState(state);
  const canonical: WorldState = {
    ...state,
    spatialFrames:
      ownCanonicalCollection(state, "spatialFrames", canonicalFrames) ??
      [...state.spatialFrames].sort((left, right) => compareNames(left.frameId, right.frameId)),
    ...(state.spatialRegions === undefined
      ? {}
      : {
          spatialRegions:
            ownCanonicalCollection(state, "spatialRegions", canonicalRegions) ??
            state.spatialRegions
              .map((region) => parseSpatialRegion(region))
              .sort((left, right) => compareNames(left.regionId, right.regionId)),
        }),
    ...(state.anchorGraphs === undefined
      ? {}
      : {
          anchorGraphs:
            ownCanonicalCollection(state, "anchorGraphs", canonicalGraphs) ??
            state.anchorGraphs
              .map((graph) => parseAnchorGraph(graph))
              .sort((left, right) => compareNames(left.graphId, right.graphId)),
        }),
    entities:
      ownedSortedEntities(state.entities) ??
      [...state.entities].sort((left, right) => compareNames(left.objectId, right.objectId)),
  };
  // When canonicalization kept every validated owned part, the validated state is the result.
  const unchanged = ownedFrozenValues.has(state) && sameParts(state, canonical);
  const created = unchanged ? Object.freeze(canonical) : frozenCopy(canonical);
  if (unchanged) {
    ownedFrozenValues.add(created);
    validatedOwnedStates.add(created);
  }
  sealLifecycleLineage(created.lifecycle?.lineage);
  canonicalOwnedStates.add(created);
  indexEntities(created.entities);
  if (ownedFrozenValues.has(created.spatialFrames)) canonicalFrames.add(created.spatialFrames);
  if (created.spatialRegions !== undefined && ownedFrozenValues.has(created.spatialRegions))
    canonicalRegions.add(created.spatialRegions);
  if (created.anchorGraphs !== undefined && ownedFrozenValues.has(created.anchorGraphs))
    canonicalGraphs.add(created.anchorGraphs);
  return created;
}

/** What another thing's own check reads of a shelter or a target (`requireShelter`, `validateAction`). */
const namedSame = (left: WorldEntity, right: WorldEntity): boolean =>
  left.spaceId === right.spaceId &&
  left.pose.frameId === right.pose.frameId &&
  left.pose.frameVersion === right.pose.frameVersion &&
  (left.shelter === undefined) === (right.shelter === undefined) &&
  (left.actor === undefined) === (right.actor === undefined) &&
  left.resource?.kind === right.resource?.kind;

/**
 * Checks the things that changed, their order beside their neighbours, and those that name a thing
 * changed in a way they rely on, which the list's references say.
 */
function validateChangedEntities(
  before: WorldState,
  next: WorldState,
  changes: EntityChanges,
): void {
  const regionsChanged = before.spatialRegions !== next.spatialRegions;
  if (changes.size === 0 && !regionsChanged) return;
  indexChanged(before.entities, next.entities, changes);
  const changed = new Set<string>();
  const rebuilt = new Set<WorldEntity>();
  const removed = new Set<string>();
  for (const [id, { before: prior, after }] of changes) {
    if (after !== undefined) {
      if (after.objectId !== id || !orderedAround(next.entities, id))
        throw new DomainValidationError("state.entities", "names must be unique");
      if (prior === undefined) requireName(id, "state.entities");
      changed.add(id);
      if (!sameComponentIdentities(prior, after)) rebuilt.add(after);
    } else if (prior !== undefined) removed.add(id);
    if (prior === undefined || after === undefined || !namedSame(prior, after))
      for (const naming of entitiesNaming(next.entities, id)) changed.add(naming);
  }
  if (rebuilt.size > 0) validateComponentIdentities(next, rebuilt);
  if (regionsChanged) for (const id of regionalEntities(next.entities)) changed.add(id);
  for (const id of changed) {
    const index = entityIndex(next.entities, id);
    validateEntity(next, next.entities[index]!, index);
    validatePortal(next, next.entities[index]!, index);
  }
  if (removed.size > 0)
    for (const binding of next.assetBindings ?? [])
      if (removed.has(binding.subjectId))
        throw new DomainValidationError("state.assetBindings.subjectId", "missing entity");
}

/** The names a change may alter with only the change checked. */
const CHANGED_KEYS: ReadonlySet<string> = new Set<string>([
  ...([
    "revision",
    "simulationTime",
    "weather",
    "spatialRegions",
    "entities",
  ] as const satisfies readonly CoreStateField[]),
  ...STATE_FIELDS.flatMap(([key, { change }]) => (change === undefined ? [] : [key])),
]);
/** The names whose last record takes them with it. */
const ENDING_KEYS: ReadonlySet<string> = new Set<string>(
  STATE_FIELDS.flatMap(([key, { ends }]) => (ends ? [key] : [])),
);

function validateChange(before: WorldState, next: WorldState, changes: EntityChanges): void {
  if (next.revision !== before.revision && next.revision !== before.revision + 1n)
    throw new DomainValidationError("state.revision", "must follow the state before");
  if (next.simulationTime < before.simulationTime)
    throw new DomainValidationError("state.simulationTime", "must not move backwards");
  requireTime(next.simulationTime, "state.simulationTime");
  if (next.weather !== before.weather)
    requireBasisPoints(next.weather.rainIntensity, "state.weather.rainIntensity");
  for (const [, field] of STATE_FIELDS) field.change?.(before, next);
  if (next.spatialRegions !== before.spatialRegions) {
    validateSpatialCollections({
      spatialFrames: next.spatialFrames,
      ...(next.spatialRegions === undefined ? {} : { spatialRegions: next.spatialRegions }),
      ...(next.anchorGraphs === undefined ? {} : { anchorGraphs: next.anchorGraphs }),
    });
    validateSemanticHierarchy(next);
  }
  validateChangedEntities(before, next, changes);
}

/**
 * The state's own copy of the things a change made of `before`, with what changed; `undefined` when
 * the list does not say. Only the changed things are copied and frozen.
 */
function ownChanged(
  before: WorldState["entities"],
  entities: WorldState["entities"],
): { readonly list: WorldState["entities"]; readonly changes: EntityChanges } | undefined {
  const made = changesFrom(before, entities);
  if (made === undefined) return undefined;
  if (made.size === 0) return { list: before, changes: made };
  const list = entities.slice();
  const changes = new Map<string, EntityChange>();
  for (const [id, { before: prior, after }] of made) {
    const copy = after === undefined ? undefined : frozenCopy(after);
    if (copy !== undefined) {
      if (!ownedFrozenValues.has(copy)) return undefined;
      list[entityIndex(entities, id)] = copy;
    }
    changes.set(id, { before: prior, after: copy });
  }
  ownedFrozenValues.add(Object.freeze(list));
  return { list, changes };
}

/**
 * `createWorldState` for a state made from one already checked: what `candidate` shares with
 * `before` is not checked again. Anything that fails, or that this cannot tell, goes to
 * `createWorldState`, so a refusal is the one a whole check gives.
 */
function nextWorldState(before: WorldState, reduced: WorldState): WorldState {
  const candidate = recordColdCrossings(
    remainingHolds(before, remainingGifts(before, bracesAfter(before, reduced))),
  );
  if (!validatedOwnedStates.has(before) || !canonicalOwnedStates.has(before))
    return createWorldState(candidate);
  const own = ownChanged(before.entities, candidate.entities);
  const copied = frozenCopy(own === undefined ? candidate : { ...candidate, entities: own.list });
  if (
    own === undefined ||
    !ownedFrozenValues.has(copied) ||
    Object.keys(copied).some(
      (key) =>
        !CHANGED_KEYS.has(key) &&
        copied[key as keyof WorldState] !== before[key as keyof WorldState],
    ) ||
    Object.keys(before).some((key) => !ENDING_KEYS.has(key) && !Object.hasOwn(copied, key))
  )
    return createWorldState(copied);
  const { changes } = own;
  try {
    const next =
      copied.spatialRegions === before.spatialRegions || !copied.spatialRegions
        ? copied
        : frozenCopy({
            ...copied,
            spatialRegions: copied.spatialRegions
              .map((region) => parseSpatialRegion(region))
              .sort((left, right) => compareNames(left.regionId, right.regionId)),
          });
    if (!ownedFrozenValues.has(next)) return createWorldState(copied);
    validateChange(before, next, changes);
    sealLifecycleLineage(next.lifecycle?.lineage);
    if (next.spatialRegions !== undefined) canonicalRegions.add(next.spatialRegions);
    validatedOwnedStates.add(next);
    canonicalOwnedStates.add(next);
    return next;
  } catch {
    return createWorldState(copied);
  }
}

function sameParts(left: object, right: object): boolean {
  const keys = Reflect.ownKeys(left);
  if (keys.length !== Reflect.ownKeys(right).length) return false;
  return keys.every(
    (key) =>
      Object.hasOwn(right, key) &&
      Object.getOwnPropertyDescriptor(left, key)?.value ===
        Object.getOwnPropertyDescriptor(right, key)?.value,
  );
}

/** An owned entity list already in canonical order is its own sorted copy. */
function ownedSortedEntities(entities: WorldState["entities"]): WorldState["entities"] | undefined {
  if (!ownedFrozenValues.has(entities)) return undefined;
  for (let index = 1; index < entities.length; index += 1)
    if (compareNames(entities[index - 1]!.objectId, entities[index]!.objectId) > 0)
      return undefined;
  return entities;
}

/** The state's revision and time after `event`, whose own fields are checked against the state's. */
function advancedBy(
  state: Pick<
    WorldState,
    | "tenantId"
    | "worldId"
    | "timelineId"
    | "partitionId"
    | "revision"
    | "simulationTime"
    | "commons"
  >,
  event: WorldEvent,
): Pick<WorldState, "revision" | "simulationTime" | "commons"> {
  if (event.schemaVersion !== worldEventVersion(event.type))
    throw new DomainValidationError("event.schemaVersion", "unsupported schema version");
  for (const key of ["tenantId", "worldId", "timelineId", "partitionId"] as const) {
    if (event[key] !== state[key]) {
      throw new DomainValidationError(`event.${key}`, "does not match the supplied state");
    }
  }
  requireTime(event.simulationTime, "event.simulationTime");
  if (event.simulationTime < state.simulationTime) {
    throw new DomainValidationError("event.simulationTime", "must not move backwards");
  }
  decodeAttributionEnvelope(event.attribution);
  for (const [name, version] of Object.entries(event.policyVersions)) {
    requireName(name, "event.policyVersions.key");
    requireName(version, `event.policyVersions.${name}`);
  }
  const advanced = { revision: state.revision + 1n, simulationTime: event.simulationTime };
  if (event.type === "time.advanced") {
    const { ballots } = event.payload;
    if (
      Object.keys(event.payload).some((key) => key !== "ballots") ||
      (ballots !== undefined && (!Array.isArray(ballots) || !ballots.length))
    )
      throw new DomainValidationError("event.payload", "invalid clock advance");
    let commons = state.commons;
    if (commons?.proposals.length) commons = closeCommonsProposals(commons, event.simulationTime);
    for (const fact of ballots ?? []) {
      if (
        (fact.action !== "propose" && fact.action !== "vote") ||
        fact.at !== String(event.simulationTime) ||
        !fact.personaId.startsWith("resident:") ||
        !fact.answer
      )
        throw new DomainValidationError("event.payload.ballots", "invalid resident ballot");
      commons = applyCommonsFact(commons, fact);
    }
    if (commons !== undefined && (ballots || state.commons?.proposals.length))
      return { ...advanced, commons };
  }
  return advanced;
}

/**
 * Replay a clock advance from the world header, closing votes and checking pending deadlines.
 */
export function advanceWorldClock(
  state: Pick<
    WorldState,
    | "tenantId"
    | "worldId"
    | "timelineId"
    | "partitionId"
    | "revision"
    | "simulationTime"
    | "deliveries"
    | "promises"
    | "orders"
    | "commons"
  >,
  event: Extract<WorldEvent, { type: "time.advanced" }>,
): Pick<WorldState, "revision" | "simulationTime" | "commons"> {
  const advanced = advancedBy(state, event);
  if (state.deliveries) validateDeliveriesAt(state.deliveries, advanced.simulationTime);
  validatePromisesAt(state.promises ?? [], advanced.simulationTime);
  validateOrdersAt(state.orders ?? [], advanced.simulationTime);
  return advanced;
}

/**
 * The state after `event`. Checks the event and what it changed, each time; the rest of `state` was
 * checked when it was made (`createWorldState`).
 */
export function reduceWorldEvent(state: WorldState, event: WorldEvent): WorldState {
  return reducePlaceEvent(state, event, NOTHING_ELSEWHERE);
}

/**
 * `reduceWorldEvent` when `state` is only a place of a larger world: `elsewhere` is what that world
 * holds outside it, which a birth counts and asks.
 */
export function reducePlaceEvent(
  state: WorldState,
  event: WorldEvent,
  elsewhere: Elsewhere,
): WorldState {
  let next = reduceContact(state, event, elsewhere);
  if (event.handedBy && next.deliveries) {
    const settled = settleHandover(next, event.handedBy, event);
    if (settled !== next) next = nextWorldState(next, settled);
  }
  const wellbeing = wellbeingAfterMovement(next, event);
  if (wellbeing) next = nextWorldState(next, { ...next, wellbeing });
  return event.waterHarm
    ? nextWorldState(
        state,
        replayHarm(next, event.waterHarm.changes, event.waterHarm.criticalHealth),
      )
    : next;
}

function reduceContact(state: WorldState, event: WorldEvent, elsewhere: Elsewhere): WorldState {
  validateWorldState(state);
  const advanced = footprintsAfter(
    liftsAfter({ ...state, ...advancedBy(state, event) }, event),
    event,
  );
  if (event.playerVitals !== undefined) {
    // A contact ends the interval. Settle elapsed health first, then apply
    // the injury so recovery and threshold causes retain their time order.
    if (isResidentContact(event) || isStructuralContact(event)) {
      const visitors = applyVitals(
        advanced.visitors ?? [],
        event.playerVitals,
        state.simulationTime,
        event.simulationTime,
      );
      return reducePhysicalEvent(state, event, { ...advanced, visitors }, elsewhere);
    }
    const next = reducePhysicalEvent(state, event, advanced, elsewhere);
    return nextWorldState(next, {
      ...next,
      visitors: applyVitals(
        next.visitors ?? [],
        event.playerVitals,
        state.simulationTime,
        event.simulationTime,
      ),
    });
  }
  return reducePhysicalEvent(state, event, advanced, elsewhere);
}

function reducePhysicalEvent(
  state: WorldState,
  event: WorldEvent,
  advanced: WorldState,
  elsewhere: Elsewhere,
): WorldState {
  const reduce = SECTION_REDUCERS.get(event.type);
  if (reduce !== undefined)
    return nextWorldState(
      state,
      (reduce as SectionReducer<never>)(state, event as never, advanced, elsewhere),
    );
  return reduceCoreEvent(state, event as CoreWorldEvent, advanced, elsewhere);
}

function reduceCoreEvent(
  state: WorldState,
  event: CoreWorldEvent,
  advanced: WorldState,
  elsewhere: Elsewhere,
): WorldState {
  switch (event.type) {
    // The rule pass selects the effective declaration from the ordered journal.
    case "rule.authored":
      return nextWorldState(state, advanced);
    case "component.authored":
      return nextWorldState(state, {
        ...advanced,
        entities: applyAuthoredComponent(state, event.payload),
      });
    case "portal.authored":
      return nextWorldState(state, {
        ...advanced,
        entities: applyPortalComponent(state, event.payload),
      });
    case "entity.retyped": {
      const next = event.payload.object;
      const previous = requireEntity(state, next.objectId);
      if (
        previous.spaceId !== next.spaceId ||
        previous.locationId !== next.locationId ||
        previous.pose.frameId !== next.pose.frameId ||
        previous.pose.frameVersion !== next.pose.frameVersion ||
        !sameCoordinates(previous.pose.coordinates, next.pose.coordinates)
      )
        throw new DomainValidationError(
          "event.payload.object",
          "an entity update preserves placement",
        );
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [[next.objectId, next]]),
      });
    }
    case "entity.relocated":
      return nextWorldState(state, {
        ...advanced,
        entities: applyAuthoredMove(state, event.payload),
      });
    case "space.authored":
      return nextWorldState(state, {
        ...advanced,
        spatialRegions: applyAuthoredSpace(state, event.payload),
      });
    case "social.waited":
    case "social.refused":
    case "social.told":
    case "social.taught":
    case "social.lead-offered":
    case "social.lead-followed":
    case "social.demonstrated":
      return nextWorldState(state, advanced);
    case "resource.purchase-granted":
    case "resource.purchase-refunded": {
      const payload = event.payload;
      const granted = event.type === "resource.purchase-granted";
      if (
        !Number.isSafeInteger(payload.quantity) ||
        payload.quantity < (granted ? 1 : 0) ||
        payload.purchaseId.length === 0 ||
        payload.principalId.length === 0
      )
        throw new DomainValidationError("event.quantity", "invalid purchase");
      if (payload.quantity === 0) return nextWorldState(state, advanced);
      const holder = requireEntity(state, payload.objectId);
      if (
        holder.resource?.kind !== payload.kind ||
        (!granted && holder.resource.quantity < payload.quantity)
      )
        throw new DomainValidationError("event.kind", "incompatible purchase holder");
      const entities = withEntities(state.entities, [
        [
          holder.objectId,
          {
            ...holder,
            resource: withResourceQuantity(
              holder.resource!,
              holder.resource!.quantity + (granted ? 1 : -1) * payload.quantity,
            ),
          },
        ],
      ]);
      return nextWorldState(state, {
        ...advanced,
        entities,
        ...withEcology(
          settleArrivals(state.ecology, state.entities, entities, event.simulationTime),
        ),
      });
    }
    case "weather.changed":
      requireBasisPoints(event.payload.rainIntensity, "event.rainIntensity");
      return nextWorldState(state, {
        ...advanced,
        weather: { rainIntensity: event.payload.rainIntensity },
        ...(event.payload.surfaces === undefined
          ? {}
          : {
              surfaces: reduceSurfaceRainSettlement(
                state,
                event.simulationTime,
                event.payload.surfaces,
              ),
            }),
      });
    case "needs.changed": {
      const entity = requireEntity(state, event.payload.objectId);
      if (entity.actor === undefined)
        throw new DomainValidationError("event.objectId", "entity has no actor component");
      const { objectId: _, ...actor } = event.payload;
      needsSchema.parse(actor);
      const rules = ({ value: _v, remainder: _r, ...rule }: ResidentNeed) => rule;
      if (
        canonicalSerialize(actor.meters.map(rules)) !==
        canonicalSerialize(entity.actor.meters.map(rules))
      )
        throw new DomainValidationError("event.meters", "need definitions changed");
      if (
        event.payload.integratedAt !== event.simulationTime ||
        event.payload.integratedAt < entity.actor.integratedAt
      ) {
        throw new DomainValidationError(
          "event.integratedAt",
          "must integrate forward through the event simulation time",
        );
      }
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [
            entity.objectId,
            {
              ...entity,
              actor,
            },
          ],
        ]),
      });
    }
    case "routine.selected": {
      const entity = requireEntity(state, event.payload.objectId);
      validateAction(state, entity, event.payload.action);
      const { errand, workSites } = event.payload;
      const { errand: prior, ...body } = entity;
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [
            entity.objectId,
            {
              ...body,
              ...(errand === undefined ? prior && { errand: prior } : errand && { errand }),
              ...(workSites && { workSites }),
              selectedAction: event.payload.action,
            },
          ],
        ]),
      });
    }
    case "time.advanced":
      return nextWorldState(state, advanced);
    case "object.created":
      if (
        findEntity(state.entities, event.payload.object.objectId) !== undefined ||
        elsewhere.holds(event.payload.object.objectId) ||
        event.payload.quantityAdded !== (event.payload.object.resource?.quantity ?? 0)
      )
        throw new DomainValidationError("event.object", "invalid creation");
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [event.payload.object.objectId, event.payload.object],
        ]),
        ...(event.payload.object.actor === undefined
          ? {}
          : {
              ...(state.wellbeing === undefined
                ? {}
                : {
                    wellbeing: {
                      entries: [
                        ...state.wellbeing.entries,
                        {
                          objectId: event.payload.object.objectId,
                          health: 10_000,
                          healthRemainder: 0n,
                          comfort: "comfortable" as const,
                          integratedAt: event.simulationTime,
                        },
                      ].sort((a, b) => compareNames(a.objectId, b.objectId)),
                    },
                  }),
              ...(state.lifecycle === undefined
                ? {}
                : {
                    lifecycle: {
                      ...state.lifecycle,
                      households: [
                        ...new Set([...state.lifecycle.households, event.payload.object.objectId]),
                      ].sort(compareNames),
                      entries: [
                        ...state.lifecycle.entries,
                        {
                          objectId: event.payload.object.objectId,
                          householdId: event.payload.object.objectId,
                          parentIds: [],
                          generation: 0,
                          bornAt: event.simulationTime,
                          stageIndex: 0,
                          conceptions: 0,
                          lastBirthAt: null,
                          gestation: null,
                          death: null,
                        },
                      ].sort((a, b) => compareNames(a.objectId, b.objectId)),
                    },
                  }),
            }),
      });
    case "object.settled":
      return nextWorldState(state, { ...advanced, entities: reduceSettlement(state, event) });
    case "object.retired": {
      const entity = requireEntity(state, event.payload.objectId);
      if (
        event.payload.disposition !== "discard" ||
        event.payload.kind !== (entity.resource?.kind ?? null) ||
        event.payload.quantityRemoved !== (entity.resource?.quantity ?? 0)
      )
        throw new DomainValidationError("event.quantityRemoved", "invalid disposition");
      const retired = withEntities(state.entities, [
        [
          entity.objectId,
          {
            ...entity,
            lifecycle: { status: "retired" as const },
            ...(entity.resource === undefined
              ? {}
              : { resource: { ...entity.resource, quantity: 0 } }),
          },
        ],
      ]);
      return nextWorldState(state, {
        ...withoutLiftsOf(withoutExchangesOf(advanced, entity.objectId), {
          objectId: entity.objectId,
        }),
        entities: retired,
        ...withEcology(
          settleArrivals(state.ecology, state.entities, retired, event.simulationTime),
        ),
      });
    }
    case "object.restored": {
      const entity = requireEntity(state, event.payload.objectId);
      if (entity.useCondition === undefined)
        throw new DomainValidationError("event.objectId", "nothing to put back");
      // Being on a lead is no harm, so it stays.
      const { useCondition, ...rest } = entity;
      const restored = useCondition.lead
        ? { ...rest, useCondition: { lead: useCondition.lead } }
        : rest;
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [[entity.objectId, restored]]),
      });
    }
    case "belief.acted": {
      const wrong = beliefActDisagreement(state.entities, event.payload);
      if (wrong !== undefined)
        throw new DomainValidationError(`event.${wrong}`, "the act does not fit the world");
      return nextWorldState(state, {
        ...advanced,
        entities: applyBeliefAct(state.entities, event.payload),
      });
    }
    case "containment.put":
    case "containment.removed":
    case "containment.transferred": {
      const entity = requireEntity(state, event.payload.objectId);
      if (entity.containment === undefined)
        throw new DomainValidationError("event.objectId", "no containment");
      const { containerId: _old, ...uncontained } = entity.containment;
      const next =
        event.type === "containment.removed"
          ? uncontained
          : {
              ...uncontained,
              containerId:
                event.type === "containment.transferred"
                  ? event.payload.toContainerId
                  : event.payload.containerId,
            };
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [entity.objectId, { ...entity, containment: next }],
        ]),
      });
    }
    case "resource.offered":
    case "resource.consumed":
    case "resource.transferred": {
      const payload = event.payload;
      if (!Number.isSafeInteger(payload.quantity) || payload.quantity <= 0)
        throw new DomainValidationError("event.quantity", "expected positive material units");
      if (event.type === "resource.consumed" && event.payload.consumerId !== undefined)
        requireEntity(state, event.payload.consumerId);
      const changes =
        event.type === "resource.transferred"
          ? ([
              [event.payload.fromObjectId, -payload.quantity],
              [event.payload.toObjectId, payload.quantity],
            ] as const)
          : ([
              [
                event.payload.objectId,
                event.type === "resource.offered" ? payload.quantity : -payload.quantity,
              ],
            ] as const);
      const entities = withEntities(
        state.entities,
        changes.map(([id, amount]) => {
          const entity = requireEntity(state, id);
          if (entity.resource === undefined || entity.resource.kind !== payload.kind)
            throw new DomainValidationError("event.kind", "incompatible resource");
          const resource = withResourceQuantity(entity.resource, entity.resource.quantity + amount);
          return [
            id,
            event.type === "resource.transferred" && amount < 0
              ? afterPour(entity, resource)
              : { ...entity, resource },
          ];
        }),
      );
      const fromId = event.type === "resource.transferred" ? event.payload.fromObjectId : undefined;
      const toId = event.type === "resource.transferred" ? event.payload.toObjectId : undefined;
      const inherited =
        fromId === undefined
          ? undefined
          : state.ecology?.perishables.find((entry) => entry.objectId === fromId)?.arrivedAt;
      const harvested = event.type === "resource.transferred" ? event.payload.plotId : undefined;
      const next = {
        ...advanced,
        ...(harvested !== undefined &&
          state.plots && {
            plots: state.plots.map((plot) =>
              plot.plotId === harvested
                ? {
                    ...plot,
                    lastCropAct: {
                      actorId: event.attribution.effectiveActorId,
                      act: "harvest" as const,
                    },
                  }
                : plot,
            ),
          }),
        entities,
        ...withEcology(
          settleArrivals(
            state.ecology,
            state.entities,
            entities,
            event.simulationTime,
            toId === undefined || inherited === undefined || inherited === null
              ? undefined
              : { objectId: toId, arrivedAt: inherited },
          ),
        ),
      };
      return nextWorldState(
        state,
        withoutSpent(
          next,
          changes.map(([id]) => id),
        ),
      );
    }
    case "movement.region-entered": {
      const entities = reduceMovementEvent(state, event);
      return nextWorldState(state, {
        ...advanced,
        entities,
        ...(event.payload.surfaces === undefined
          ? {}
          : { surfaces: reduceSurfaceTraffic({ ...state, entities }, event) }),
      });
    }
    case "movement.started":
    case "movement.region-exited":
    case "movement.region-remained":
    case "movement.portal-crossed":
    case "movement.interrupted":
    case "movement.replanned":
    case "movement.completed":
      return nextWorldState(state, { ...advanced, entities: reduceMovementEvent(state, event) });
    case "portal.opened":
    case "portal.closed":
      return nextWorldState(state, { ...advanced, entities: reducePortalEvent(state, event) });
    case "location.changed": {
      // Any object may stand in a shelter (a sheltered plant, a carried object), so any may leave it.
      const entity = requireEntity(state, event.payload.objectId);
      const locationId = event.payload.locationId;
      if (locationId !== null) requireShelter(state, entity, locationId);
      requireName(event.payload.planId, "event.planId");
      const { locationId: _previous, ...unlocated } = entity;
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [entity.objectId, locationId === null ? unlocated : { ...unlocated, locationId }],
        ]),
      });
    }
    case "needs.relieved": {
      const entity = requireEntity(state, event.payload.objectId);
      if (entity.actor === undefined)
        throw new DomainValidationError("event.objectId", "entity has no actor component");
      if (!entity.actor.meters.some((m) => m.name === event.payload.need))
        throw new DomainValidationError("event.need", "unsupported need");
      requireEntity(state, event.payload.sourceObjectId);
      if (!Number.isSafeInteger(event.payload.quantity) || event.payload.quantity <= 0)
        throw new DomainValidationError("event.quantity", "expected positive material units");
      requireBasisPoints(event.payload.value, "event.value");
      requireName(event.payload.planId, "event.planId");
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [
            entity.objectId,
            {
              ...entity,
              actor: {
                ...entity.actor,
                meters: entity.actor.meters.map((m) =>
                  m.name === event.payload.need ? { ...m, value: event.payload.value } : m,
                ),
              },
            },
          ],
        ]),
      });
    }
    default:
      return unsupportedEvent(event);
  }
}

/**
 * The enclosing journal event owns the revision and simulation time; `checked` is the state before
 * it moved them on.
 */
export function applyLifecycleDeath(
  state: WorldState,
  payload: Parameters<typeof lifecycleDeath>[1],
  checked: WorldState = state,
): WorldState {
  return nextWorldState(checked, lifecycleDeath(state, payload));
}

/** Reduces a journaled stream of world events, in order, from `state`. */
export function replayWorldEvents(state: WorldState, events: readonly WorldEvent[]): WorldState {
  return events.reduce(reduceWorldEvent, createWorldState(state));
}

function validateAction(state: WorldState, entity: WorldEntity, action: RoutineAction): void {
  if (entity.actor === undefined)
    throw new DomainValidationError("action", "routine decisions require an actor component");
  const onBelief = isBeliefAct(action.kind);
  for (const field of ["thingId", "beliefRef"] as const)
    if ((action[field] !== undefined) !== onBelief)
      throw new DomainValidationError(`action.${field}`, "belongs exactly to an act on a belief");
  if (action.habit || action.workAct !== undefined) {
    requireName(action.kind, "action.kind");
    requireName(action.words!, "action.words");
    const restingHere =
      action.habit && action.kind === "rest" && action.targetObjectId === undefined;
    if (
      (!restingHere && isIntrinsicAction(action.kind)) ||
      (action.habit && action.workAct !== undefined)
    )
      throw new DomainValidationError("action.kind", "conflicting activity");
    if (action.workAct !== undefined) requireName(action.workAct, "action.workAct");
    if (action.targetObjectId !== undefined) {
      const target = requireEntity(state, action.targetObjectId);
      if (
        target.spaceId !== entity.spaceId ||
        target.pose.frameId !== entity.pose.frameId ||
        target.pose.frameVersion !== entity.pose.frameVersion
      )
        throw new DomainValidationError(
          "action.targetObjectId",
          "activity needs a target in the same frame",
        );
    }
  } else if (action.words !== undefined) {
    throw new DomainValidationError("action.words", "only authored activities supply words");
  } else if (action.kind === "seek-shelter") {
    if (action.targetObjectId === undefined)
      throw new DomainValidationError("action.targetObjectId", "shelter intent requires a target");
    requireShelter(state, entity, action.targetObjectId);
  } else if (action.kind === "seek-water" || action.kind === "seek-food") {
    if (action.targetObjectId === undefined) {
      if (action.kind === "seek-water")
        throw new DomainValidationError("action.targetObjectId", "water intent requires a target");
    } else {
      const holder = requireEntity(state, action.targetObjectId);
      if (holder.resource?.kind !== (action.kind === "seek-water" ? "water" : "food"))
        throw new DomainValidationError(
          "action.targetObjectId",
          `${action.kind} must reference a ${action.kind === "seek-water" ? "water" : "food"} holder`,
        );
    }
  } else if (onBelief) {
    requireName(action.beliefRef!, "action.beliefRef");
    const place = requireEntity(state, action.targetObjectId ?? action.thingId!);
    if (
      place.objectId === action.thingId ||
      place.objectId === entity.objectId ||
      place.actor !== undefined ||
      place.spaceId !== entity.spaceId ||
      place.pose.frameId !== entity.pose.frameId ||
      place.pose.frameVersion !== entity.pose.frameVersion
    )
      throw new DomainValidationError(
        "action.targetObjectId",
        "an act on a belief needs a place, apart from the thing, in the same frame",
      );
  } else if (action.kind === "confront") {
    if (!action.targetObjectId)
      throw new DomainValidationError("action.targetObjectId", "confrontation requires a target");
    const target = requireEntity(state, action.targetObjectId);
    if (
      target.actor ||
      target.shelter ||
      target.spaceId !== entity.spaceId ||
      target.pose.frameId !== entity.pose.frameId ||
      target.pose.frameVersion !== entity.pose.frameVersion
    )
      throw new DomainValidationError(
        "action.targetObjectId",
        "confrontation needs a place in the same frame",
      );
  } else if (action.kind === "stay" || action.kind === "rest") {
    if (action.targetObjectId !== undefined)
      throw new DomainValidationError(
        "action.targetObjectId",
        "this capability does not supply a destination for stay intent",
      );
  } else {
    throw new DomainValidationError("action.kind", "unsupported routine action");
  }
}

/**
 * `value.map(callback)` performed step for step when the species is the intrinsic Array, so the
 * result is a plain array holding only the mapped data. Any other species returns undefined before
 * a callback runs, for the caller's `value.map`.
 */
function intrinsicArrayMap(
  value: readonly unknown[],
  callback: (item: unknown) => unknown,
): unknown[] | undefined {
  const number = +value.length;
  const length = Number.isNaN(number) ? 0 : Math.max(0, Math.trunc(number));
  if (length > 0xffff_ffff) return undefined;
  // A plain array with no own constructor makes `map` create through the intrinsic Array's species.
  if (Object.getPrototypeOf(value) !== Array.prototype || Object.hasOwn(value, "constructor"))
    return undefined;
  if ((Array as { readonly [Symbol.species]?: unknown })[Symbol.species] !== Array)
    return undefined;
  const result: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    if (index in value) result.push(callback(value[index]));
    else result.length = index + 1;
  }
  return result;
}

function frozenCopy<T>(value: T, ancestors = new WeakSet<object>()): T {
  // A sealed lineage is already a validated deep-frozen copy; the new state shares it (#358).
  if (isSealedLifecycleLineage(value)) return value;
  if (value !== null && typeof value === "object" && ownedFrozenValues.has(value)) return value;
  if (value !== null && typeof value === "object") {
    if (ancestors.has(value))
      throw new DomainValidationError("state", "must not contain cyclic values");
    ancestors.add(value);
    let shareable = true;
    const copyItem = (item: unknown): unknown => {
      const copied = frozenCopy(item, ancestors);
      if (
        typeof copied === "function" ||
        (copied !== null &&
          typeof copied === "object" &&
          !ownedFrozenValues.has(copied) &&
          !isSealedLifecycleLineage(copied))
      )
        shareable = false;
      return copied;
    };
    const array = Array.isArray(value);
    const intrinsic = array ? intrinsicArrayMap(value, copyItem) : undefined;
    const copy = array
      ? Object.freeze(intrinsic ?? value.map(copyItem))
      : Object.freeze(
          Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyItem(item)])),
        );
    // Only our detached plain data is reusable; caller freezes, functions and custom array
    // mapping/constructors do not establish recursive immutability.
    if (
      shareable &&
      (!array ||
        intrinsic !== undefined ||
        (Object.getPrototypeOf(copy) === Array.prototype &&
          Object.values(Object.getOwnPropertyDescriptors(copy)).every(
            (descriptor) =>
              Object.hasOwn(descriptor, "value") &&
              typeof descriptor.value !== "function" &&
              (descriptor.value === null ||
                typeof descriptor.value !== "object" ||
                ownedFrozenValues.has(descriptor.value) ||
                isSealedLifecycleLineage(descriptor.value)),
          )))
    )
      ownedFrozenValues.add(copy);
    ancestors.delete(value);
    return copy as T;
  }
  return value;
}

function unsupportedEvent(_event: never): never {
  throw new DomainValidationError("event.type", "unsupported semantic event type");
}
