import type {
  AttributionEnvelope,
  BeliefRelation,
  DeedClaim,
  DeedKind,
  ObjectId,
  PartitionId,
  PolicyVersionSet,
  SimTimeMs,
  SpaceId,
  TenantId,
  TimelineId,
  VoiceMode,
  WorldId,
} from "@clockgrove/contracts";
import { decodeAttributionEnvelope, PERCEPTION_MODALITIES } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import {
  type AmountEventData,
  type AmountsPolicy,
  changeAmounts,
  type IndividualState,
  individualSchema,
  validateAmounts,
  withoutSpent,
} from "./amounts.js";
import {
  applyBeliefAct,
  type BeliefActEventData,
  type BeliefActKind,
  beliefActDisagreement,
  isBeliefAct,
  releaseHeld,
} from "./belief-acts.js";
import {
  type BoundaryExchange,
  type BoundaryExchangeEventData,
  type BoundaryExchangeState,
  validateBoundaryExchangeState,
  validateBoundaryExchanges,
} from "./boundary-exchange.js";
import {
  type AuthoredComponentChange,
  type AuthoredComponentIds,
  applyAuthoredComponent,
  sameComponentIdentities,
  validateComponentIdentities,
} from "./changesets/component.js";
import type { AuthoredAssetBinding } from "./changesets/entity.js";
import {
  type AuthoredSpaceChange,
  applyAuthoredSpace,
  decodePreviewSeedStock,
  type PreviewSeedStock,
} from "./changesets/physical.js";
import { type AuthoredMove, applyAuthoredMove } from "./changesets/placement.js";
import { type AuthoredPortal, applyPortalComponent } from "./changesets/portal.js";
import {
  applyStructuralRelationship,
  type StructuralRelationship,
  type StructuralRelationshipChange,
  validateStructuralRelationships,
} from "./changesets/relationship.js";
import type { AuthoredRuleChange } from "./changesets/rule.js";
import type { InstalledSuccessorPolicy } from "./changesets/successor.js";
import {
  type CharacterEventData,
  type Exchange,
  reduceCharacterEvent,
  validateExchanges,
  withoutExchangesOf,
} from "./characters.js";
import {
  claimOn,
  endedClaims,
  tendedClaims,
  validateWorldClaims,
  type WorldClaim,
  withClaims,
} from "./claims.js";
import {
  type CommonsStanding,
  type CommonsState,
  createEmptyCommons,
  endCommonsClaim,
  validateCommonsState,
} from "./commons.js";
import {
  type ContainmentState,
  containmentSchema,
  conversationModeSchema,
  type LifecycleState as LifecycleComponentState,
  lifecycleSchema,
  type PersonalityState,
  type PhysicsState,
  type PortalState,
  personalitySchema,
  physicsSchema,
  type ResourceState,
  resourceSchema,
} from "./components/catalog/index.js";
import {
  type ConfrontationDeclaration,
  type ConfrontationEventData,
  type ConfrontationMemory,
  type ConfrontationProgress,
  reduceConfrontation,
  validateConfrontationMemories,
  validateConfrontationState,
  validateConfrontations,
} from "./confrontation.js";
import {
  type EcologyEventData,
  type EcologyPolicy,
  type EcologyState,
  MAX_ECOLOGY_ENTRIES,
  settleArrivals,
  validateEcologyPolicy,
  validateEcologyState,
} from "./ecology/ecology.js";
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
import {
  classifyRainChange,
  type EnvironmentEventData,
  type EnvironmentPolicy,
  type EnvironmentState,
  EnvironmentValidationError,
  validateEnvironmentPolicy,
  validateEnvironmentState,
} from "./environment/environment.js";
import type { ContainmentEventData } from "./events/containment-events.js";
import type { MovementEventData } from "./events/movement-events.js";
import type { PortalEventData } from "./events/portal-events.js";
import { worldEventVersion } from "./events/world-events.js";
import { type GamesState, validateGamesState } from "./games.js";
import {
  type Elsewhere,
  findLifecycleLife,
  LIFECYCLE_MAX_ENTRIES,
  type LifecycleEntry,
  type LifecycleEventData,
  type LifecyclePolicy,
  type LifecycleState,
  moveDeadToLineage,
  NOTHING_ELSEWHERE,
  validateLifecyclePolicy,
  validateLifecycleState,
} from "./lifecycle/lifecycle.js";
import { isSealedLifecycleLineage, sealLifecycleLineage } from "./lifecycle/sealed-lineage.js";
import {
  MAX_ORDERS,
  type OrderEventData,
  reduceOrderEvent,
  validateOrders,
  validateOrdersAt,
  type WorldOrder,
} from "./orders.js";
import {
  applyOwnershipConsent,
  applyOwnershipPass,
  lapseOwnership,
  type Ownership,
  type OwnershipEventData,
  type OwnershipPolicy,
  ownershipSchema,
  validateOwnershipPolicy,
} from "./ownership.js";
import {
  characterHolder,
  type Lift,
  type PersonEventData,
  reducePersonEvent,
  validateLifts,
  withoutLiftsOf,
} from "./people.js";
import {
  endPlotClaim,
  type PlotEventData,
  type PlotStanding,
  type PlotState,
  type PlotsPolicy,
  validatePlotState,
  validatePlots,
} from "./plots.js";
import {
  type PromiseEventData,
  samePromise,
  taskBodies,
  taskDone,
  validateWorldPromise,
  validateWorldPromises,
  type WorldPromise,
} from "./promises.js";
import type { PurchaseEventData } from "./purchase.js";
import type { RandomDrawMetadata } from "./random.js";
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
  reduceSurfaceEvent,
  reduceSurfaceRainSettlement,
  reduceSurfaceTraffic,
  type SurfaceEventData,
  type SurfacePolicy,
  type SurfaceRainSettlement,
  type SurfaceState,
  validateSurfacePolicy,
  validateSurfaceState,
} from "./surface.js";
import {
  MAX_OPEN_TRADES,
  type TradeEventData,
  type TradeOffer,
  type TradingPolicy,
  validateTradeState,
  validateTradingPolicy,
  withTrade,
} from "./trades.js";
import {
  type ScriptedCognitionState,
  type UtilityEventData,
  type UtilityPolicy,
  validateScriptedCognition,
  validateUtilityPolicy,
} from "./utility/utility.js";
import {
  type Holder,
  holderSchema,
  knowHowSchema,
  tiredUntilSchema,
  type VisitorBody,
  validateVisitorBody,
  validateVisitorOrder,
} from "./visitor-body.js";
import {
  validateWellbeingPolicy,
  validateWellbeingState,
  type WellbeingEntry,
  type WellbeingEventData,
  type WellbeingPolicy,
  type WellbeingState,
} from "./wellbeing/wellbeing.js";
import { isWorkAction, validateWorkPolicy, type WorkActionKind } from "./work.js";
import {
  type ProcessCommandEventData,
  validateWorldProcesses,
  validateWorldProcessState,
  type WorldProcess,
  type WorldProcessState,
} from "./world-process.js";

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
  /** Derived from the pack's perception declaration, never authored on the behavior policy. */
  readonly resourcePerception?: {
    readonly actors: readonly string[];
    readonly modalities: readonly string[];
    readonly policy: Readonly<Record<string, unknown>>;
  };
  readonly resourceAccess?: readonly Readonly<{
    objectId: string;
    mode: "share" | "compete";
  }>[];
  readonly confrontations?: readonly ConfrontationDeclaration[];
  readonly processes?: readonly WorldProcess[];
  /** Optional graded surface memory (scratches, worn paths); absent keeps the canonical encoding. */
  readonly surfaces?: SurfacePolicy;
  readonly boundaryExchanges?: readonly BoundaryExchange[];
  /** Optional owned plots over ecology plants ([plots](../docs/plots.md)). */
  readonly plots?: PlotsPolicy;
  /** Optional actor-to-actor trades ([trades](../docs/trades.md)). */
  readonly trading?: TradingPolicy;
  /** Optional kinds of stuff and creature that come in amounts ([amounts](../docs/amounts.md)). */
  readonly amounts?: AmountsPolicy;
  /** Optional: whose things are whose before anyone acts ([ownership](../docs/ownership.md)). */
  readonly ownership?: OwnershipPolicy;
  readonly previewSeedStock?: PreviewSeedStock;
  readonly schemaVersion: 1;
  readonly version: string;
  readonly decisionIntervalMs: bigint;
  readonly hungerPerInterval: number;
  readonly wetnessPerInterval: number;
  readonly dryingPerInterval: number;
  readonly hungerWeight: number;
  readonly shelterWeight: number;
  /** Optional so policies without a day/night and weather cycle keep their canonical encoding. */
  readonly environment?: EnvironmentPolicy;
  /** Optional, versioned and allowed only with `environment`; absent keeps the canonical encoding. */
  readonly ecology?: EcologyPolicy;
  /** Optional, versioned and allowed only with `environment`; absent keeps the canonical encoding. */
  readonly wellbeing?: WellbeingPolicy;
  /** Optional, versioned and allowed only with `wellbeing`; absent keeps the canonical encoding. */
  readonly utility?: UtilityPolicy;
  /** Optional, versioned and allowed only with `wellbeing`; absent keeps the canonical encoding. */
  readonly lifecycle?: LifecyclePolicy;
}

export interface RoutineAction {
  readonly kind:
    | "stay"
    | "seek-food"
    | "seek-shelter"
    | "seek-water"
    | "rest"
    | "groom"
    | "play"
    | "investigate"
    | "leave-den"
    | "return-den"
    | BeliefActKind
    | WorkActionKind;
  readonly targetObjectId?: ObjectId;
  /** Exactly with a belief act: the thing it is done to. The target is the place. */
  readonly thingId?: ObjectId;
  /** Exactly with a belief act: the belief revision that led to it. */
  readonly beliefRef?: string;
}

export const useConditionSchema = z
  .strictObject({
    mark: z.literal([1, 2, 3]).optional(),
    damageEventId: z
      .string()
      .min(1)
      .refine((id) => id.trim() === id)
      .optional(),
    broken: z.literal(true).optional(),
    opened: z.literal(true).optional(),
    consumed: z.literal(true).optional(),
    /** The lead this body is on, held by whoever holds that thing. */
    lead: z.string().min(1).optional(),
    /** Its wound is bound; a deeper one undoes it. */
    bound: z.literal(true).optional(),
  })
  .refine(({ mark, broken, opened, consumed, lead, bound, damageEventId }) =>
    Boolean(
      (!bound || mark) &&
        (mark || broken || ((opened || consumed || lead) && damageEventId === undefined)),
    ),
  )
  .readonly();

export type UseCondition = z.infer<typeof useConditionSchema>;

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
  /** An act, not the pack, made this amount: it leaves the world once nothing is left of it. */
  readonly made?: true;
  /** The amount it was first divided from, by any number of divisions: whose that is, this is. */
  readonly partOf?: ObjectId;
  /** One who left its group: an amount of one, with a name. */
  readonly individual?: IndividualState;
  readonly lifecycle?: LifecycleComponentState;
  readonly needs?: WorldNeeds;
  readonly personality?: PersonalityState;
  readonly physics?: PhysicsState;
  readonly useCondition?: UseCondition;
  /** Who holds it. Only the outermost of what is carried has a holder; what is inside has none. */
  readonly heldBy?: Holder;
  /** Whose it is, once an act said; before that the pack says ([ownership](../docs/ownership.md)). */
  readonly ownership?: Ownership;
  /** What a character knows and how tired it is: `PersonFacts`. */
  readonly knowHow?: readonly string[];
  readonly tiredUntil?: SimTimeMs;
  /** It was lit and not put out since. */
  readonly burning?: true;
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

export interface WorldNeeds {
  readonly hunger: number;
  readonly wetness: number;
  readonly integratedAt: SimTimeMs;
  readonly hungerRemainder: bigint;
  readonly wetnessRemainder: bigint;
}

export interface WorldState {
  readonly promises?: readonly WorldPromise[];
  /** Orders players gave characters, in id order; absent until the first. */
  readonly orders?: readonly WorldOrder[];
  readonly confrontations?: readonly ConfrontationProgress[];
  /** Characters and players talking with each other; absent while nobody is. */
  readonly exchanges?: readonly Exchange[];
  /** Things several people lift together, by the thing's id; absent while there are none. */
  readonly lifts?: readonly Lift[];
  /** Resident-owned result text; excluded from physical hashes and public projection. */
  readonly confrontationMemories?: readonly ConfrontationMemory[];
  readonly structuralRelationships?: readonly StructuralRelationship[];
  readonly successorPolicy?: InstalledSuccessorPolicy | null;
  readonly assetBindings?: readonly AuthoredAssetBinding[];
  readonly processes?: readonly WorldProcessState[];
  /** Present exactly when the policy declares `surfaces`. */
  readonly surfaces?: SurfaceState;
  readonly boundaryExchanges?: readonly BoundaryExchangeState[];
  /** Present exactly when the policy declares `plots`, in policy order. */
  readonly plots?: readonly PlotState[];
  /** Claims on plots and commons spaces under a pack's lapse rule; absent when there are none. */
  readonly claims?: readonly WorldClaim[];
  /** Open trade offers in id order; present exactly when the policy declares `trading`. */
  readonly trades?: readonly TradeOffer[];
  /** Visitor commons facts applied so far; absent until the first fact. */
  readonly commons?: CommonsState;
  /** Every visitor who joined, in the order of `visitorKey`; absent until the first one does. */
  readonly visitors?: readonly VisitorBody[];
  /** The games visitors play here ([games](../docs/games.md)); absent until the first starts. */
  readonly games?: GamesState;
  readonly schemaVersion: 1;
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly partitionId: PartitionId;
  readonly revision: bigint;
  readonly simulationTime: SimTimeMs;
  readonly weather: Readonly<{ rainIntensity: number }>;
  /** Present exactly when the policy declares an environment. */
  readonly environment?: EnvironmentState;
  /** Present exactly when the policy declares an ecology. */
  readonly ecology?: EcologyState;
  /** Present exactly when the policy declares a wellbeing. */
  readonly wellbeing?: WellbeingState;
  /** Present only with a `utility` policy; scripted beliefs and memories. */
  readonly scriptedCognition?: ScriptedCognitionState;
  /** Present exactly when the policy declares a lifecycle. */
  readonly lifecycle?: LifecycleState;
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

interface WorldEventScope {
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
  payload: Readonly<{ objectId: ObjectId; action: RoutineAction }>;
}>;

/**
 * Intersects the existing kernel SemanticEventDraft; journal sequence assignment is external.
 * `schemaVersion` is the event type's current version (`WORLD_EVENT_DEFINITIONS`).
 */
export type WorldEvent = WorldEventScope &
  (
    | (Readonly<{ schemaVersion: 1 }> &
        (
          | Readonly<{ type: "relationship.authored"; payload: StructuralRelationshipChange }>
          | Readonly<{ type: "component.authored"; payload: AuthoredComponentChange }>
          | Readonly<{ type: "asset.bound"; payload: AuthoredAssetBinding }>
          | Readonly<{ type: "asset.rebound"; payload: AuthoredAssetBinding }>
          | Readonly<{ type: "asset.unbound"; payload: { bindingId: string } }>
          | Readonly<{ type: "policy.successor-referenced"; payload: InstalledSuccessorPolicy }>
          | Readonly<{
              type: "policy.successor-unreferenced";
              payload: { slot: "lifecycle.successor" };
            }>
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
          | Readonly<{ type: "time.advanced"; payload: Readonly<Record<string, never>> }>
          | Readonly<{
              type: "social.told";
              payload: Readonly<{
                recipientId: string;
                subjectId: string;
                relation: BeliefRelation | DeedKind;
                /** What the speaker says of the deed `subjectId`, for a kind of deed. */
                deed?: DeedClaim;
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
          | OrderEventData
          | PromiseEventData
          | ConfrontationEventData
          | CharacterEventData
          | PersonEventData
          | Readonly<{ type: "social.waited"; payload: Readonly<Record<string, never>> }>
          | Readonly<{
              type: "social.refused";
              payload: Readonly<{ guideId: string; invitationId: string; reason: string }>;
            }>
          | BoundaryExchangeEventData
          | PlotEventData
          | TradeEventData
          | PurchaseEventData
          | ProcessCommandEventData
          | SettlementEventData
          | SurfaceEventData
          | ContainmentEventData
          | AmountEventData
          | OwnershipEventData
          | MovementEventData
          | PortalEventData
          | EnvironmentEventData
          | EcologyEventData
          | WellbeingEventData
          | UtilityEventData
          | BeliefActEventData
          | LifecycleEventData
        ))
    | (Readonly<{ schemaVersion: 2 }> & RoutineSelectedData)
  );

const MAX_SIM_TIME = (1n << 63n) - 1n;

/** Every field a world behaviour policy may carry; anything else is refused before it can be hashed. */
const POLICY_SECTIONS: readonly string[] = [
  "schemaVersion",
  "version",
  "decisionIntervalMs",
  "hungerPerInterval",
  "wetnessPerInterval",
  "dryingPerInterval",
  "hungerWeight",
  "shelterWeight",
  "environment",
  "ecology",
  "wellbeing",
  "utility",
  "lifecycle",
  "processes",
  "surfaces",
  "boundaryExchanges",
  "plots",
  "trading",
  "amounts",
  "ownership",
  "previewSeedStock",
  "confrontations",
  "resourceAccess",
  "resourcePerception",
] satisfies readonly (keyof WorldBehaviorPolicy)[];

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

function validateResourcePerception(
  value: unknown,
): asserts value is NonNullable<WorldBehaviorPolicy["resourcePerception"]> {
  const path = "policy.resourcePerception";
  const record = value as Record<string, unknown>;
  if (
    typeof value !== "object" ||
    value === null ||
    Object.keys(value).length !== 3 ||
    !Array.isArray(record.actors) ||
    !record.actors.length ||
    !Array.isArray(record.modalities) ||
    !record.modalities.length ||
    !record.modalities.every((item) => PERCEPTION_MODALITIES.includes(item)) ||
    typeof record.policy !== "object" ||
    record.policy === null ||
    Array.isArray(record.policy) ||
    !("version" in record.policy) ||
    record.policy.version !== 3
  )
    throw new DomainValidationError(
      path,
      "expected actors, modalities and a version 3 audience policy",
    );
  uniqueNames(record.actors, `${path}.actors`);
  uniqueNames(record.modalities, `${path}.modalities`);
}

export function validateWorldBehaviorPack(pack: WorldBehaviorPack): void {
  requireVersion(pack.schemaVersion, "pack.schemaVersion");
  requireName(pack.packId, "pack.packId");
  requireName(pack.packVersion, "pack.packVersion");
  if (!/^[a-f0-9]{64}$/u.test(pack.contentHash)) {
    throw new DomainValidationError("pack.contentHash", "must be a lowercase SHA-256 digest");
  }
  if (pack.archetypes.length === 0) {
    throw new DomainValidationError(
      "pack.archetypes",
      "must declare at least one pinned archetype",
    );
  }
  uniqueNames(pack.archetypes, "pack.archetypes");
  const policy = pack.policy;
  for (const key of Object.keys(policy).sort()) {
    if (!POLICY_SECTIONS.includes(key)) {
      throw new DomainValidationError(`policy.${key}`, "unknown policy section");
    }
  }
  requireVersion(policy.schemaVersion, "policy.schemaVersion");
  requireName(policy.version, "policy.version");
  requireTime(policy.decisionIntervalMs, "policy.decisionIntervalMs");
  if (policy.decisionIntervalMs === 0n) {
    throw new DomainValidationError("policy.decisionIntervalMs", "must be positive");
  }
  for (const key of [
    "hungerPerInterval",
    "wetnessPerInterval",
    "dryingPerInterval",
    "hungerWeight",
    "shelterWeight",
  ] as const) {
    requireBasisPoints(policy[key], `policy.${key}`);
  }
  if (Object.hasOwn(policy, "resourcePerception"))
    validateResourcePerception(policy.resourcePerception);
  if (Object.hasOwn(policy, "resourceAccess")) {
    const entries = policy.resourceAccess;
    if (!Array.isArray(entries) || entries.length > 64)
      throw new DomainValidationError("policy.resourceAccess", "expected at most 64 holders");
    const seen = new Set<string>();
    entries.forEach((entry, index) => {
      const path = `policy.resourceAccess[${index}]`;
      if (
        entry === null ||
        typeof entry !== "object" ||
        Object.keys(entry).length !== 2 ||
        !Object.hasOwn(entry, "objectId") ||
        !Object.hasOwn(entry, "mode")
      )
        throw new DomainValidationError(path, "expected objectId and mode");
      requireName(entry.objectId, `${path}.objectId`);
      if (entry.objectId.length > 512 || seen.has(entry.objectId))
        throw new DomainValidationError(
          `${path}.objectId`,
          "holder must be unique and at most 512 characters",
        );
      if (entry.mode !== "share" && entry.mode !== "compete")
        throw new DomainValidationError(`${path}.mode`, "expected share or compete");
      seen.add(entry.objectId);
    });
  }
  if (Object.hasOwn(policy, "confrontations")) validateConfrontations(policy.confrontations);
  if (Object.hasOwn(policy, "ownership")) validateOwnershipPolicy(policy.ownership);
  if (Object.hasOwn(policy, "previewSeedStock")) decodePreviewSeedStock(policy.previewSeedStock);
  if (Object.hasOwn(policy, "boundaryExchanges"))
    validateBoundaryExchanges(policy.boundaryExchanges);
  if (Object.hasOwn(policy, "processes")) validateWorldProcesses(policy.processes);
  if (Object.hasOwn(policy, "surfaces")) validateSurfacePolicy(policy.surfaces);
  if (Object.hasOwn(policy, "environment")) validateEnvironmentPolicy(policy.environment);
  if (Object.hasOwn(policy, "surfaces")) {
    const lightBands = new Set(policy.environment?.phases.map((phase) => phase.lightBand));
    policy.surfaces!.channels.forEach((channel, i) => {
      const recovery = channel.recovery;
      if (recovery.driver !== "rain" && recovery.driver !== "growth") return;
      if (policy.environment === undefined)
        throw new EnvironmentValidationError(
          `policy.surfaces.channels[${i}].recovery.driver`,
          "surface driver requires an environment",
        );
      if (recovery.driver === "growth")
        recovery.lightBands.forEach((band, k) => {
          if (!lightBands.has(band))
            throw new EnvironmentValidationError(
              `policy.surfaces.channels[${i}].recovery.lightBands[${k}]`,
              "growth light band is not a phase light band of the environment",
            );
        });
    });
  }
  if (Object.hasOwn(policy, "ecology")) validateEcologyPolicy(policy.ecology, policy.environment);
  if (Object.hasOwn(policy, "plots")) validatePlots(policy.plots, policy.ecology);
  if (Object.hasOwn(policy, "trading")) validateTradingPolicy(policy.trading);
  validateAmounts(policy, pack.archetypes);
  if (Object.hasOwn(policy, "wellbeing"))
    validateWellbeingPolicy(policy.wellbeing, policy.environment);
  if (Object.hasOwn(policy, "utility")) {
    validateUtilityPolicy(policy.utility, policy.wellbeing);
    const repertoire = policy.utility!.repertoire;
    if (
      repertoire !== undefined &&
      policy.decisionIntervalMs + repertoire.timingJitterMs > MAX_SIM_TIME
    )
      throw new EnvironmentValidationError(
        "policy.utility.repertoire.timingJitterMs",
        "decision interval plus timing jitter exceeds simulation-time range",
      );
  }
  if (policy.utility !== undefined && Object.hasOwn(policy.utility, "work"))
    validateWorkPolicy(policy.utility.work, policy);
  if (Object.hasOwn(policy, "lifecycle"))
    validateLifecyclePolicy(policy.lifecycle, policy.wellbeing);
  const familySafety = policy.utility?.familySafety;
  if (familySafety !== undefined) {
    if (policy.lifecycle === undefined)
      throw new EnvironmentValidationError(
        "policy.utility.familySafety",
        "family safety requires lifecycle",
      );
    const stages = new Set(
      policy.lifecycle.kinds.flatMap((kind) => kind.stages.map((stage) => stage.name)),
    );
    for (const [i, stage] of familySafety.dependentStages.entries())
      if (!stages.has(stage))
        throw new EnvironmentValidationError(
          `policy.utility.familySafety.dependentStages[${i}]`,
          "unknown lifecycle stage",
        );
  }
}

/**
 * The physical world state: everything but the actors' private cognition (`scriptedCognition`, class
 * `private_cognition`). State hashes cover this view, so a reader that cannot read private cognition
 * still reproduces them by replay (issue 483, Wave 6 §2 amendment).
 */
export function physicalWorldState(state: WorldState): WorldState {
  if (!Object.hasOwn(state, "scriptedCognition") && !Object.hasOwn(state, "confrontationMemories"))
    return state;
  const { scriptedCognition: _private, confrontationMemories: _encounter, ...physical } = state;
  return physical;
}

const ownedFrozenValues = new WeakSet<object>();
const isOwnedFrozen = (value: object): boolean => ownedFrozenValues.has(value);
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
const validatedPromises = new WeakSet<object>();
const validatedParts = new WeakMap<object, WeakSet<object>>();

function ownCanonicalCollection<K extends "spatialFrames" | "spatialRegions" | "anchorGraphs">(
  state: WorldState,
  key: K,
  known: WeakSet<object>,
): WorldState[K] | undefined {
  const value = Object.getOwnPropertyDescriptor(state, key)?.value;
  return value !== undefined && known.has(value) ? value : undefined;
}

const validateStateGames: (value: unknown) => void = validateGamesState;
const validateStateCommons = (value: unknown) => validateCommonsState(value, "state.commons");

function validateOwnedPart<T>(value: T, validate: (value: T) => unknown): void {
  const known = validatedParts.get(validate);
  if (value !== null && typeof value === "object" && known?.has(value)) return;
  validate(value);
  checkedRecords += recordCount(value);
  if (value !== null && typeof value === "object" && ownedFrozenValues.has(value)) {
    if (known !== undefined) known.add(value);
    else validatedParts.set(validate, new WeakSet([value]));
  }
}

/** The records in a part of the state: the entries of its lists, or itself when it has none. */
function recordCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value === null || typeof value !== "object") return 1;
  const lists = Object.values(value).filter(Array.isArray);
  return lists.length === 0 ? 1 : lists.reduce((count, list) => count + list.length, 0);
}

/** A pending promise was made by `time` and is not past its deadline. */
function validatePromisesAt(promises: readonly WorldPromise[], time: SimTimeMs): void {
  for (const [index, promise] of promises.entries())
    if (promise.createdAt > time || promise.deadline < time)
      throw new DomainValidationError(`state.promises[${index}].deadline`, "invalid promise");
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
  if (Object.hasOwn(state, "promises")) {
    if (!Array.isArray(state.promises)) validateWorldPromises(state.promises);
    const ids = new Set<string>();
    for (const [index, promise] of state.promises!.entries()) {
      if (!validatedPromises.has(promise)) {
        validateWorldPromise(promise, index);
        checkedRecords += 1;
        if (ownedFrozenValues.has(promise)) validatedPromises.add(promise);
      }
      if (ids.has(promise.promiseId))
        throw new DomainValidationError(`state.promises[${index}].promiseId`, "invalid promise");
      ids.add(promise.promiseId);
    }
    validatePromisesAt(state.promises!, state.simulationTime);
  }
  if (Object.hasOwn(state, "exchanges")) validateOwnedPart(state.exchanges, validateExchanges);
  if (Object.hasOwn(state, "lifts")) validateOwnedPart(state.lifts, validateLifts);
  if (Object.hasOwn(state, "confrontations")) validateConfrontationState(state.confrontations);
  if (Object.hasOwn(state, "confrontationMemories"))
    validateConfrontationMemories(state.confrontationMemories);
  if (Object.hasOwn(state, "boundaryExchanges"))
    validateOwnedPart(state.boundaryExchanges, validateBoundaryExchangeState);
  if (Object.hasOwn(state, "plots")) validateOwnedPart(state.plots, validatePlotState);
  if (Object.hasOwn(state, "orders")) {
    validateOwnedPart(state.orders, validateOrders);
    validateOrdersAt(state.orders!, state.simulationTime);
  }
  if (Object.hasOwn(state, "claims")) validateOwnedPart(state.claims, validateWorldClaims);
  if (Object.hasOwn(state, "trades")) validateOwnedPart(state.trades, validateTradeState);
  if (Object.hasOwn(state, "commons")) validateOwnedPart(state.commons, validateStateCommons);
  if (Object.hasOwn(state, "visitors")) {
    for (const body of state.visitors!) validateOwnedPart(body, validateVisitorBody);
    validateOwnedPart(state.visitors!, validateVisitorOrder);
  }
  if (Object.hasOwn(state, "games")) validateOwnedPart(state.games, validateStateGames);
  if (Object.hasOwn(state, "processes"))
    validateOwnedPart(state.processes, validateWorldProcessState);
  if (Object.hasOwn(state, "surfaces")) validateOwnedPart(state.surfaces, validateSurfaceState);
  if (Object.hasOwn(state, "environment"))
    validateOwnedPart(state.environment, validateEnvironmentState);
  if (Object.hasOwn(state, "ecology")) validateOwnedPart(state.ecology, validateEcologyState);
  if (Object.hasOwn(state, "wellbeing")) validateOwnedPart(state.wellbeing, validateWellbeingState);
  if (Object.hasOwn(state, "scriptedCognition"))
    validateOwnedPart(state.scriptedCognition, validateScriptedCognition);
  if (Object.hasOwn(state, "lifecycle")) validateOwnedPart(state.lifecycle, validateLifecycleState);
  uniqueNames(
    state.spatialFrames.map((frame) => frame.frameId),
    "state.spatialFrames",
  );
  uniqueNames(
    state.entities.map((entity) => entity.objectId),
    "state.entities",
  );
  validateComponentIdentities(state);
  validateStructuralRelationships(state);
  if (state.successorPolicy) {
    requireName(state.successorPolicy.policyRef, "state.successorPolicy.policyRef");
    requireName(state.successorPolicy.rule, "state.successorPolicy.rule");
  }
  if (state.assetBindings) {
    uniqueNames(
      state.assetBindings.map((binding) => binding.bindingId),
      "state.assetBindings",
    );
    const subjects = new Set<string>(state.entities.map((entity) => entity.objectId));
    for (const binding of state.assetBindings) {
      requireName(binding.assetId, "state.assetBindings.assetId");
      if (!subjects.has(binding.subjectId))
        throw new DomainValidationError("state.assetBindings.subjectId", "missing entity");
    }
  }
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
  checkedRecords +=
    (state.assetBindings?.length ?? 0) + (state.structuralRelationships?.length ?? 0);
  if (ownedFrozenValues.has(state)) validatedOwnedStates.add(state);
}

let checkedRecords = 0;
/**
 * How many things, bindings, relationships, promises and records of a state this process has
 * checked so far. The difference over a call is what the call checked, whatever the machine.
 */
export function checkedStateRecords(): number {
  return checkedRecords;
}

/** One thing against its own rules and against the shelter, target, frame and regions it names. */
function validateEntity(state: WorldState, entity: WorldEntity, entityIndex: number): void {
  checkedRecords += 1;
  const knownFrame = validatedEntities.get(entity);
  const known =
    knownFrame !== undefined &&
    knownFrame ===
      state.spatialFrames.find((candidate) => candidate.frameId === entity.pose.frameId);
  const frame = known ? knownFrame : validateEntityShape(state, entity);
  if (entity.needs !== undefined && entity.needs.integratedAt > state.simulationTime)
    throw new DomainValidationError(
      "entity.needs.integratedAt",
      "must not exceed the state simulation time",
    );
  if (!known) {
    validateEntityNeedRemainders(entity);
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
  if (entity.made !== undefined && (entity.made !== true || entity.resource === undefined))
    throw new DomainValidationError("entity.made", "only an amount is made by an act");
  if (entity.partOf !== undefined) {
    requireName(entity.partOf, "entity.partOf");
    if (entity.made !== true)
      throw new DomainValidationError("entity.partOf", "only an act divides an amount");
  }
  if (entity.individual !== undefined) {
    validateOwnedPart(entity.individual, individualSchema.parse);
    if ((entity.resource?.quantity ?? 2) > 1)
      throw new DomainValidationError("entity.individual", "an individual is an amount of one");
  }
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
  if (entity.useCondition !== undefined)
    validateOwnedPart(entity.useCondition, useConditionSchema.parse);
  if (entity.heldBy !== undefined) validateOwnedPart(entity.heldBy, holderSchema.parse);
  if (entity.ownership !== undefined) validateOwnedPart(entity.ownership, ownershipSchema.parse);
  if (entity.knowHow !== undefined) validateOwnedPart(entity.knowHow, knowHowSchema.parse);
  if (entity.tiredUntil !== undefined) tiredUntilSchema.parse(entity.tiredUntil);
  if (entity.burning !== undefined && entity.burning !== true)
    throw new DomainValidationError("entity.burning", "must be true or absent");
  if (entity.physics !== undefined) validateOwnedPart(entity.physics, physicsSchema.parse);
  if (entity.scriptedConversationLines !== undefined)
    conversationModeSchema.parse({
      mode: entity.conversationMode,
      scriptedLines: entity.scriptedConversationLines,
    });
  if (entity.needs !== undefined) {
    requireBasisPoints(entity.needs.hunger, "entity.needs.hunger");
    requireBasisPoints(entity.needs.wetness, "entity.needs.wetness");
    requireTime(entity.needs.integratedAt, "entity.needs.integratedAt");
  }
  return frame;
}

function validateEntityNeedRemainders(entity: WorldEntity): void {
  if (entity.needs !== undefined) {
    for (const name of ["hungerRemainder", "wetnessRemainder"] as const) {
      if (typeof entity.needs[name] !== "bigint" || entity.needs[name] < 0n) {
        throw new DomainValidationError(`entity.needs.${name}`, "must be a nonnegative bigint");
      }
    }
    if (
      entity.needs.hungerRemainder >= MAX_SIM_TIME ||
      entity.needs.wetnessRemainder >= MAX_SIM_TIME * 100_000_000n
    ) {
      throw new DomainValidationError(
        "entity.needs.remainder",
        "exceeds any supported integration denominator",
      );
    }
  }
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

/** A part of the state whose records are checked apart: its check, record id and longest list. */
interface StatePart {
  readonly validate: (value: never) => unknown;
  readonly id: (record: never) => unknown;
  readonly limit: number;
}
const statePart = <T>(
  validate: (value: unknown) => unknown,
  id: (record: T) => unknown,
  limit: number,
): StatePart => ({ validate, id, limit });
const byObjectId = (record: { readonly objectId: string } | string) =>
  typeof record === "string" ? record : record.objectId;
const STATE_PARTS: Partial<Record<keyof WorldState, StatePart>> = {
  confrontations: statePart(validateConfrontationState, (r: { id: string }) => r.id, 64),
  confrontationMemories: statePart(validateConfrontationMemories, (r: { id: string }) => r.id, 64),
  boundaryExchanges: statePart(
    validateBoundaryExchangeState,
    (r: BoundaryExchangeState) => r.boundaryId,
    64,
  ),
  plots: statePart(validatePlotState, (r: PlotState) => r.plotId, 64),
  claims: statePart(
    // The records that changed: none, when a claim only ended.
    (changed) => {
      if (!Array.isArray(changed) || changed.length > 0) validateWorldClaims(changed);
    },
    (r: WorldClaim) => `${r.place}\u0000${r.id}`,
    Number.POSITIVE_INFINITY,
  ),
  trades: statePart(validateTradeState, (r: TradeOffer) => r.tradeId, MAX_OPEN_TRADES),
  orders: statePart(validateOrders, (r: WorldOrder) => r.orderId, MAX_ORDERS),
  processes: statePart(validateWorldProcessState, (r: WorldProcessState) => r.processId, 64),
  surfaces: statePart(
    validateSurfaceState,
    (r: SurfaceState["zones"][number] | SurfaceState["carried"][number]) =>
      "zoneId" in r ? r.zoneId : `${r.objectId}\u0000${r.channel}`,
    Number.POSITIVE_INFINITY,
  ),
  ecology: statePart(validateEcologyState, byObjectId, MAX_ECOLOGY_ENTRIES),
  wellbeing: statePart(validateWellbeingState, byObjectId, LIFECYCLE_MAX_ENTRIES),
  lifecycle: statePart(validateLifecycleState, byObjectId, LIFECYCLE_MAX_ENTRIES),
  lifts: statePart(
    (changed) => {
      if (Array.isArray(changed) ? changed.length > 0 : changed !== undefined)
        validateLifts(changed);
    },
    (r: Lift) => r.objectId,
    Number.POSITIVE_INFINITY,
  ),
  exchanges: statePart(
    // When one ends, none of those left has changed.
    (changed) => {
      if (Array.isArray(changed) ? changed.length > 0 : changed !== undefined)
        validateExchanges(changed);
    },
    ({ actorId, personaId }: Exchange) => `${actorId}\u0000${personaId}`,
    Number.POSITIVE_INFINITY,
  ),
};

/**
 * The records of `after` that `before` did not hold, each with its neighbours, so a check of the
 * order they stand in still sees every pair the change made. Throws when a new record's id is
 * already taken or the list outgrew its limit.
 */
function changedRecords(before: unknown, after: readonly unknown[], part: StatePart): unknown[] {
  if (before === after) return [];
  const held = new Set(Array.isArray(before) ? before : []);
  if (after.length > part.limit && after.length > held.size)
    throw new DomainValidationError("state", "too many records");
  const changed = after.map((record) => !held.has(record));
  const id = part.id as (record: unknown) => unknown;
  const ids = new Set(after.filter((_, index) => changed[index]).map(id));
  let named = 0;
  for (const record of after) if (ids.has(id(record))) named += 1;
  if (named !== changed.filter(Boolean).length)
    throw new DomainValidationError("state", "record ids must be unique");
  return after.filter((_, at) => changed[at] || changed[at - 1] || changed[at + 1]);
}

/** Checks the records of one part of the state that changed. */
function validateChangedPart(before: unknown, after: unknown, part: StatePart): void {
  const validate = part.validate as (value: unknown) => unknown;
  let changed: unknown = after;
  if (Array.isArray(after)) changed = changedRecords(before, after, part);
  else if (after !== null && typeof after === "object")
    changed = Object.fromEntries(
      Object.entries(after).map(([key, value]) => {
        const prior = (before as Readonly<Record<string, unknown>> | undefined)?.[key];
        // The dead of the lineage are sealed once checked; a new lineage is checked whole.
        return [
          key,
          Array.isArray(value) && key !== "lineage" ? changedRecords(prior, value, part) : value,
        ];
      }),
    );
  validate(changed);
  checkedRecords += recordCount(changed);
}

/** What another thing's own check reads of a shelter or a target (`requireShelter`, `validateAction`). */
const namedSame = (left: WorldEntity, right: WorldEntity): boolean =>
  left.spaceId === right.spaceId &&
  left.pose.frameId === right.pose.frameId &&
  left.pose.frameVersion === right.pose.frameVersion &&
  (left.shelter === undefined) === (right.shelter === undefined) &&
  (left.needs === undefined) === (right.needs === undefined) &&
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

/** The names a change may leave as they were without a check, being checked already. */
const FIXED_KEYS = [
  "schemaVersion",
  "tenantId",
  "worldId",
  "timelineId",
  "partitionId",
  "spatialFrames",
  "anchorGraphs",
  "scriptedCognition",
] as const satisfies readonly (keyof WorldState)[];
const CHANGED_KEYS: ReadonlySet<string> = new Set<keyof WorldState>([
  "revision",
  "simulationTime",
  "weather",
  "promises",
  "structuralRelationships",
  "successorPolicy",
  "assetBindings",
  "spatialRegions",
  "entities",
  "environment",
  "commons",
  ...(Object.keys(STATE_PARTS) as (keyof WorldState)[]),
]);

function validateChange(before: WorldState, next: WorldState, changes: EntityChanges): void {
  if (next.revision !== before.revision && next.revision !== before.revision + 1n)
    throw new DomainValidationError("state.revision", "must follow the state before");
  if (next.simulationTime < before.simulationTime)
    throw new DomainValidationError("state.simulationTime", "must not move backwards");
  requireTime(next.simulationTime, "state.simulationTime");
  if (next.weather !== before.weather)
    requireBasisPoints(next.weather.rainIntensity, "state.weather.rainIntensity");
  if (next.environment !== before.environment)
    validateOwnedPart(next.environment, validateEnvironmentState);
  if (next.commons !== before.commons) validateOwnedPart(next.commons, validateStateCommons);
  if (next.promises !== before.promises || next.simulationTime !== before.simulationTime) {
    const held = new Set(before.promises);
    const added = (next.promises ?? []).filter((promise) => !held.has(promise));
    for (const promise of added) {
      validateWorldPromise(promise, 0);
      checkedRecords += 1;
      if (next.promises!.some((p) => p !== promise && p.promiseId === promise.promiseId))
        throw new DomainValidationError("state.promises", "invalid promise");
    }
    validatePromisesAt(next.promises ?? [], next.simulationTime);
  }
  if (next.orders !== before.orders || next.simulationTime !== before.simulationTime)
    validateOrdersAt(next.orders ?? [], next.simulationTime);
  for (const [key, part] of Object.entries(STATE_PARTS) as [keyof WorldState, StatePart][])
    if (next[key] !== before[key] && Object.hasOwn(next, key))
      validateChangedPart(before[key], next[key], part);
  if (next.claims?.length === 0) validateWorldClaims(next.claims);
  if (next.structuralRelationships !== before.structuralRelationships) {
    const held = new Set(before.structuralRelationships);
    const rows = next.structuralRelationships ?? [];
    const changed = rows.filter((_, at) =>
      [at - 1, at, at + 1].some((near) => rows[near] !== undefined && !held.has(rows[near])),
    );
    validateStructuralRelationships({ structuralRelationships: changed });
    checkedRecords += changed.length;
  }
  if (next.successorPolicy !== before.successorPolicy && next.successorPolicy) {
    requireName(next.successorPolicy.policyRef, "state.successorPolicy.policyRef");
    requireName(next.successorPolicy.rule, "state.successorPolicy.rule");
  }
  if (next.assetBindings !== before.assetBindings) {
    const held = new Set(before.assetBindings);
    for (const binding of next.assetBindings ?? []) {
      if (held.has(binding)) continue;
      checkedRecords += 1;
      requireName(binding.bindingId, "state.assetBindings");
      requireName(binding.assetId, "state.assetBindings.assetId");
      requireEntity(next, binding.subjectId as ObjectId);
      if (next.assetBindings!.some((b) => b !== binding && b.bindingId === binding.bindingId))
        throw new DomainValidationError("state.assetBindings", "names must be unique");
    }
  }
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
function nextWorldState(before: WorldState, candidate: WorldState): WorldState {
  if (!validatedOwnedStates.has(before) || !canonicalOwnedStates.has(before))
    return createWorldState(candidate);
  const own = ownChanged(before.entities, candidate.entities);
  const copied = frozenCopy(own === undefined ? candidate : { ...candidate, entities: own.list });
  if (
    own === undefined ||
    !ownedFrozenValues.has(copied) ||
    FIXED_KEYS.some((key) => copied[key] !== before[key]) ||
    Object.keys(copied).some(
      (key) =>
        !CHANGED_KEYS.has(key) &&
        copied[key as keyof WorldState] !== before[key as keyof WorldState],
    ) ||
    // The last exchange to end, claim and lift take their field with them.
    Object.keys(before).some(
      (key) =>
        key !== "exchanges" && key !== "claims" && key !== "lifts" && !Object.hasOwn(copied, key),
    )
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
    "tenantId" | "worldId" | "timelineId" | "partitionId" | "revision" | "simulationTime"
  >,
  event: WorldEvent,
): Pick<WorldState, "revision" | "simulationTime"> {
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
  return { revision: state.revision + 1n, simulationTime: event.simulationTime };
}

function requireNoPayload(event: WorldEvent): void {
  if (Object.keys(event.payload).length !== 0)
    throw new DomainValidationError("event.payload", "time advance has no payload fields");
}

/**
 * What `time.advanced` changes of a state, from the state's own fields alone: time moving on changes
 * no thing or record, and only an open promise is bounded by it. `reduceWorldEvent` gives the same.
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
    | "promises"
    | "orders"
  >,
  event: Extract<WorldEvent, { type: "time.advanced" }>,
): Pick<WorldState, "revision" | "simulationTime"> {
  const advanced = advancedBy(state, event);
  requireNoPayload(event);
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

/** `state` without the lifts of what `event` takes elsewhere or puts away: nobody lifts it there. */
function liftsAfter(state: WorldState, event: WorldEvent): WorldState {
  if (state.lifts === undefined) return state;
  switch (event.type) {
    case "entity.relocated":
    case "containment.put":
    case "movement.portal-crossed":
      return withoutLiftsBy(state, [event.payload.objectId]);
    case "character.arrived":
      return withoutLiftsBy(state, [event.payload.objectId, ...(event.payload.along ?? [])]);
    case "order.moved":
      return withoutLiftsBy(state, event.payload.moved);
    case "order.tried":
      return withoutLiftsBy(state, event.payload.fetched ? [event.payload.fetched] : []);
    case "social.promise-kept":
      return event.payload.task === undefined
        ? state
        : withoutLiftsBy(state, taskBodies(event.payload, state.entities));
    default:
      return state;
  }
}

/** `state` without the lifts of any of `ids`, whether they are lifted or lift. */
const withoutLiftsBy = (state: WorldState, ids: Iterable<string>): WorldState =>
  [...ids].reduce(
    (left, id) =>
      withoutLiftsOf(withoutLiftsOf(left, { person: characterHolder(id as ObjectId) }), {
        objectId: id,
      }),
    state,
  );

/**
 * `reduceWorldEvent` when `state` is only a place of a larger world: `elsewhere` is what that world
 * holds outside it, which a birth counts and asks.
 */
export function reducePlaceEvent(
  state: WorldState,
  event: WorldEvent,
  elsewhere: Elsewhere,
): WorldState {
  validateWorldState(state);
  const advanced = liftsAfter({ ...state, ...advancedBy(state, event) }, event);
  switch (event.type) {
    case "confrontation.started":
    case "confrontation.opened":
    case "confrontation.resolved":
      return nextWorldState(state, { ...advanced, ...reduceConfrontation(state, event) });
    case "character.turned":
    case "character.called":
    case "character.left":
    case "character.arrived":
    case "exchange.opened":
    case "exchange.ended": {
      const { exchanges: _exchanges, ...rest } = advanced;
      return nextWorldState(state, { ...rest, ...reduceCharacterEvent(state, event) });
    }
    case "person.learned":
    case "person.worked":
    case "lift.asked":
    case "lift.answered":
    case "lift.raised":
    case "lift.carried":
    case "lift.set-down":
      return nextWorldState(state, reducePersonEvent(advanced, event));
    case "asset.unbound": {
      const existing = state.assetBindings ?? [];
      const bindings = existing.filter((item) => item.bindingId !== event.payload.bindingId);
      if (bindings.length === existing.length)
        throw new DomainValidationError("event.payload.bindingId", "binding does not exist");
      return nextWorldState(state, { ...advanced, assetBindings: bindings });
    }
    case "asset.bound":
    case "asset.rebound": {
      const bindings = state.assetBindings ?? [];
      const exists = bindings.some((binding) => binding.bindingId === event.payload.bindingId);
      if (
        findEntity(state.entities, event.payload.subjectId) === undefined ||
        (event.type === "asset.bound" ? exists : !exists)
      )
        throw new DomainValidationError(
          "event.payload",
          "asset binding requires its declared identity and an existing entity",
        );
      return nextWorldState(state, {
        ...advanced,
        assetBindings: [
          ...bindings.filter((binding) => binding.bindingId !== event.payload.bindingId),
          event.payload,
        ].sort((a, b) => compareNames(a.bindingId, b.bindingId)),
      });
    }
    // The rule pass selects the effective declaration from the ordered journal.
    case "rule.authored":
      return nextWorldState(state, advanced);
    case "relationship.authored":
      return nextWorldState(state, {
        ...advanced,
        structuralRelationships: applyStructuralRelationship(state, event.payload),
      });
    case "component.authored":
      return nextWorldState(state, {
        ...advanced,
        entities: applyAuthoredComponent(state, event.payload),
      });
    case "policy.successor-referenced":
      if (!state.lifecycle)
        throw new DomainValidationError("state.lifecycle", "lifecycle required");
      return nextWorldState(state, { ...advanced, successorPolicy: event.payload });
    case "policy.successor-unreferenced":
      if (!state.lifecycle || event.payload.slot !== "lifecycle.successor")
        throw new DomainValidationError("event.payload.slot", "lifecycle successor required");
      return nextWorldState(state, { ...advanced, successorPolicy: null });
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
    case "social.promised": {
      validateWorldPromises([event.payload]);
      if (
        event.payload.createdAt !== event.simulationTime ||
        // A visitor's own act records what a character promised to do for them.
        (event.payload.task === undefined &&
          event.attribution.effectiveActorId !== event.payload.promisorId) ||
        state.promises?.some((p) => p.promiseId === event.payload.promiseId)
      )
        throw new DomainValidationError("event.payload", "invalid promise creation");
      requireEntity(state, event.payload.promisorId);
      if (event.payload.task === undefined) requireEntity(state, event.payload.recipientId);
      return nextWorldState(state, {
        ...advanced,
        promises: [...(state.promises ?? []), event.payload].sort((a, b) =>
          compareNames(a.promiseId, b.promiseId),
        ),
      });
    }
    case "social.promise-kept":
    case "social.promise-broken":
    case "social.promise-expired": {
      const promise = state.promises?.find((p) => p.promiseId === event.payload.promiseId);
      if (
        promise === undefined ||
        !samePromise(promise, event.payload) ||
        (event.type === "social.promise-expired" ||
        (event.type === "social.promise-kept" && promise.task !== undefined)
          ? event.simulationTime !== promise.deadline
          : event.simulationTime >= promise.deadline ||
            event.attribution.effectiveActorId !== promise.promisorId)
      )
        throw new DomainValidationError(
          "event.payload",
          "promise outcome requires its pending commitment",
        );
      const { task } = promise;
      const gone =
        task && event.type === "social.promise-kept" ? taskDone(state, promise) : state.entities;
      if (gone === undefined)
        throw new DomainValidationError("event.payload.task", "the promised act is not possible");
      return nextWorldState(state, {
        ...advanced,
        entities: gone,
        promises: state.promises!.filter((p) => p !== promise),
      });
    }
    case "order.given":
    case "order.moved":
    case "order.told":
    case "order.tried":
    case "order.held":
    case "order.stopped":
    case "order.arrived":
    case "order.reported":
      return nextWorldState(state, { ...advanced, ...reduceOrderEvent(state, event) });
    case "social.waited":
    case "social.refused":
    case "social.told":
    case "social.taught":
    case "social.lead-offered":
    case "social.lead-followed":
    case "social.demonstrated":
      return nextWorldState(state, advanced);
    case "surface.interacted":
      requireEntity(state, event.payload.actorId);
      return nextWorldState(state, { ...advanced, surfaces: reduceSurfaceEvent(state, event) });
    case "surface.band-crossed":
    case "surface.carried-drained":
    case "surface.repaired":
      return nextWorldState(state, { ...advanced, surfaces: reduceSurfaceEvent(state, event) });
    case "boundary.departed":
    case "boundary.returned":
      requireEntity(state, event.payload.actorId);
      return nextWorldState(state, advanced);
    case "resource.boundary-exchanged": {
      const payload = event.payload;
      const entry = state.boundaryExchanges?.find(
        (value) => value.boundaryId === payload.boundaryId,
      );
      const holder = requireEntity(state, payload.objectId);
      if (
        entry === undefined ||
        holder.resource?.kind !== payload.kind ||
        !Number.isSafeInteger(payload.quantity) ||
        payload.quantity <= 0 ||
        (payload.direction !== "import" && payload.direction !== "export") ||
        event.attribution.effectiveActorId !== payload.actorId
      )
        throw new DomainValidationError("event.boundaryId", "invalid boundary exchange");
      const key = payload.direction === "import" ? "supplyRemaining" : "absorbRemaining";
      if (entry[key] < payload.quantity)
        throw new DomainValidationError("event.quantity", "exhausted boundary exchange");
      const entities = withEntities(state.entities, [
        [
          holder.objectId,
          {
            ...holder,
            resource: {
              ...holder.resource!,
              quantity:
                holder.resource!.quantity +
                (payload.direction === "import" ? payload.quantity : -payload.quantity),
            },
          },
        ],
      ]);
      const next = {
        ...advanced,
        boundaryExchanges: state.boundaryExchanges!.map((value) =>
          value === entry ? { ...value, [key]: value[key] - payload.quantity } : value,
        ),
        entities,
        ...withEcology(
          settleArrivals(state.ecology, state.entities, entities, event.simulationTime),
        ),
      };
      return nextWorldState(state, withoutSpent(next, [payload.objectId]));
    }
    case "resource.boundary-paid": {
      const payload = event.payload;
      const entry = state.boundaryExchanges?.find(
        (value) => value.boundaryId === payload.boundaryId,
      );
      const holder = requireEntity(state, payload.objectId);
      if (
        entry?.purseRemaining === undefined ||
        holder.resource?.kind !== payload.kind ||
        !Number.isSafeInteger(payload.quantity) ||
        payload.quantity <= 0 ||
        !Number.isSafeInteger(holder.resource.quantity + payload.quantity) ||
        event.attribution.effectiveActorId !== payload.actorId
      )
        throw new DomainValidationError("event.boundaryId", "invalid boundary payment");
      if (payload.purseRemaining !== entry.purseRemaining - payload.quantity)
        throw new DomainValidationError("event.purseRemaining", "a payment debits the purse");
      if (payload.purseRemaining < 0)
        throw new DomainValidationError("event.quantity", "exhausted boundary purse");
      const entities = withEntities(state.entities, [
        [
          holder.objectId,
          {
            ...holder,
            resource: {
              ...holder.resource!,
              quantity: holder.resource!.quantity + payload.quantity,
            },
          },
        ],
      ]);
      return nextWorldState(state, {
        ...advanced,
        boundaryExchanges: state.boundaryExchanges!.map((value) =>
          value === entry ? { ...value, purseRemaining: payload.purseRemaining } : value,
        ),
        entities,
        ...withEcology(
          settleArrivals(state.ecology, state.entities, entities, event.simulationTime),
        ),
      });
    }
    case "trade.offered": {
      const payload = event.payload;
      requireEntity(state, payload.actorId as ObjectId);
      if ("toActorId" in payload) requireEntity(state, payload.toActorId as ObjectId);
      if (
        state.trades === undefined ||
        state.trades.some((entry) => entry.tradeId === payload.tradeId) ||
        ("toActorId" in payload && payload.actorId === payload.toActorId) ||
        event.attribution.effectiveActorId !== payload.actorId
      )
        throw new DomainValidationError("event.tradeId", "invalid trade offer");
      const trades = withTrade(state.trades, payload);
      validateTradeState(trades);
      return nextWorldState(state, { ...advanced, trades });
    }
    case "trade.settled":
    case "trade.declined":
    case "trade.withdrawn": {
      const payload = event.payload;
      const open = state.trades?.find((entry) => entry.tradeId === payload.tradeId);
      const settled = event.type === "trade.withdrawn" ? undefined : event.payload;
      const party =
        settled === undefined
          ? open !== undefined && "actorId" in open && open.actorId === payload.actorId
          : open !== undefined &&
            "toActorId" in open &&
            open.toActorId === payload.actorId &&
            ("offererActorId" in settled
              ? "actorId" in open && open.actorId === settled.offererActorId
              : "personaId" in open && open.personaId === settled.offererPersonaId);
      if (open === undefined || !party || event.attribution.effectiveActorId !== payload.actorId)
        throw new DomainValidationError("event.tradeId", "invalid trade settlement");
      return nextWorldState(state, {
        ...advanced,
        trades: state.trades!.filter((entry) => entry !== open),
      });
    }
    case "plot.granted": {
      const payload = event.payload;
      const cursor = state.plots?.find((entry) => entry.plotId === payload.plotId);
      requireEntity(state, payload.granteeActorId);
      if (cursor === undefined || payload.granteeActorId === payload.actorId)
        throw new DomainValidationError("event.plotId", "invalid plot grant");
      const grants = cursor.grants.filter((entry) => entry.actorId !== payload.granteeActorId);
      if (payload.uses.length > 0)
        grants.push({ actorId: payload.granteeActorId, uses: payload.uses });
      grants.sort((left, right) =>
        left.actorId === right.actorId ? 0 : left.actorId < right.actorId ? -1 : 1,
      );
      const plots = state.plots!.map((entry) => (entry === cursor ? { ...entry, grants } : entry));
      validatePlotState(plots);
      return nextWorldState(state, { ...advanced, plots });
    }
    case "plot.claimed": {
      const { plotId, actorId } = event.payload;
      const cursor = state.plots?.find((entry) => entry.plotId === plotId);
      requireEntity(state, actorId);
      if (cursor === undefined || cursor.holderPersonaId || cursor.holderActorId)
        throw new DomainValidationError("event.plotId", "invalid plot claim");
      const plots = state.plots!.map((entry) =>
        entry === cursor ? { ...entry, holderActorId: actorId } : entry,
      );
      validatePlotState(plots);
      return nextWorldState(state, { ...advanced, plots });
    }
    case "claim.tended": {
      const { plotId, actorId, act, ...term } = event.payload;
      if (state.plots?.some((entry) => entry.plotId === plotId) !== true)
        throw new DomainValidationError("event.plotId", "invalid tended claim");
      const tended = { tendedAt: event.simulationTime, tendedBy: actorId, act };
      return nextWorldState(
        state,
        withClaims(
          advanced,
          tendedClaims(state.claims, { place: "plot", id: plotId, ...tended }, term),
        ),
      );
    }
    case "plot.released":
    case "claim.lapsed": {
      const payload = event.payload;
      if (event.type === "claim.lapsed") {
        const lapsed = event.payload;
        const id =
          lapsed.place === "plot"
            ? lapsed.plotId
            : lapsed.place === "space"
              ? lapsed.spaceId
              : lapsed.objectId;
        const claim = claimOn(state, lapsed.place, id);
        if (
          claim === undefined ||
          claim.deadline > event.simulationTime ||
          claim.tendedAt !== lapsed.tendedAt ||
          claim.tendedBy !== lapsed.tendedBy ||
          claim.act !== lapsed.act
        )
          throw new DomainValidationError("event.payload", "only an untended claim lapses");
        if (lapsed.place === "thing")
          return nextWorldState(state, lapseOwnership(advanced, id as ObjectId));
        if (lapsed.place === "space")
          return nextWorldState(state, {
            ...withClaims(advanced, endedClaims(state.claims, "space", id)),
            commons: endCommonsClaim(
              state.commons ?? createEmptyCommons(),
              id,
              lapsed.standing as CommonsStanding,
            ),
          });
      }
      const { plotId, objectId, standing, lost } = payload as Extract<
        typeof payload,
        { plotId: string }
      >;
      const food = findEntity(state.entities, objectId)?.resource?.quantity;
      if ((lost?.quantity ?? 0) !== (standing === "restarts" ? (food ?? 0) : 0))
        throw new DomainValidationError("event.lost", "a restarted crop loses all its food");
      const ended = endPlotClaim(advanced, plotId, objectId, standing as PlotStanding);
      validatePlotState(ended.plots);
      return nextWorldState(state, ended);
    }
    case "plot.watered": {
      const payload = event.payload;
      const ecology = requireEcology(state);
      const plant = ecology.plants.find((entry) => entry.objectId === payload.plantId);
      const holder = requireEntity(state, payload.fromObjectId);
      if (
        state.plots?.some((entry) => entry.plotId === payload.plotId) !== true ||
        plant === undefined ||
        plant.integratedAt !== event.simulationTime
      )
        throw new DomainValidationError("event.plantId", "invalid plot watering");
      requireBasisPoints(payload.wetness, "event.wetness");
      if (payload.wetness < plant.wetness)
        throw new DomainValidationError("event.wetness", "watering cannot dry a plant");
      if (
        !Number.isSafeInteger(payload.quantity) ||
        payload.quantity <= 0 ||
        holder.resource?.kind !== "water" ||
        holder.resource.quantity < payload.quantity
      )
        throw new DomainValidationError("event.quantity", "expected held water units");
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [
            holder.objectId,
            {
              ...holder,
              resource: {
                ...holder.resource!,
                quantity: holder.resource!.quantity - payload.quantity,
              },
            },
          ],
        ]),
        ecology: {
          ...ecology,
          plants: ecology.plants.map((entry) =>
            // At the cap the remainder clears, as `integrateNeedsWith` does at saturation.
            entry === plant
              ? {
                  ...entry,
                  wetness: payload.wetness,
                  ...(payload.wetness === 10000 ? { wetnessRemainder: 0n } : {}),
                }
              : entry,
          ),
        },
      });
    }
    case "plot.cleared":
    case "plot.planted":
    case "plot.seeds-gathered": {
      const payload = event.payload;
      const cursor = state.plots?.find((entry) => entry.plotId === payload.plotId);
      const ecology = requireEcology(state);
      const plant = ecology.plants.find((entry) => entry.objectId === payload.plantId);
      if (cursor === undefined || plant === undefined)
        throw new DomainValidationError("event.plotId", `invalid ${event.type}`);
      const { seeds = 0, fallow, ...rest } = cursor;
      const withPlot = (next: PlotState, plants = ecology.plants) => {
        const plots = state.plots!.map((entry) => (entry === cursor ? next : entry));
        validatePlotState(plots);
        return nextWorldState(state, { ...advanced, plots, ecology: { ...ecology, plants } });
      };
      if (event.type === "plot.seeds-gathered") {
        const quantity = (payload as { quantity: number }).quantity;
        if (
          !Number.isSafeInteger(quantity) ||
          quantity <= 0 ||
          !Number.isSafeInteger(seeds + quantity)
        )
          throw new DomainValidationError("event.quantity", "expected gathered seed");
        return withPlot({ ...cursor, seeds: seeds + quantity });
      }
      if (event.type === "plot.cleared") {
        if (fallow === true || (requireEntity(state, payload.plantId).resource?.quantity ?? 0) > 0)
          throw new DomainValidationError("event.plotId", "only a planted, spent plot clears");
        return withPlot({ ...cursor, fallow: true });
      }
      if (fallow !== true || seeds < 1 || plant.integratedAt !== event.simulationTime)
        throw new DomainValidationError(
          "event.plotId",
          "only a settled, fallow plot with seed plants",
        );
      return withPlot(
        seeds > 1 ? { ...rest, seeds: seeds - 1 } : rest,
        ecology.plants.map((entry) =>
          entry === plant ? { ...entry, stage: 0, growingMs: 0n } : entry,
        ),
      );
    }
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
            resource: {
              ...holder.resource!,
              quantity: holder.resource!.quantity + (granted ? 1 : -1) * payload.quantity,
            },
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
    case "process.command-attempted": {
      const index =
        state.processes?.findIndex((entry) => entry.processId === event.payload.processId) ?? -1;
      if (index < 0 || state.processes![index]!.nextAt !== event.simulationTime)
        throw new DomainValidationError("event.processId", "process occurrence is not due");
      return nextWorldState(state, {
        ...advanced,
        processes: state.processes!.map((entry, at) =>
          at === index ? { ...entry, nextAt: event.payload.nextAt } : entry,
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
      if (entity.needs === undefined)
        throw new DomainValidationError("event.objectId", "entity has no needs component");
      requireBasisPoints(event.payload.hunger, "event.hunger");
      requireBasisPoints(event.payload.wetness, "event.wetness");
      if (
        event.payload.integratedAt !== event.simulationTime ||
        event.payload.integratedAt < entity.needs.integratedAt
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
              needs: {
                hunger: event.payload.hunger,
                wetness: event.payload.wetness,
                integratedAt: event.payload.integratedAt,
                hungerRemainder: event.payload.hungerRemainder,
                wetnessRemainder: event.payload.wetnessRemainder,
              },
            },
          ],
        ]),
      });
    }
    case "routine.selected": {
      const entity = requireEntity(state, event.payload.objectId);
      validateAction(state, entity, event.payload.action);
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [
            entity.objectId,
            {
              ...entity,
              selectedAction: event.payload.action,
            },
          ],
        ]),
      });
    }
    case "time.advanced":
      requireNoPayload(event);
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
        ...(event.payload.object.needs === undefined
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
                          thirst: 0,
                          thirstRemainder: 0n,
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
    case "ownership.passed":
      return nextWorldState(state, applyOwnershipPass(advanced, event.payload));
    case "ownership.allowed":
      return nextWorldState(state, applyOwnershipConsent(advanced, event.payload));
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
          return [
            id,
            {
              ...entity,
              resource: { ...entity.resource, quantity: entity.resource.quantity + amount },
            },
          ];
        }),
      );
      const fromId = event.type === "resource.transferred" ? event.payload.fromObjectId : undefined;
      const toId = event.type === "resource.transferred" ? event.payload.toObjectId : undefined;
      const inherited =
        fromId === undefined
          ? undefined
          : state.ecology?.perishables.find((entry) => entry.objectId === fromId)?.arrivedAt;
      const next = {
        ...advanced,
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
    case "amount.divided":
    case "amount.joined":
    case "amount.made":
    case "amount.settled": {
      const made =
        event.type === "amount.divided"
          ? event.payload.objectId
          : event.type === "amount.made" && event.payload.made.archetypeId !== undefined
            ? event.payload.made.objectId
            : undefined;
      if (made !== undefined && elsewhere.holds(made))
        throw new DomainValidationError("event.objectId", "not a new amount");
      return nextWorldState(state, changeAmounts(advanced, event));
    }
    case "resource.weather-integrated": {
      const entity = requireEntity(state, event.payload.objectId);
      const ecology = requireEcology(state);
      const entry = ecology.waterHolders?.find(
        (candidate) => candidate.objectId === entity.objectId,
      );
      const { collected, evaporated, integratedAt, collectionRemainder, evaporationRemainder } =
        event.payload;
      if (
        entry === undefined ||
        entity.resource?.kind !== "water" ||
        integratedAt !== event.simulationTime ||
        integratedAt <= entry.integratedAt ||
        !Number.isSafeInteger(collected) ||
        collected < 0 ||
        !Number.isSafeInteger(evaporated) ||
        evaporated < 0
      )
        throw new DomainValidationError("event", "invalid weather integration");
      const quantity = BigInt(entity.resource.quantity) + BigInt(collected) - BigInt(evaporated);
      if (quantity < 0n || quantity > BigInt(Number.MAX_SAFE_INTEGER))
        throw new DomainValidationError("event", "invalid weather inventory");
      return nextWorldState(state, {
        ...advanced,
        entities: withEntities(state.entities, [
          [
            entity.objectId,
            { ...entity, resource: { ...entity.resource!, quantity: Number(quantity) } },
          ],
        ]),
        ecology: {
          ...ecology,
          waterHolders: ecology.waterHolders!.map((candidate) =>
            candidate.objectId !== entity.objectId
              ? candidate
              : { ...candidate, collectionRemainder, evaporationRemainder, integratedAt },
          ),
        },
      });
    }
    case "resource.appeared": {
      const entity = requireEntity(state, event.payload.objectId);
      if (!Number.isSafeInteger(event.payload.quantity) || event.payload.quantity <= 0)
        throw new DomainValidationError("event.quantity", "expected positive material units");
      if (entity.resource === undefined || entity.resource.kind !== event.payload.kind)
        throw new DomainValidationError("event.kind", "incompatible resource");
      if (entity.resource.quantity > Number.MAX_SAFE_INTEGER - event.payload.quantity)
        throw new DomainValidationError("event.quantity", "exceeds the material quantity range");
      const entities = withEntities(state.entities, [
        [
          entity.objectId,
          {
            ...entity,
            resource: {
              ...entity.resource!,
              quantity: entity.resource!.quantity + event.payload.quantity,
            },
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
    case "resource.spoiled": {
      const entity = requireEntity(state, event.payload.objectId);
      if (state.ecology?.perishables.some((entry) => entry.objectId === entity.objectId) !== true)
        throw new DomainValidationError("event.objectId", "not a perishable holder");
      if (
        event.payload.kind !== "food" ||
        entity.resource?.kind !== "food" ||
        entity.resource.quantity <= 0 ||
        event.payload.quantity !== entity.resource.quantity
      )
        throw new DomainValidationError(
          "event.quantity",
          "spoilage removes the whole food quantity",
        );
      const entities = withEntities(state.entities, [
        [
          entity.objectId,
          {
            ...entity,
            resource: { ...entity.resource!, quantity: 0 },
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
    case "growth.stage-changed": {
      const ecology = requireEcology(state);
      const plant = ecology.plants.find((entry) => entry.objectId === event.payload.objectId);
      if (plant === undefined) throw new DomainValidationError("event.objectId", "not a plant");
      if (
        !Number.isSafeInteger(event.payload.stageIndex) ||
        event.payload.stageIndex <= plant.stage ||
        event.payload.stageIndex > 15
      )
        throw new DomainValidationError("event.stageIndex", "must advance the plant stage");
      requireName(event.payload.stageName, "event.stageName");
      let entities = state.entities;
      if (event.payload.yield !== undefined) {
        if (event.payload.stageIndex !== plant.stage + 1)
          throw new DomainValidationError(
            "event.stageIndex",
            "yield must enter the next plant stage",
          );
        const quantity = event.payload.yield.quantity;
        const entity = requireEntity(state, plant.objectId);
        if (!Number.isSafeInteger(quantity) || quantity <= 0 || Object.is(quantity, -0))
          throw new DomainValidationError(
            "event.yield.quantity",
            "expected positive material units",
          );
        if (entity.resource?.kind !== "food")
          throw new DomainValidationError("event.objectId", "a yielding plant must hold food");
        if (entity.resource.quantity > Number.MAX_SAFE_INTEGER - quantity)
          throw new DomainValidationError(
            "event.yield.quantity",
            "exceeds the material quantity range",
          );
        entities = withEntities(state.entities, [
          [
            entity.objectId,
            {
              ...entity,
              resource: { ...entity.resource!, quantity: entity.resource!.quantity + quantity },
            },
          ],
        ]);
      }
      if (event.payload.spoiled !== undefined) {
        const entity = requireEntity(state, plant.objectId);
        if (
          event.payload.yield !== undefined ||
          event.payload.stageIndex !== plant.stage + 1 ||
          entity.resource?.kind !== "food" ||
          entity.resource.quantity <= 0 ||
          event.payload.spoiled.quantity !== entity.resource.quantity
        )
          throw new DomainValidationError(
            "event.spoiled.quantity",
            "a spoiling stage removes all of the plant's food on entering the next stage",
          );
        entities = withEntities(state.entities, [
          [entity.objectId, { ...entity, resource: { ...entity.resource!, quantity: 0 } }],
        ]);
      }
      return nextWorldState(state, {
        ...advanced,
        entities,
        ecology: {
          ...ecology,
          plants: ecology.plants.map((entry) =>
            entry === plant ? { ...entry, stage: event.payload.stageIndex } : entry,
          ),
        },
      });
    }
    case "growth.integrated": {
      const ecology = requireEcology(state);
      const plant = ecology.plants.find((entry) => entry.objectId === event.payload.objectId);
      if (plant === undefined) throw new DomainValidationError("event.objectId", "not a plant");
      requireBasisPoints(event.payload.wetness, "event.wetness");
      if (
        typeof event.payload.growingMs !== "bigint" ||
        event.payload.growingMs < plant.growingMs ||
        typeof event.payload.wetnessRemainder !== "bigint" ||
        event.payload.wetnessRemainder < 0n
      )
        throw new DomainValidationError("event.growingMs", "must integrate forward");
      if (
        event.payload.integratedAt !== event.simulationTime ||
        event.payload.integratedAt < plant.integratedAt
      )
        throw new DomainValidationError(
          "event.integratedAt",
          "must integrate forward through the event simulation time",
        );
      return nextWorldState(state, {
        ...advanced,
        ecology: {
          ...ecology,
          plants: ecology.plants.map((entry) =>
            entry === plant
              ? {
                  ...entry,
                  growingMs: event.payload.growingMs,
                  wetness: event.payload.wetness,
                  wetnessRemainder: event.payload.wetnessRemainder,
                  integratedAt: event.payload.integratedAt,
                }
              : entry,
          ),
        },
      });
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
    case "environment.phase-changed": {
      const record = requireEnvironment(state);
      if (event.simulationTime !== record.nextPhaseBoundary)
        throw new DomainValidationError(
          "event.simulationTime",
          "must equal the next phase boundary",
        );
      const next = {
        ...record,
        phase: event.payload.phase,
        lightBand: event.payload.lightBand,
        nextPhaseBoundary: event.payload.nextPhaseBoundary,
      };
      if (next.nextPhaseBoundary <= event.simulationTime)
        throw new DomainValidationError("event.nextPhaseBoundary", "must lie after the event time");
      validateEnvironmentState(next, "event.environment");
      return nextWorldState(state, { ...advanced, environment: next });
    }
    case "weather.transitioned": {
      const record = requireEnvironment(state);
      if (event.simulationTime !== record.nextWeatherBoundary)
        throw new DomainValidationError(
          "event.simulationTime",
          "must equal the next weather boundary",
        );
      requireBasisPoints(event.payload.rainIntensity, "event.rainIntensity");
      if (
        event.payload.rainChange !==
        classifyRainChange(state.weather.rainIntensity, event.payload.rainIntensity)
      )
        throw new DomainValidationError("event.rainChange", "does not describe the rain change");
      const next = {
        ...record,
        segmentIndex: event.payload.segmentIndex,
        temperatureBand: event.payload.temperatureBand,
        nextWeatherBoundary: event.payload.nextWeatherBoundary,
      };
      if (next.nextWeatherBoundary <= event.simulationTime)
        throw new DomainValidationError(
          "event.nextWeatherBoundary",
          "must lie after the event time",
        );
      validateEnvironmentState(next, "event.environment");
      return nextWorldState(state, {
        ...advanced,
        weather: { rainIntensity: event.payload.rainIntensity },
        environment: next,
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
    }
    case "exposure.threshold-crossed": {
      const entity = requireEntity(state, event.payload.objectId);
      if (entity.needs === undefined)
        throw new DomainValidationError("event.objectId", "entity has no needs component");
      if (!["wet", "uncomfortable"].includes(event.payload.threshold))
        throw new DomainValidationError("event.threshold", "unsupported exposure threshold");
      if (!["entered", "left"].includes(event.payload.direction))
        throw new DomainValidationError("event.direction", "unsupported crossing direction");
      requireBasisPoints(event.payload.wetness, "event.wetness");
      return nextWorldState(state, advanced);
    }
    case "wellbeing.integrated": {
      const { wellbeing, entry } = requireWellbeingEntry(state, event.payload.objectId);
      requireBasisPoints(event.payload.thirst, "event.thirst");
      requireBasisPoints(event.payload.health, "event.health");
      for (const key of ["thirstRemainder", "healthRemainder"] as const)
        if (typeof event.payload[key] !== "bigint" || event.payload[key] < 0n)
          throw new DomainValidationError(`event.${key}`, "must be a nonnegative bigint");
      if (
        event.payload.integratedAt !== event.simulationTime ||
        event.payload.integratedAt < entry.integratedAt
      )
        throw new DomainValidationError(
          "event.integratedAt",
          "must integrate forward through the event simulation time",
        );
      return nextWorldState(state, {
        ...advanced,
        wellbeing: {
          entries: wellbeing.entries.map((candidate) =>
            candidate === entry
              ? {
                  ...candidate,
                  thirst: event.payload.thirst,
                  thirstRemainder: event.payload.thirstRemainder,
                  health: event.payload.health,
                  healthRemainder: event.payload.healthRemainder,
                  integratedAt: event.payload.integratedAt,
                }
              : candidate,
          ),
        },
      });
    }
    case "needs.threshold-crossed":
      requireWellbeingEntry(state, event.payload.objectId);
      if (!["hunger", "thirst"].includes(event.payload.need))
        throw new DomainValidationError("event.need", "unsupported need");
      requireBasisPoints(event.payload.value, "event.value");
      return nextWorldState(state, advanced);
    case "comfort.changed": {
      const { wellbeing, entry } = requireWellbeingEntry(state, event.payload.objectId);
      if (!["comfortable", "uncomfortable"].includes(event.payload.comfort))
        throw new DomainValidationError("event.comfort", "unsupported comfort");
      const causes = event.payload.causes;
      if (
        !Array.isArray(causes) ||
        causes.some(
          (cause, index) =>
            !["hungry", "thirsty", "wet"].includes(cause) ||
            (index > 0 && !(causes[index - 1]! < cause)),
        )
      )
        throw new DomainValidationError("event.causes", "must be sorted unique comfort causes");
      if ((causes.length === 0) !== (event.payload.comfort === "comfortable"))
        throw new DomainValidationError("event.causes", "must be empty exactly when comfortable");
      return nextWorldState(state, {
        ...advanced,
        wellbeing: {
          entries: wellbeing.entries.map((candidate) =>
            candidate === entry ? { ...candidate, comfort: event.payload.comfort } : candidate,
          ),
        },
      });
    }
    case "health.threshold-crossed":
      requireWellbeingEntry(state, event.payload.objectId);
      if (event.payload.threshold !== "critical")
        throw new DomainValidationError("event.threshold", "unsupported health threshold");
      if (!["entered", "left"].includes(event.payload.direction))
        throw new DomainValidationError("event.direction", "unsupported crossing direction");
      requireBasisPoints(event.payload.health, "event.health");
      return nextWorldState(state, advanced);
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
      if (entity.needs === undefined)
        throw new DomainValidationError("event.objectId", "entity has no needs component");
      if (!["hunger", "thirst"].includes(event.payload.need))
        throw new DomainValidationError("event.need", "unsupported need");
      requireEntity(state, event.payload.sourceObjectId);
      if (!Number.isSafeInteger(event.payload.quantity) || event.payload.quantity <= 0)
        throw new DomainValidationError("event.quantity", "expected positive material units");
      requireBasisPoints(event.payload.value, "event.value");
      requireName(event.payload.planId, "event.planId");
      if (event.payload.need === "hunger")
        return nextWorldState(state, {
          ...advanced,
          entities: withEntities(state.entities, [
            [
              entity.objectId,
              { ...entity, needs: { ...entity.needs!, hunger: event.payload.value } },
            ],
          ]),
        });
      const { wellbeing, entry } = requireWellbeingEntry(state, event.payload.objectId);
      return nextWorldState(state, {
        ...advanced,
        wellbeing: {
          entries: wellbeing.entries.map((candidate) =>
            candidate === entry ? { ...candidate, thirst: event.payload.value } : candidate,
          ),
        },
      });
    }
    case "lifecycle.conceived": {
      const { lifecycle, entry } = requireLifecycleEntry(state, event.payload.objectId);
      requireName(event.payload.childId, "event.childId");
      if (entry.death !== null || entry.gestation !== null)
        throw new DomainValidationError(
          "event.objectId",
          "only a living, non-gestating actor conceives",
        );
      if (event.payload.coParentId !== null) {
        const coParent = requireLifecycleEntry(state, event.payload.coParentId).entry;
        if (coParent.death !== null || event.payload.coParentId === entry.objectId)
          throw new DomainValidationError("event.coParentId", "must be another living actor");
      }
      if (
        findEntity(state.entities, event.payload.childId) !== undefined ||
        elsewhere.holds(event.payload.childId)
      )
        throw new DomainValidationError("event.childId", "the child id already names an entity");
      if (typeof event.payload.dueAt !== "bigint" || event.payload.dueAt <= event.simulationTime)
        throw new DomainValidationError("event.dueAt", "must lie after the conception");
      return nextWorldState(state, {
        ...advanced,
        lifecycle: {
          ...lifecycle,
          entries: lifecycle.entries.map((candidate) =>
            candidate === entry
              ? {
                  ...candidate,
                  conceptions: candidate.conceptions + 1,
                  gestation: {
                    conceivedAt: event.simulationTime,
                    dueAt: event.payload.dueAt,
                    coParentId: event.payload.coParentId,
                    childId: event.payload.childId,
                    milestoneIndex: 0,
                  },
                }
              : candidate,
          ),
        },
      });
    }
    case "lifecycle.gestation-milestone": {
      const { lifecycle, entry } = requireLifecycleEntry(state, event.payload.objectId);
      const gestation = entry.gestation;
      if (
        entry.death !== null ||
        gestation === null ||
        gestation.childId !== event.payload.childId ||
        gestation.milestoneIndex !== event.payload.milestoneIndex ||
        event.payload.milestoneIndex >= 8
      )
        throw new DomainValidationError(
          "event.milestoneIndex",
          "must be the next milestone of the gestation",
        );
      requireName(event.payload.milestoneName, "event.milestoneName");
      return nextWorldState(state, {
        ...advanced,
        lifecycle: {
          ...lifecycle,
          entries: lifecycle.entries.map((candidate) =>
            candidate === entry
              ? {
                  ...candidate,
                  gestation: { ...gestation, milestoneIndex: gestation.milestoneIndex + 1 },
                }
              : candidate,
          ),
        },
      });
    }
    case "lifecycle.born": {
      // A birth that finds the record or the entity budget full first moves the dead out (#358).
      const room =
        state.lifecycle !== undefined &&
        (state.lifecycle.entries.length >= LIFECYCLE_MAX_ENTRIES ||
          state.entities.length + elsewhere.things >= LIFECYCLE_MAX_ENTRIES)
          ? moveDeadToLineage(state, elsewhere)
          : state;
      const { lifecycle, entry } = requireLifecycleEntry(room, event.payload.gestatingParentId);
      const parent = requireEntity(room, event.payload.gestatingParentId);
      const gestation = entry.gestation;
      const childId = event.payload.childId;
      requireName(childId, "event.childId");
      if (
        entry.death !== null ||
        gestation === null ||
        gestation.childId !== childId ||
        gestation.dueAt !== event.simulationTime ||
        gestation.coParentId !== event.payload.coParentId
      )
        throw new DomainValidationError("event.childId", "does not match the gestation due now");
      if (findEntity(room.entities, childId) !== undefined || elsewhere.holds(childId))
        throw new DomainValidationError("event.childId", "the child id already names an entity");
      if (lifecycle.entries.length >= LIFECYCLE_MAX_ENTRIES)
        throw new DomainValidationError("event.childId", "the lifecycle record is full");
      if (room.wellbeing === undefined)
        throw new DomainValidationError("state.wellbeing", "the state has no wellbeing record");
      const coParent =
        event.payload.coParentId === null
          ? undefined
          : findLifecycleLife(lifecycle, event.payload.coParentId);
      if (event.payload.coParentId !== null && coParent === undefined)
        throw new DomainValidationError("event.coParentId", "entity has no lifecycle entry");
      const parentIds = [
        entry.objectId,
        ...(coParent === undefined ? [] : [coParent.objectId]),
      ].sort(compareNames);
      const child: LifecycleEntry = {
        objectId: childId,
        householdId: entry.householdId,
        parentIds,
        generation: Math.max(entry.generation, coParent?.generation ?? 0) + 1,
        bornAt: event.simulationTime,
        stageIndex: 0,
        conceptions: 0,
        lastBirthAt: null,
        gestation: null,
        death: null,
      };
      const entry2 = { ...entry, lastBirthAt: event.simulationTime, gestation: null };
      return nextWorldState(state, {
        ...room,
        revision: advanced.revision,
        simulationTime: advanced.simulationTime,
        entities: withEntities(room.entities, [
          [
            childId,
            {
              objectId: childId,
              spaceId: parent.spaceId,
              archetypeId: parent.archetypeId,
              pose: parent.pose,
              lifecycle: { status: "active" as const },
              // A child speaks in its parent's voice, as it takes the parent's archetype.
              ...(parent.conversationMode === undefined
                ? {}
                : {
                    conversationMode: parent.conversationMode,
                    ...(parent.scriptedConversationLines === undefined
                      ? {}
                      : { scriptedConversationLines: parent.scriptedConversationLines }),
                  }),
              needs: {
                hunger: 0,
                wetness: 0,
                integratedAt: event.simulationTime,
                hungerRemainder: 0n,
                wetnessRemainder: 0n,
              },
            },
          ],
        ]),
        wellbeing: {
          entries: [
            ...room.wellbeing.entries,
            {
              objectId: childId,
              thirst: 0,
              thirstRemainder: 0n,
              health: 10_000,
              healthRemainder: 0n,
              comfort: "comfortable" as const,
              integratedAt: event.simulationTime,
            },
          ].sort((left, right) => compareNames(left.objectId, right.objectId)),
        },
        lifecycle: {
          ...lifecycle,
          entries: [
            ...lifecycle.entries.map((candidate) => (candidate === entry ? entry2 : candidate)),
            child,
          ].sort((left, right) => compareNames(left.objectId, right.objectId)),
        },
      });
    }
    case "lifecycle.stage-changed": {
      const { lifecycle, entry } = requireLifecycleEntry(state, event.payload.objectId);
      if (
        entry.death !== null ||
        event.payload.stageIndex !== entry.stageIndex + 1 ||
        event.payload.stageIndex > 15
      )
        throw new DomainValidationError("event.stageIndex", "must advance the stage by one");
      requireName(event.payload.stageName, "event.stageName");
      return nextWorldState(state, {
        ...advanced,
        lifecycle: {
          ...lifecycle,
          entries: lifecycle.entries.map((candidate) =>
            candidate === entry
              ? { ...candidate, stageIndex: event.payload.stageIndex }
              : candidate,
          ),
        },
      });
    }
    case "lifecycle.died": {
      return applyLifecycleDeath(advanced, event.payload, state);
    }
    case "lifecycle.successor-intended": {
      const { entry } = requireLifecycleEntry(state, event.payload.objectId);
      if (entry.death === null)
        throw new DomainValidationError(
          "event.objectId",
          "only a deceased actor has a successor intent",
        );
      requireName(event.payload.successorId, "event.successorId");
      requireName(event.payload.rule, "event.rule");
      return nextWorldState(state, advanced);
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
  payload: Extract<LifecycleEventData, { type: "lifecycle.died" }>["payload"],
  checked: WorldState = state,
): WorldState {
  const { lifecycle, entry } = requireLifecycleEntry(state, payload.objectId);
  const entity = requireEntity(state, payload.objectId);
  if (entry.death !== null || entity.lifecycle?.status === "dead" || entity.needs === undefined)
    throw new DomainValidationError("event.objectId", "only a living needs actor dies");
  if (payload.cause !== "lifespan" && payload.cause !== "health")
    throw new DomainValidationError("event.cause", "unsupported cause of death");
  requireBasisPoints(payload.health, "event.health");
  const { lost } = payload;
  if (lost && (entity.resource?.kind !== lost.kind || entity.resource.quantity !== lost.quantity))
    throw new DomainValidationError("event.lost", "a group dies whole");
  return nextWorldState(checked, {
    ...withoutLiftsOf(withoutExchangesOf(state, payload.objectId), {
      person: characterHolder(payload.objectId),
    }),
    entities: withEntities(releaseHeld(state.entities, entity), [
      [
        entity.objectId,
        {
          ...entity,
          ...(lost && { resource: { kind: lost.kind, quantity: 0 } }),
          lifecycle: { status: "dead" as const },
        },
      ],
    ]),
    lifecycle: {
      ...lifecycle,
      entries: lifecycle.entries.map((candidate) =>
        candidate === entry
          ? {
              ...candidate,
              gestation: null,
              death: {
                diedAt: state.simulationTime,
                cause: payload.cause,
                ...(state.successorPolicy !== undefined
                  ? { authoredSuccessorRule: state.successorPolicy?.rule ?? null }
                  : {}),
              },
            }
          : candidate,
      ),
    },
  });
}

function requireLifecycleEntry(
  state: WorldState,
  objectId: ObjectId,
): { lifecycle: LifecycleState; entry: LifecycleEntry } {
  if (state.lifecycle === undefined)
    throw new DomainValidationError("state.lifecycle", "the state has no lifecycle record");
  const entry = state.lifecycle.entries.find((candidate) => candidate.objectId === objectId);
  if (entry === undefined)
    throw new DomainValidationError("event.objectId", "entity has no lifecycle entry");
  return { lifecycle: state.lifecycle, entry };
}

function requireWellbeingEntry(
  state: WorldState,
  objectId: ObjectId,
): { wellbeing: WellbeingState; entry: WellbeingEntry } {
  if (state.wellbeing === undefined)
    throw new DomainValidationError("state.wellbeing", "the state has no wellbeing record");
  const entry = state.wellbeing.entries.find((candidate) => candidate.objectId === objectId);
  if (entry === undefined)
    throw new DomainValidationError("event.objectId", "entity has no wellbeing entry");
  return { wellbeing: state.wellbeing, entry };
}

function withEcology(ecology: EcologyState | undefined): { ecology?: EcologyState } {
  return ecology === undefined ? {} : { ecology };
}

function requireEcology(state: WorldState): EcologyState {
  if (state.ecology === undefined)
    throw new DomainValidationError("state.ecology", "the state has no ecology record");
  return state.ecology;
}

function requireEnvironment(state: WorldState): EnvironmentState {
  if (state.environment === undefined)
    throw new DomainValidationError("state.environment", "the state has no environment record");
  return state.environment;
}

/** Reduces a journaled stream of world events, in order, from `state`. */
export function replayWorldEvents(state: WorldState, events: readonly WorldEvent[]): WorldState {
  return events.reduce(reduceWorldEvent, createWorldState(state));
}

function requireEntity(state: WorldState, objectId: ObjectId): WorldEntity {
  const entity = findEntity(state.entities, objectId);
  if (entity === undefined)
    throw new DomainValidationError("objectId", "does not reference a declared entity");
  return entity;
}

/**
 * Whether a shelter covers an object's position, rather than protecting itself: exact coordinates,
 * or anywhere within `coverRadius` (squared Euclidean distance) when the shelter declares one.
 */
export function shelterMatches(
  entity: {
    readonly objectId: string;
    readonly spaceId: string;
    readonly pose: {
      readonly frameId: string;
      readonly frameVersion: number;
      readonly coordinates: readonly bigint[];
    };
  },
  shelter: WorldEntity,
  position: readonly bigint[] = entity.pose.coordinates,
): boolean {
  return (
    shelter.shelter !== undefined &&
    shelter.objectId !== entity.objectId &&
    (shelter.lifecycle === undefined || shelter.lifecycle.status === "active") &&
    shelter.movement?.status !== "active" &&
    shelter.spaceId === entity.spaceId &&
    shelter.pose.frameId === entity.pose.frameId &&
    shelter.pose.frameVersion === entity.pose.frameVersion &&
    covers(shelter, position)
  );
}

function covers(shelter: WorldEntity, position: readonly bigint[]): boolean {
  const radius = shelter.shelter?.coverRadius;
  if (radius === undefined) return sameCoordinates(shelter.pose.coordinates, position);
  const centre = shelter.pose.coordinates;
  if (centre.length !== position.length) return false;
  let squared = 0n;
  for (const [index, value] of centre.entries()) {
    const delta = position[index]! - value;
    squared += delta * delta;
  }
  return squared <= radius * radius;
}

function requireShelter(state: WorldState, entity: WorldEntity, objectId: ObjectId): void {
  const shelter = requireEntity(state, objectId);
  if (
    shelter.shelter === undefined ||
    shelter.spaceId !== entity.spaceId ||
    shelter.pose.frameId !== entity.pose.frameId ||
    shelter.pose.frameVersion !== entity.pose.frameVersion
  ) {
    throw new DomainValidationError(
      "shelter",
      "must reference a shelter in the entity's space and semantic frame",
    );
  }
}

function validateAction(state: WorldState, entity: WorldEntity, action: RoutineAction): void {
  if (entity.needs === undefined)
    throw new DomainValidationError("action", "routine decisions require a needs component");
  const onBelief = isBeliefAct(action.kind);
  for (const field of ["thingId", "beliefRef"] as const)
    if ((action[field] !== undefined) !== onBelief)
      throw new DomainValidationError(`action.${field}`, "belongs exactly to an act on a belief");
  if (action.kind === "seek-shelter" || action.kind === "return-den") {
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
      place.needs !== undefined ||
      place.spaceId !== entity.spaceId ||
      place.pose.frameId !== entity.pose.frameId ||
      place.pose.frameVersion !== entity.pose.frameVersion
    )
      throw new DomainValidationError(
        "action.targetObjectId",
        "an act on a belief needs a place, apart from the thing, in the same frame",
      );
  } else if (action.kind === "investigate" || action.kind === "leave-den") {
    if (action.targetObjectId === undefined)
      throw new DomainValidationError(
        "action.targetObjectId",
        "routine movement requires a target",
      );
    const target = requireEntity(state, action.targetObjectId);
    if (
      target.objectId === entity.objectId ||
      target.needs !== undefined ||
      target.shelter !== undefined ||
      target.spaceId !== entity.spaceId ||
      target.pose.frameId !== entity.pose.frameId ||
      target.pose.frameVersion !== entity.pose.frameVersion
    )
      throw new DomainValidationError(
        "action.targetObjectId",
        "routine destination must be a non-actor object in the same frame",
      );
  } else if (isWorkAction(action.kind) && action.kind !== "trade") {
    if (action.targetObjectId === undefined)
      throw new DomainValidationError("action.targetObjectId", "work names what it is done to");
    const target = requireEntity(state, action.targetObjectId);
    const kind = action.kind === "draw-water" ? "water" : "food";
    if (
      target.needs !== undefined ||
      target.spaceId !== entity.spaceId ||
      target.resource?.kind !== kind
    )
      throw new DomainValidationError(
        "action.targetObjectId",
        `${action.kind} must reference a ${kind} holder in the same space`,
      );
  } else if (["stay", "rest", "groom", "play", "trade"].includes(action.kind)) {
    if (action.targetObjectId !== undefined)
      throw new DomainValidationError(
        "action.targetObjectId",
        "this capability does not supply a destination for stay intent",
      );
  } else {
    throw new DomainValidationError("action.kind", "unsupported routine action");
  }
}

function requireVersion(version: number, path: string): void {
  if (version !== 1) throw new DomainValidationError(path, "unsupported schema version");
}

function requireName(name: string, path: string): void {
  if (typeof name !== "string" || name.length === 0 || name.trim() !== name)
    throw new DomainValidationError(path, "must be a nonempty name without outer whitespace");
}

function requireBasisPoints(value: number, path: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000)
    throw new DomainValidationError(path, "must be integer basis points from zero through 10000");
}

function requireTime(value: bigint, path: string): void {
  if (typeof value !== "bigint" || value < 0n || value > MAX_SIM_TIME)
    throw new DomainValidationError(
      path,
      "must be nonnegative signed-64-bit simulation milliseconds",
    );
}

function uniqueNames(names: readonly string[], path: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    requireName(name, path);
    if (seen.has(name)) throw new DomainValidationError(path, "names must be unique");
    seen.add(name);
  }
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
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
