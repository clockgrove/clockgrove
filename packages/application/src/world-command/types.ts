import {
  type AuthorityDecisionInputs,
  type BeliefRevisedPayload,
  type CommandEnvelope,
  type CommandId,
  decodePrivacyCategory,
  type EpisodeRecordedPayload,
  type EventEnvelope,
  type EventId,
  type ObjectId,
  type PartitionId,
  type RelationshipRevisedPayload,
  type RuleFiringId,
  type SimTimeMs,
  type SpaceId,
  type StreamId,
  type TenantId,
  type TimelineId,
  type WorldId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  type AccountEvidence,
  type EngineKept,
  type GameTable,
  type HoldingFact,
  MAX_SCRIPTED_ENTRIES,
  type PrivateHoldings,
  type StancesState,
  type UndoneFact,
  type VisitorBody,
  type VisitorIdentity,
  type WorldBehaviorPack,
  type WorldEntity,
} from "@clockgrove/domain";
import {
  type BeliefPolicy,
  type GameMove,
  type GameTry,
  type GameWorld,
  type HoldingsRead,
  MAX_EVENTS_PER_CALL,
  type RelationshipPolicy,
  type resolveLiveDecision,
  type UtilityDecisionResolution,
  type VisitorRoles,
  type WorldKernelInput,
  type WorldKernelOutcome,
} from "@clockgrove/kernel";
import type {
  EncodedDecisionCognitionReads,
  EncodedUtilityInput,
} from "../decision-cognition-reads.js";
import type {
  HeldWords,
  JournalAuthorityDecision,
  JournalDispatchIntent,
  JournalEventDraft,
  JournalExecuteRequest,
  JournalExecuteResult,
} from "../journal.js";
import type { LivePartition } from "../live-partition.js";
import type {
  EncodedPartitionState,
  EncodedScheduleItem,
  PartitionStateDocument,
  ScheduleChanges,
  StateRowChanges,
} from "../partition-state.js";
import type { RuntimeAuthorizationContext } from "../persistence.js";
import type { decodeUtilityDecisions, encodeUtilityDecisions } from "../replay.js";
import type { ClockCommand, TimelineClockPolicy } from "../timeline-clock.js";
import type {
  BringingItem,
  BroughtThing,
  MediaMarks,
  PreparedReferee,
  RefereeAnswer,
  RefereeEvidence,
  Withdrawal,
} from "../visitor/families.list.js";
import type { InstalledVisitorPolicy } from "../visitor/family.js";
import type { VisitorHoldings } from "../visitor/mobility.js";
import type { ListedInvitations, VisitorOffer, VisitorSurroundings } from "../visitor/offers.js";
import type { settleVisitorSenses } from "../visitor/senses.js";
import type { EncodedWorldContinuation, WorldContinuationRecord } from "../world-continuation.js";
import type { WorldGraphBatch } from "../world-graph.js";
import type { WorldCommandPerceptions, WorldPerceptionPolicy } from "../world-perception.js";
import type { PlaceMessage } from "./place-message.js";
import type { Settlement } from "./record.js";

/**
 * The deterministic-ID stream of a world command's kernel call. It is the Wave 1 simulator's scenario
 * stream, so a command through the Journal derives the same IDs as the same pure kernel call.
 */
export const WORLD_COMMAND_ID_STREAM = "scenario";

/** Every Wave 1 kernel event is journaled with this privacy class. */
export const KERNEL_EVENT_PRIVACY_CLASS = decodePrivacyCategory("public_scene");

/**
 * The kernel budget of one trusted `world.advance` call. It bounds how long one kernel call (and so
 * one transaction holding the partition lock) runs; a call that reaches it stops with a continuation
 * and the rest runs as further chunks, each in its own transaction. `maxEvents` is the kernel's
 * per-call maximum (`@clockgrove/kernel` `world.advance` validation); `maxInputs` 16 is issue 931's
 * decision (the kernel admits up to 1024). The Wave 3 load curves saw at most 646
 * events per due-work advance. On the recorded host an advance of 64 inputs took a median of about
 * 2.0 s, 8 times `OWNER_ACTIVATION_BUDGET.startWithinMs`, which is checked only between commands;
 * one of 16 took about 0.36 s, but only in a world of 16 keepers. The time per input grows with
 * the keepers in the world, so 16 inputs of 96 keepers should take about 1 s by issue 900's figures.
 * 16 shortens each lock hold at the cost of more continuation chunks
 * (docs/runbooks/runtime.md#runtime-budgets-and-load-curves).
 */
export const DUE_WORK_ADVANCE_BUDGET = Object.freeze({
  maxInputs: 16,
  maxEvents: MAX_EVENTS_PER_CALL,
});

/** Trusted commands derive every byte from their identity, so a retry sends identical bytes. */
export const TRUSTED_COMMAND_ISSUED_AT = "1970-01-01T00:00:00.000Z";

/**
 * What the journal answered an undo under the place's lock: why not, or that the locked state is now
 * the world as it was just before the act.
 */
export type TakenBack =
  | { readonly saved: true }
  | {
      readonly refused: string;
      /** The personas of the players who have yet to agree, and what they agree to. */
      readonly waiting?: readonly string[];
      readonly undoId?: string;
    }
  | {
      /** The revision the partition had: it only grows. */
      readonly revision: bigint;
      /** The clock's policy before the undo, and the wall time of it. */
      readonly clock: TimelineClockPolicy;
      readonly wallTime: bigint;
      readonly acts: number;
      readonly players: readonly string[];
      /** What the acts taken back did to the world's games, as recorded. */
      readonly facts: readonly unknown[];
      /** Membership room to use when the answering player is back in a different place. */
      readonly returned?: { readonly memberRoom: SpaceId; readonly anchor: SpaceId };
      /** Subjects closed in any place before, but for those that are again elsewhere since it went back. */
      readonly closures?: StancesState["closed"];
      /** Whose stay had ended for good since the moment the world went back to: it stays ended. */
      readonly ended?: UndoneFact["ended"];
      readonly engine: EngineKept;
      /** The world's other places, each as it was before the undo. */
      readonly places: readonly PlaceLeft[];
      /** How far any place had got by the moment the world went back to: all of it goes on from there. */
      readonly reached: bigint;
      /** The undo line the world is on since; read only where there are other places. */
      readonly line?: bigint;
    };

/** A place an undo took back along with its caller's. */
export interface PlaceLeft {
  readonly facts?: readonly unknown[];
  readonly restoredGames?: import("@clockgrove/domain").GamesState;
  readonly route: WorldRoute;
  readonly revision: bigint;
  readonly clock: TimelineClockPolicy;
}

/** What another place records of a command in the command's own transaction. */
export interface PlaceRecord {
  readonly request: JournalExecuteRequest;
  readonly step: WorldCommandStep;
}

type DeedEvidence = {
  readonly beliefs: readonly BeliefRevisedPayload[];
  readonly relationships: readonly RelationshipRevisedPayload[];
};

/** The partition state `begin` locked for this command, decoded and verified. */
export interface LockedPartitionState {
  readonly canRestore?: boolean;
  /** Only whether the act would be taken is asked: its result is dropped, never saved or replayed. */
  readonly trial?: true;
  readonly recallElsewhere?: {
    readonly entities: readonly WorldEntity[];
    readonly visitors: readonly VisitorBody[];
  };
  readonly restoreElsewhere?: readonly WorldEntity[];
  /** Offline exploration only. Never decoded from a visitor command. */
  readonly exploreOutcome?: WorldKernelInput["exploreOutcome"];
  readonly warningActHash?: string;
  readonly inheritedFatalScene?: string;
  readonly visitorSenses?: Settlement["senses"];
  /** Authorized players, including those whose bodies are temporarily out of play. */
  readonly players?: readonly VisitorBody[];
  /** The member being removed under lock. Null when they already left voluntarily. */
  readonly departing?: VisitorBody | null;
  /** Whose stay ends for good while they are in no place, when `departing` is null and they ever played. */
  readonly away?: VisitorIdentity;
  readonly visitorListeners?: Settlement["listeners"];
  readonly utilityAnswer?: unknown;
  readonly characterAnswers?: import("./game-character.js").CharacterAnswers;
  readonly refereeDecision?: {
    unchanged?: boolean;
    prepared: PreparedReferee;
    answer: RefereeAnswer;
  };
  readonly holdings?: VisitorHoldings;
  /** What the journal answered an undo; the rest is then the world as it went back to. */
  readonly takenBack?: TakenBack;
  /**
   * The carried tables of games that the state no longer keeps, by key, as a step that threw
   * `GameTableForgottenError` for one had them read from the journal; `null` for one nobody added to.
   */
  readonly gameTables?: ReadonlyMap<string, GameTable | null>;
  readonly visitorAnchor?: SpaceId | null;
  /** The membership roles of the other visitors the act judges when lifting or opening a vote (`visitorsJudged`). */
  readonly visitorRoles?: VisitorRoles;
  /** The things brought into this partition, which a visitor sees and carries like any other. */
  readonly brought?: readonly BroughtThing[];
  /** A bring's media item, when the caller holds it: its kind and words' fingerprint only. */
  readonly bringing?: BringingItem;
  /** What is written on the brought things and answers them, for an act that adds to it. */
  readonly marks?: MediaMarks;
  /** The words an answer answers were taken back (`docs/protocols/undo.md`). */
  readonly unsaid?: true;
  /** As whom the caller may delete the thing a withdrawal names; absent, they may not. */
  readonly withdrawal?: Withdrawal;
  /** A preview branch keeps cognition in timeline-local rows rather than the physical document. */
  readonly physicalBranch?: true;
  /** The journal verified the registered authoring operation in this transaction. */
  readonly branchAuthoringAuthorized?: true;
  readonly livePromotionAuthorized?: true;
  /** What the command would make has a name that something of the world, in whatever place, has had. */
  readonly nameTaken?: true;
  /** Read for a player's join or move in a world of many places. */
  readonly elsewhere?: ElsewhereInWorld;
  /**
   * Whether the player who comes from another place still has the membership they come by, which is
   * locked until the command ends; absent when nobody of theirs was read of.
   */
  readonly admitsPlayer?: boolean;
  /** Private state read by the place owner, never part of a public crossing message. */
  readonly carriedHands?: readonly Pick<
    Extract<HoldingFact, { action: "dealt" }>,
    "holding" | "gameId" | "by" | "pieces"
  >[];
  readonly arrivedHands?: ReadonlySet<string>;
  /** Principals who left the world after their confirmed crossing. */
  readonly departedHolders?: ReadonlySet<string>;
  /** Two players have been in the world, though perhaps never both in this place of it. */
  readonly sharedWorld?: true;
  readonly branchPriorRule?: WorldKernelInput["branchPriorRule"];
  readonly policyProposalAuthorized?: boolean;
  readonly clockPolicy?: TimelineClockPolicy;
  readonly revision: bigint;
  /** The journal head the stored state covers. */
  readonly coveredHeadSequence: bigint;
  /** The content hash of the world's installed pack, when the world has an installation. */
  readonly packContentHash: string | undefined;
  /** The installed pack's id and version, when the read joins its installation. */
  readonly packId?: string;
  readonly packVersion?: string;
  /** Whether the installed pack declares games, when the read looked: `false` spares reading the pack. */
  readonly declaresGames?: boolean;
  readonly document: PartitionStateDocument;
  /**
   * The partition as its owner keeps it between acts, when one does: the act then runs on its live
   * world, and `document.state` is put together only if something reads it. A visitor's act that runs
   * alone has one too, opened for that act.
   */
  readonly live?: LivePartition;
  /** The pending schedule rows the document was rebuilt from, in queue order. */
  readonly schedules: readonly EncodedScheduleItem[];
  /** The open continuation of an incomplete kernel result, and the ID of its next chunk. */
  readonly continuation?: Readonly<{ commandId: CommandId; record: WorldContinuationRecord }>;
  /**
   * The learning actors' current beliefs and `direct` episodes as recorded when the command started
   * (issue 498); present only when the command asked for them (`WorldLearningRead`).
   */
  readonly learned?: StoredLearnedCognition;
  /** Current deeds and directed ties for residents who can meet or call for help. */
  readonly encounters?: DeedEvidence;
  readonly deals?: DeedEvidence;
  /** Private evidence for an answer about the requesting persona. */
  readonly discretion?: DeedEvidence & { readonly personaId: string };
  /** One current belief of harm to each guarding resident's property, independent of decision schedules. */
  readonly guardEvidenceFor?: (actors: readonly string[]) => readonly BeliefRevisedPayload[];
  readonly encounterActors?: readonly string[];
  /** Check decisions brought forward during play against the journal's learned snapshot. */
  readonly checkDecisionActors?: (actors: readonly string[]) => void;
  readonly learnedActors?: readonly string[];
  readonly guardEvidence?: readonly BeliefRevisedPayload[];
  readonly witnessedLead?: WorldKernelInput["witnessedLead"];
}

/**
 * The actors whose learned cognition a command reads at its start: the world's declared actors that
 * learn under its belief policy. The journal reads only those holding a pending decision schedule.
 * A Lead acceptance separately asks for one original perception of the acting recipient.
 */
export interface WorldLearningRead {
  /** Test ids supplied by the schedule or the actual handling audience, under the lock. */
  readonly through?: bigint;
  readonly decides?: (id: string) => boolean;
  readonly guardsProperty?: (id: string) => boolean;
  readonly meeting?: (
    locked: LockedPartitionState,
    dueActors: readonly string[],
  ) => {
    holders: readonly string[];
    actors: readonly string[];
  };
  readonly encounters?: readonly string[];
  readonly deals?: { readonly actors: readonly string[]; readonly personaId?: string };
  readonly discretion?: { readonly actors: readonly string[]; readonly personaId: string };
  /** Read guard evidence for these learners even between scheduled decisions. */
  readonly guards?: readonly string[];
  readonly actorIds: readonly string[];
  /** Present when a decision may take a thing: the step then reads what visitors carry. */
  readonly possessions?: true;
  readonly lead?: Omit<NonNullable<WorldKernelInput["witnessedLead"]>, "movementId"> & {
    readonly perceptionId: string;
  };
}

/** The most beliefs, and the most episodes, a command reads of one actor: the per-decision bound. */
export const LEARNED_READ_LIMIT = MAX_SCRIPTED_ENTRIES;

/**
 * What the journal read of the learning actors' private cognition, under the world owner's ceiling, in
 * the command's transaction: each actor's held beliefs (its current-belief rows, `active` or
 * `weakened`, most confident first) and its `direct` episodes (by episode ID), at most
 * `LEARNED_READ_LIMIT` of each per actor, the most a decision can read. A world with no rows reads
 * none.
 */
export interface StoredLearnedCognition {
  readonly beliefs: readonly BeliefRevisedPayload[];
  readonly episodes: readonly EpisodeRecordedPayload[];
}

/** The pieces held unseen after an act dealt and put away some, how, and the random streams then. */
export interface Dealt {
  readonly held: PrivateHoldings | undefined;
  readonly facts: readonly HoldingFact[];
  readonly randomState: string;
}

/** What a place asks of its world's others about a player who joins, or takes a way out of it. */
export interface ElsewhereInWorld {
  readonly company?: ReadonlyMap<string, ElsewhereInWorld["memberships"]>;
  /** The rooms the player may act in, each by the name its membership gives them. */
  readonly memberships: readonly {
    readonly spaceId: SpaceId;
    readonly worldMembershipId: WorldMembershipId;
    readonly personaId: WorldPersonaId;
  }[];
  /** They are in another place, or on the way between two. */
  readonly present: boolean;
  /** How many others are, who take up the world's room for players. */
  readonly players: number;
  /** Their body in the place they last left the world from, when that was another. */
  readonly last?: VisitorBody;
}

/** What the one kernel call decided: append its events and new state, or commit a rejected receipt. */
export interface WorldCommandAppend {
  /** Held only until the journal transaction places each resident writing. */
  readonly residentWritings?: readonly HeldWords[];
  /** Players who performed a joint physical act, as decided by the kernel. */
  readonly jointPersonas?: readonly string[];
  /** Private follow endings by visitor key, consumed by standing responses after departure. */
  readonly stoppedFollowers?: ReadonlyMap<string, string>;
  readonly clockPolicy?: TimelineClockPolicy;
  /**
   * The committed act takes no time, whatever its kind does: an attempt no referee ruled on or that
   * can't be done, or one whose words became an act of their own, which takes its own time.
   */
  readonly takesNoTime?: true;
  readonly outcome: "committed" | "rejected";
  readonly visitorDenial?: string;
  /** Event IDs retained in the journal but omitted from the triggering command's receipt. */
  readonly privateResponses?: readonly string[];
  readonly referee?: RefereeEvidence | { readonly talk: "budget" | "invalid" | "unavailable" };
  readonly mobility?: AuthorityDecisionInputs["mobility"];
  readonly events: readonly JournalEventDraft[];
  /** Outbox intent written with the events; absent means none. A rejected outcome carries none. */
  readonly dispatches?: readonly JournalDispatchIntent[];
  readonly stableResult: unknown;
  readonly projectionDelta: unknown;
  /** The new partition state; present exactly when the outcome is `committed`. */
  readonly state?: EncodedPartitionState;
  /** `state` before it was encoded, when the act ran on no live world. */
  readonly after?: PartitionStateDocument;
  /** What the act has dealt so far, for its games to ask of, not yet in `state` or `events`. */
  readonly dealt?: Dealt;
  /** Only for the games settling this command. */
  readonly gameEvidence?: GameWorld["evidence"];
  readonly gameMoves?: readonly GameMove[];
  /** Tests made by acts within this command, in execution order. */
  readonly responseTries?: readonly { readonly fact: GameTry; readonly cause: string }[];
  /** What the visitor's client claimed of the act, and when: recorded with what games make of it. */
  readonly tried?: {
    readonly fact: GameTry;
    readonly at: SimTimeMs;
    readonly miss?: { readonly spaceId: SpaceId; readonly witnesses: readonly string[] };
  };
  /**
   * The rows the act changed, when it ran on its owner's live world; otherwise they are the
   * difference between the rows it was given and those of `state`.
   */
  readonly rowChanges?: StateRowChanges;
  /** Declared perceivers in the routed room after the act, when it ran on a live world. */
  readonly perceiverSpaces?: ReadonlyMap<string, SpaceId>;
  /** The schedule mutations; present exactly when `state` is. */
  readonly schedules?: ScheduleChanges;
  /** The continuation the new state carries (`null` when the kernel call completed). */
  readonly continuation?: EncodedWorldContinuation | null;
  /** The kernel inputs (scheduled decisions) a committed kernel call dispatched; absent without one. */
  readonly inputs?: number;
  /**
   * The private cognition each committed routine decision read (`private_cognition`, written beside
   * the receipt); absent or empty when none read any.
   */
  readonly cognitionReads?: readonly EncodedDecisionCognitionReads[];
  readonly utilityInputs?: readonly EncodedUtilityInput[];
  /**
   * The perceptions the committed events give the world's declared actors; present only for a world
   * that declares perception. Nothing is written with the command: they are recorded after commit.
   */
  readonly perceptions?: WorldCommandPerceptions;
  /**
   * Why the command's decisions read no learned cognition although it asked for some: a learned row
   * that did not decode, or a fold that refused what was read. The command commits as if its actors
   * had learned nothing (issue 498: physical commands commit whatever the cognition path does), and
   * the journal counts it as `learned_read_failures`. Absent when the read held.
   */
  readonly learnedReadFailure?: LearnedReadFailure;
  /**
   * The world graph rows the committed events project (issue 543), written in this transaction as
   * the world's system principal; absent when they project none.
   */
  readonly graph?: WorldGraphBatch;
  /** What an undo has every other place of the world record; all of it commits with this, or nothing. */
  readonly elsewhere?: readonly PlaceRecord[];
  /** The things the committed events are about (`eventSubject`), as they stood before the act. */
  readonly startingThings?: ReadonlyMap<string, WorldEntity>;
}

/** Why a command that asked for learned cognition read none (`learned_read_failures`). */
export type LearnedReadFailure = "malformed-row" | "fold-refused";

/** Runs while the command's locks are held. It must be synchronous and pure: no I/O, no awaiting. */
export type WorldCommandStep = (locked: LockedPartitionState) => WorldCommandAppend;

/**
 * Canonical journal transaction for a world command: begin (receipt, decision, sorted head locks,
 * expected revisions, the locked partition state and schedules), `step`, append, commit. A command
 * that is already decided, or denied, returns its stored outcome and `step` is not called.
 */
export interface WorldCommandJournal {
  recordUtilityAnswer?(
    request: JournalExecuteRequest,
    answer: ReturnType<typeof encodeUtilityDecisions>,
  ): Promise<void>;
  /** The encoded decisions a committed command recorded; nothing for one that has not committed. */
  recordedUtilityDecisions?(request: JournalExecuteRequest, commandId: string): Promise<unknown>;
  recordRefereeAnswer?(
    request: JournalExecuteRequest,
    answer: RefereeAnswer | import("./game-character.js").CharacterAnswers,
  ): Promise<void>;
  executeWorldCommand(
    request: JournalExecuteRequest,
    step: WorldCommandStep,
    learning?: WorldLearningRead,
    changesetId?: string,
    previewStep?: PreviewRunFence,
    visitorPolicy?: InstalledVisitorPolicy["policy"],
  ): Promise<JournalExecuteResult>;
}

export interface WorldBehaviorSource {
  /** Read from the same installed resources as behaviorFor. */
  visitorPolicyFor?(): Promise<InstalledVisitorPolicy["policy"] | undefined>;
  /** The pack's rooms, which a character's own rule may send it between, from the same resources. */
  spacesFor?(): Promise<InstalledVisitorPolicy["spaceDefinitions"]>;
  /** The pack's plain facts, which say what a body can climb and what it bears. */
  visitorFactsFor?(): Promise<InstalledVisitorPolicy["facts"]>;
  behaviorFor(scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
  }): Promise<WorldBehaviorPack>;
}

export type WorldKernel = (input: WorldKernelInput) => WorldKernelOutcome;

/** The installed pack's perception declaration for a world. Read before the transaction begins. */
export interface WorldPerceptionSource {
  policyFor(scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
  }): Promise<WorldPerceptionPolicy | undefined>;
  /**
   * The belief policy the world's declared actors learn under, asked only when the world declares
   * perception, and resolved as the scenario engine resolves it (`beliefPolicyOf`): the world's
   * `clockgrove.belief-policy`, else `DEFAULT_BELIEF_POLICY` (learning on); a policy that opts out
   * turns learning off (`worldBeliefPolicy`, apps/runtime). Absent: the pass revises no belief and no
   * command reads one.
   */
  beliefPolicyFor?(scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
  }): Promise<BeliefPolicy | undefined>;
  /**
   * The relationship policy the world's declared actors relate under, asked only when the world
   * declares perception, and resolved as the scenario engine resolves it (`relationshipPolicyOf`):
   * the world's `clockgrove.relationship-policy`, else the default (on); a policy that opts out turns
   * relationships off (`worldRelationshipPolicy`, apps/runtime). Absent: the pass revises no
   * relationship.
   */
  relationshipPolicyFor?(scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
  }): Promise<RelationshipPolicy | undefined>;
}

/** The decisions a command's receipt keeps. */
export type RecordedUtilityDecisions = ReturnType<typeof decodeUtilityDecisions>;

export interface UtilityPick {
  (subject: UtilityDecisionResolution): Promise<Parameters<typeof resolveLiveDecision>[1]>;
  /**
   * The step is on the record, with these decisions as its input. Only a pick that answers with what
   * was held before the step, and so spends nothing in it, has this.
   */
  recorded?(decisions: RecordedUtilityDecisions): Promise<void>;
}

/** The step a late choice is for. */
export interface LateChoiceStep {
  readonly commandId: string;
  /** What a command recorded, or nothing while it has not committed. */
  recordedBy(commandId: string): Promise<RecordedUtilityDecisions | undefined>;
}

export interface WorldCommandPorts {
  /** A pure decision for the observer's history, never part of a receipt. */
  readonly visitorHistory?: (
    partitionId: string,
    through: bigint,
    possible: (state: import("@clockgrove/domain").WorldState) => boolean,
  ) => void;
  readonly accountEvidence?: AccountEvidence;
  readonly utilityRun?: (
    policy: NonNullable<WorldBehaviorPack["policy"]["utility"]>,
  ) => UtilityPick | undefined;
  /** As `utilityRun`, never waiting for the model (`LateChoices`): where time moves with play. */
  readonly lateUtilityRun?: (
    policy: NonNullable<WorldBehaviorPack["policy"]["utility"]>,
    step: LateChoiceStep,
  ) => UtilityPick | undefined;
  readonly characterModel?: import("./game-character.js").CharacterModel;
  readonly referee?: {
    readonly alias: string;
    /** The attempted action when its command carries only a private word id. */
    readonly held?: string;
    /** For words that name no thing: who is asked, and what the sender's look names around them. */
    readonly words?: {
      readonly alias: string;
      readonly around: VisitorSurroundings;
      readonly direct?: (
        words: string,
        offers: readonly VisitorOffer[],
        visitor: Pick<
          import("../visitor/act.js").VisitorAct,
          "request" | "locked" | "installed" | "behavior" | "policy"
        >,
        confirm?: string,
      ) => VisitorOffer | undefined;
      readonly original?: string | null | undefined;
      /** The words, when the command names them by an id: nothing recorded of it may hold them. */
      readonly held?: string;
    };
    dispatch(
      prepared: PreparedReferee,
      anchor: SpaceId,
      receipt?: { readonly commandId: string; readonly commandBytes: Uint8Array; recorded(): void },
    ): Promise<RefereeAnswer>;
  };
  readonly visitors?: InstalledVisitorPolicy;
  readonly branchAuthoringDefinitions?: WorldKernelInput["branchAuthoringDefinitions"];
  readonly journal: WorldCommandJournal;
  readonly behavior: WorldBehaviorSource;
  /** Whether a game's ending may stop this world; asked only of a pack with such an ending. */
  readonly mayStop?: () => Promise<boolean>;
  /** The server's time, for how long a place ran slow before its game's ending stopped it. */
  readonly wallTime?: () => bigint;
  /** When present and the world declares perception, a committed command computes its perceptions. */
  readonly perception?: WorldPerceptionSource;
  /** The pure kernel; `executeWorldKernel` unless a test supplies a counting double. */
  readonly kernel?: WorldKernel;
}

export type WorldRoute = Readonly<{
  partitionId: PartitionId;
  spaceId: SpaceId;
  streamId: StreamId;
}>;

/** Identifies an immutable pair declaration and the current journaled lifecycle of its owner. */
export interface PreviewRunFence {
  readonly runKey: string;
  readonly declarationHash: string;
}

/**
 * Where a visitor's act stands among theirs. `behind` others that are still to be done, it starts no
 * sooner than the last of them ends. Once its `turn` has come it is judged on the scene as it is,
 * whatever revision it was sent at.
 */
export type InLine = Readonly<{ behind: bigint }> | Readonly<{ turn: true }>;

export interface WorldCommandRequest {
  /** Internal atomic preview prefix accounting; never accepted from the transport. */
  readonly previewAccounting?: true;
  readonly previewStartRevision?: string;
  readonly previewRoots?: readonly CommandId[];
  readonly previewPrefix?: readonly unknown[];
  /** Internal paired authoring step. No incomplete kernel prefix may escape its declared budgets. */
  readonly previewStep?: PreviewRunFence;
  readonly clockCommand?: ClockCommand;
  /** Trusted server time sampled once after command locks are acquired. */
  readonly trustedWallTime?: () => bigint;
  readonly authorization: RuntimeAuthorizationContext;
  /** A Wave 1 kernel command (`world.*`, containment or movement), targeted at the world. */
  readonly command: CommandEnvelope<string, unknown>;
  /** Exact accepted bytes. Their SHA-256 and bytes form the receipt identity. */
  readonly commandBytes: Uint8Array;
  /** The partition and stream that hold the world's kernel state. */
  readonly route: WorldRoute;
  /** As `JournalExecuteRequest.undoLine`. */
  readonly undoLine?: bigint;
  readonly authorityDecision: JournalAuthorityDecision;
  /**
   * The character the attribution names proposed the command itself, in a conversation the server ran.
   * Without it a person's or a service's command acts for their own persona alone.
   */
  readonly byActor?: true;
  /** The room the caller has authority over, where that is not the one its place's owner is named by. */
  readonly authorizedSpaceId?: SpaceId;
  /** The room a visitor's act belongs to: refused under the lock when they stand in another. */
  readonly visitorSpaceId?: SpaceId;
  /** Speech must have no listener under the lock to proceed without judgement. */
  readonly unheardOnly?: "watched" | "players" | "watched-or-resident" | "players-or-resident";
  /** The invitations a visitor's act rewrites: refused under the lock when they have changed. */
  readonly visitorInvited?: ListedInvitations;
  /** The words of a writing whose command names them by id: kept when its act commits. */
  readonly writing?: HeldWords;
  /** A visitor's act in line with their others, as only the world's owner says. */
  readonly inLine?: InLine;
  /**
   * The time a client command runs at (earned time), when ahead of the stored state. Canonical time
   * moves there with the command's own events; no integration of actors or plants is written.
   * Unprocessed environment boundaries up to `runAt` refuse with `WorldTimeWorkPendingError`.
   */
  readonly runAt?: bigint;
  /** The rule firing whose command this is (`executeRuleCommand`); its events carry the firing's ID. */
  readonly ruleFiringId?: RuleFiringId;
  /** The event whose perception fired the rule: the cause of the command's events. */
  readonly perceivedEventId?: EventId;
  /** The event of another place this command answers (`executePlaceMessage`). */
  readonly placeMessage?: PlaceMessage;
}

export type WorldCommandValue =
  | Readonly<{
      status: "committed";
      /** Opaque decimal identifier of a committed visitor command, independent of physical state. */
      changeNumber?: string;
      /** The kernel revision after the command: the partition revision the client sees. */
      revision: string;
      /** End of the player's current act on an independently running clock, in simulation ms. */
      nextFreeAt?: string;
      simulationTime: string;
      complete: boolean;
      eventCount: number;
      stateHash: string;
      visitorSpaceId?: SpaceId;
      /** The committed act as told to its visitor. */
      actText?: string;
      readonly undone?: {
        readonly acts: number;
        readonly players: readonly string[];
        readonly kept: readonly string[];
        readonly spaceId?: SpaceId;
      };
      refereeTargetId?: ObjectId;
      refereeToolId?: ObjectId;
      /** The act a player's own words became, which the owner's caller submits next. */
      chosen?: VisitorOffer;
      /** An exact phrase needs no model disclosure. Confirmed model choices still do. */
      directPhrase?: true;
      /** A digest of all they could do when it was chosen. */
      refereeOptions?: string;
      inventory?: readonly string[];
      found?: SenseResult["found"];
      sounds?: readonly string[];
      soundChanges?: SenseResult["changes"];
      elementOutcomes?: readonly string[];
      lightChanged?: true;
      clockPolicy?: TimelineClockPolicy;
      /** What the world's owner asked to read (`ReadHoldings`): every hand held unseen. Never stored. */
      holdings?: HoldingsRead;
      /** When a wait ended, once the world has lived through it, and what roused the player. */
      waited?: Readonly<{
        simulationTime: string;
        roused?: Readonly<{ eventId: string; text: string }>;
      }>;
    }>
  | Readonly<{
      status: "refused";
      refusal: Readonly<{ code: string; path: string; check?: string; reason?: string }>;
    }>
  | Readonly<{ status: "denied"; reasonCode: string }>
  | WaitingAnswer;

/** A visitor's act kept in line until they are free: it is done then, though nobody asks again. */
export type WaitingAnswer = Readonly<{
  status: "waiting";
  /** Its kind, as its length is declared. */
  act: string;
  /** What keeps the player busy, and until when in simulation ms; another player's act, when it is with them. */
  doing?: Readonly<{ act: string | null; until: string; someoneElse?: true }>;
  /** How many of their acts are still to be done before it. */
  ahead: number;
  /** When it can start, in simulation ms, and how soon that is unless the clock is stopped. */
  startsAt: string;
  startsInMs?: number;
}>;

/** Why a command's answer is no committed one, in one word or two. */
export function uncommittedReason(
  value: Exclude<WorldCommandValue, { status: "committed" }>,
): string {
  if (value.status === "refused") return `${value.refusal.code} at ${value.refusal.path}`;
  return value.status === "denied" ? value.reasonCode : value.status;
}

export interface WorldCommandResult {
  readonly commandId: CommandId;
  /** `waiting` is no receipt: nothing is decided yet. */
  readonly outcome: "committed" | "rejected" | "waiting";
  readonly value: WorldCommandValue;
  readonly events: readonly EventEnvelope<string, unknown>[];
}

type SenseResult = Extract<ReturnType<typeof settleVisitorSenses>, { ok: true }>;
