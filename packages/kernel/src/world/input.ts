import type {
  AttributionEnvelope,
  AuthoringCommandType,
  BeliefRelation,
  BeliefRevisedPayload,
  CommandEnvelope,
  CommandId,
  CompiledPolicyProposal,
  DeedClaim,
  DeedKind,
  ObjectId,
  PlanClaim,
  ScheduleId,
  SimTimeMs,
  SpaceId,
} from "@clockgrove/contracts";
import type {
  AuthoredRuleChange,
  AuthoringDefinitions,
  CompiledAuthoringCommand,
  ContainmentCommand,
  DecisionTrace,
  LearnedCognition,
  MovementCommand,
  MovementCommandType,
  NamedRandomState,
  PortalCommand,
  PortalCommandType,
  WorldBehaviorPack,
  WorldBehaviorPolicy,
  WorldCommandType,
  WorldEntity,
  WorldEvent,
  WorldState,
} from "@clockgrove/domain";
import type { Refusal } from "../execute/refusal.js";
import type { CommandRegistry, HandlerContext } from "../execute/registry.js";
import type { RowAccessReport } from "../live-world/rows.js";
import type { ScheduledItem, ScheduleQueue } from "../scheduler.js";
import type { DwellPayload } from "../spatial/dwell.js";
import type { SpatialIndexFactory } from "../spatial/index-port.js";
import type { MovementRuntime } from "../spatial/movement.js";
import type { CapturedUtilityDecision } from "../systems/utility/index.js";
import type { UtilityAnswer, UtilityDecisionResolution } from "../systems/utility/live.js";
import type {
  DecisionDraft,
  KernelStimulus,
  KernelTransitionInput,
  KernelTransitionResult,
  ProjectionDelta,
  ScheduleMutation,
  SemanticEventDraft,
} from "../transition.js";
import type { VisitorRoles } from "../visitor/lifts.js";
import type { VisitorMap } from "../visitor/map.js";
import type { InstalledMap, MobilityState } from "../visitor/possessions.js";
import type { CharacterRoom } from "./character.js";
import type { ResidentDeadline } from "./idle.js";
import type { LeavingPlayer, OtherRoom, PlaceCrossing } from "./places.js";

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
  /** Current private beliefs available to speakers and residents on rounds. */
  readonly planBeliefs?: readonly BeliefRevisedPayload[];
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
  /** Offline play only. A repeated trial of the same draw gets the same answer. */
  readonly exploreOutcome?: (
    source: string,
    size: number,
    ordinary?: number,
    key?: string,
  ) => number;
  /** Whether the pack keeps a character on the spot where it stands, so its routine never walks. */
  readonly keepsSpot?: (actor: WorldEntity) => boolean;
  /** Verified against the durable run evaluation by the command transaction. */
  readonly policyProposalAuthorized?: boolean;
  /** An original full perception read by the owner for this recipient and invitation. */
  readonly witnessedLead?: WitnessedLead;
  /** The act of a character by its own rule: refused unless whoever it is attributed to can act. */
  readonly byCharacter?: true;
  /**
   * A person's or a service's own command: the character it names in its attribution gives it no
   * say over that character's things. Absent for a character's proven proposal and the world's own.
   */
  readonly asMember?: true;
  /** A walk answering a recognized call. */
  readonly answeredCall?: ObjectId;
  /** The wrong a call warns others of. */
  readonly warned?: import("@clockgrove/domain").WarnedOf;
  /** Respondents still attending a frightened caller at the command boundary. */
  readonly attending?: ReadonlySet<ObjectId>;
  /** The installed rooms and their open exits, given to a `character.go`. */
  readonly rooms?: readonly CharacterRoom[];
  /** The exits a promised crossing or errand must still be able to take when it falls due. */
  readonly ground?: import("../visitor/loads.js").CarryingMap;
  readonly passages?: Pick<VisitorMap, "spaces" | "fastenings" | "mobility">;
  /** Who and what goes along with a `character.go` beside what is inside them (`goingAlong`). */
  readonly along?: readonly ObjectId[];
  /** The passage selected for a resident walking under its own power. */
  readonly residentExit?: string;
  /** Set only while settling a purchase selected by the resident's work decision. */
  readonly buyingWork?: true;
  /** The rooms of the world's other places, given to whoever may leave this one. */
  readonly otherRooms?: readonly OtherRoom[];
  /** The player a `place.depart` sends, whom no command names: their own way there is the act. */
  readonly player?: LeavingPlayer;
  /** The recorded departure a `place.arrive` or `place.return` answers. */
  readonly crossing?: PlaceCrossing;
  /** The owning place has rechecked a journaled call from the entry. */
  readonly recall?: true;
  readonly deliveryPerception?: import("../cognition/perceptions.js").WorldPerceptionPolicy;
  readonly salePerception?: import("../cognition/perceptions.js").WorldPerceptionPolicy;
  /** What the acts of people read of the installed visitor policy, given to a character's that need it. */
  readonly people?: {
    readonly policy: InstalledMap;
    readonly possessions: MobilityState["possessions"];
    /** The roles of the visitors who lift with a character, or whom it takes along with what they bear. */
    readonly roles?: VisitorRoles;
  };
  /** What the kernel's containment does not say about things; absent means nothing to say. */
  readonly outOfReach?: OutOfReach;
  /** What the step reads beside the world for the orders under way; absent, there is nothing to say. */
  readonly voting?: import("./resident-votes.js").Voting;
  readonly orderFacts?: OrderFacts;
  readonly search?: {
    readonly map: InstalledMap;
    readonly guardsFor?: (owners: readonly string[]) => ReadonlySet<string>;
    readonly perception?: import("../cognition/perceptions.js").WorldPerceptionPolicy | undefined;
  };
}

/** What a caller keeps beside the world that a step of an order meets, as it is when the step runs. */
export interface OrderFacts {
  /** Things in the hands of a visitor or a character, by the caller's ledger. */
  readonly carried: readonly string[];
  /** The characters whose hands hold any of those. */
  readonly holding: readonly string[];
  /** Places sent to that are dark, and the rooms where a flame lights each. */
  readonly dark: readonly { readonly spaceId: string; readonly litFrom: readonly string[] }[];
  /** What burns, wherever it is; nothing when no place sent to is dark. */
  readonly burning: readonly string[];
  /** Where each visitor is. */
  readonly present: readonly { readonly personaId: string; readonly spaceId: string }[];
  /** How work tires those who do it, where the visitor policy says: to fetch a thing is work. */
  readonly tiredness?: NonNullable<VisitorMap["tiredness"]>;
}

/** Things no character can take, by a ledger the caller keeps beside the world's containment. */
export interface OutOfReach {
  /** Carried by a visitor, or given to a character by one: not where they seem to stand. */
  readonly carried: readonly string[];
  /** Fixed where they stand. */
  readonly fixed: readonly string[];
}
export type WorldSemanticEvent = WorldEvent & SemanticEventDraft;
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

export function policyOf(input: unknown): WorldBehaviorPolicy | undefined {
  try {
    const policy = (input as WorldKernelInput).pack.pack.policy;
    return typeof policy === "object" && policy !== null ? policy : undefined;
  } catch {
    return undefined;
  }
}

export interface WorldHandlerExtra {
  readonly deadline?: ResidentDeadline;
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

export type WorldContext = HandlerContext<WorldState, WorldKernelInput, WorldEvent>;

export interface WorldRunSpec {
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

export interface PolicyProposalPayload {
  readonly schemaVersion: 1;
  readonly evaluationId: string;
  readonly proposal: CompiledPolicyProposal;
}

export interface TellPayload {
  readonly schemaVersion: 1;
  readonly recipientId: string;
  readonly subjectId: string;
  readonly relation: BeliefRelation | DeedKind | "plan";
  /** What the speaker says of the deed `subjectId`; given exactly for a kind of deed. */
  readonly deed?: DeedClaim;
  readonly plan?: PlanClaim;
  /** Exactly with `is-at`: where the subject is said to be, a place or whoever holds it. */
  readonly placeId?: string;
}

export interface DemonstratePayload {
  readonly schemaVersion: 1;
  readonly recipientId: string;
  readonly objectId: string;
  readonly kind: "food" | "water";
}

export interface TeachPayload extends Omit<TellPayload, "relation" | "deed" | "plan"> {
  readonly relation: BeliefRelation;
  readonly topic: string;
  readonly learningGoal: string;
  readonly evidence: readonly string[];
}

export type WorldCommandRegistry = CommandRegistry<
  WorldState,
  WorldKernelInput,
  WorldEvent,
  WorldHandlerExtra
>;
