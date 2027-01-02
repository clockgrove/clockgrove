import { AsyncLocalStorage } from "node:async_hooks";
import type {
  DueSchedule,
  DueWorkReader,
  EncodedPartitionCognition,
  EncodedScheduleItem,
  EncodedStateRow,
  EncodedUtilityInput,
  EncodedWorldContinuation,
  InstalledVisitorPolicy,
  JournalExecuteRequest,
  JournalExecuteResult,
  JournalPostCommitNotifier,
  LockedPartitionState,
  PendingWorldWork,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
  RuntimeMetrics,
  TimelineClockPolicy,
  UnshownCommit,
  VisitorLooker,
  WorldCommandAppend,
  WorldCommandJournal,
  WorldCommandStep,
  WorldLearningRead,
  WorldPartitionScope,
} from "@clockgrove/application";
import {
  CLOCK_POLICY_CHANGED,
  commandFamily,
  consolidationCadenceOf,
  decodeStateRows,
  decodeWorldContinuation,
  encodeCanonicalNode,
  GamesUnreadError,
  isVisitorCommand,
  JournalRevisionConflictError,
  JournalRouteNotFoundError,
  LivePartition,
  NO_METRICS,
  namedByCommand,
  readsPossessions,
  recordMetric,
  SpeechNeedsCheck,
  stateRowChanges,
  undoActionOf,
  VISITOR_ANSWER,
  VISITOR_HOLDING,
  VISITOR_REPLY,
  VISITOR_SPEECH,
  VISITOR_WITHDRAW,
  VISITOR_WRITE,
  VisitorBusyError,
  visitorsJudged,
  WorldRousedEarlierError,
  WorldTimeWorkPendingError,
} from "@clockgrove/application";
import { type CommandId, decodeOpaqueId, type EventEnvelope } from "@clockgrove/contracts";
import {
  gameDeadline,
  leastDue,
  nextStepAt,
  passesOrder,
  processDeadline,
} from "./place-deadline.js";
import type { PendingAsk } from "./postgres-ask.js";
import {
  type CaptureMemory,
  captureRowsJson,
  chainCaptures,
  followingCaptures,
  forgetCapture,
} from "./postgres-capture-chain.js";
import { type ColdClaim, coldClaim } from "./postgres-clock-admissions.js";
import { encodeRequest, mapDatabaseError } from "./postgres-journal.js";
import { OwnerSeatTakenError } from "./postgres-owner-placements.js";
import {
  alarmContent,
  declaresGames,
  decodePackContent,
  heldContent,
  heldPacks,
  holdContent,
  packDeclaresGames,
} from "./postgres-pack-content.js";
import { asWorldOwner, decodePartitionCognitionRow } from "./postgres-partition-cognition.js";
import { decayCandidates } from "./postgres-perceptions.js";
import { readSharedWorld } from "./postgres-place-elsewhere.js";
import {
  type GlancedPlace,
  glanceAt,
  type LookedPlace,
  type LookSeeds,
  lookedRows,
  type PlaceGlance,
} from "./postgres-place-glance.js";
import {
  isVisitorEvidence,
  type PlaceCaller,
  PlaceVisitors,
  type ReachedVisitor,
  unshownCommit,
  writesVisitorEvidence,
} from "./postgres-place-visitors.js";
import {
  DUE_ORDER,
  decodeContinuationRow,
  decodePendingScheduleRow,
  encodeSchedules,
  SCHEDULE_COLUMNS,
} from "./postgres-schedules.js";
import { statementInParts } from "./postgres-statement-parts.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import {
  authorizedRead,
  joinsWorldCommandGroup,
  withClientStatement,
  withClientTransaction,
} from "./postgres-transaction.js";
import { lineName } from "./postgres-undo.js";
import { decodeBrought, namedMediaItem, readBringingItem } from "./postgres-visitors.js";
import {
  CLOCK_POLICY_COLUMNS,
  clockPolicyOf,
  DecisionRead,
  decodeLockedPartitionState,
  dueLearners,
  GuardRead,
  type HeldLearnedCognition,
  PostgreSqlWorldCommandJournal,
  permanentDeparture,
  proposalCitation,
  proposalRecorded,
  proposedEvaluation,
  readHeldGuards,
  readHeldLearnedCognition,
  readWitnessedLead,
  record,
  restoring,
  text,
  WORLD_COMMAND_TIMEOUTS,
} from "./postgres-world-command.js";
import { WorldModeRefusedError, worldModeRefusesActions } from "./postgres-world-modes.js";
import { currentTrace, type TraceContext, withTrace } from "./trace-context.js";

/**
 * Where a place owner's partition stands in its memory: what `begin_command` and the reads under its
 * locks would return now, with every act already stepped applied, written or not.
 */
interface PlaceMemory {
  /** Bumped on every reload, so an act stepped against thrown-away memory is never written. */
  readonly incarnation: number;
  /** The place this memory holds; an act for any other runs alone. */
  readonly scope: PlaceScope;
  locked: LockedPartitionState;
  simulationTime: bigint;
  /** The journal head (`timeline_partitions.head_sequence`) and the primary stream's sequence. */
  headSequence: bigint;
  streamSequence: bigint;
  /** The stored continuation once every stepped act is written. */
  continuation: WrittenPlace["continuation"];
  /** `partition_states.document_hash` and `state_hash` once every stepped act is written. */
  stored: WrittenPlace["stored"];
  readonly routingEpoch: bigint;
  /** The clock policy once every stepped act is written: a clock control changes it. */
  clockPolicy: TimelineClockPolicy;
  /** `partition_states.clock_policy` once every stepped act is written, as JSON text. */
  clockPolicyText: string | null;
  readonly cognition: EncodedPartitionCognition | undefined;
  /** Who holds what, where each visitor is and what they know, every stepped act applied. */
  readonly visitors: PlaceVisitors;
  /** Whether another place has said that two players have been in the world, which holds until an undo ends this memory. */
  sharedWorld: boolean;
  emptyWorld: boolean;
  /** Undefined until a committed pass supplies the authored cut. Null means no authored rules. */
  authoredRules: readonly unknown[] | null | undefined;
  /** The learned cognition acts have read, by actor, each fenced by its version. */
  readonly learned: Map<string, HeldLearnedCognition>;
  /** The same place with its world live, which `locked` hands each act's step. */
  live: LivePartition;
  /** The world's rows once every stepped act is written, for an act that does not name the rows it
   * changed: it writes what differs. */
  rows: () => readonly EncodedStateRow[];
  /** `greatest(clock_admitted_horizon, simulation_time)` as read or since admitted; it only grows. */
  admittedHorizon: bigint;
  /** Reads remembered beside this memory (`remember`), thrown away with it. */
  readonly remembered: Map<string, Promise<unknown>>;
  /** Whether players may take their acts back here, so each act is a transaction of its own. */
  readonly takesBack: boolean;
  /** Where the next batch to be written starts from: revision, head, stored state and continuation. */
  written: WrittenPlace;
}

interface PlaceScope {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly partitionId: string;
  readonly spaceId: string;
  readonly streamId: string;
}

interface WrittenPlace {
  readonly revision: bigint;
  readonly headSequence: bigint;
  /**
   * The stored state's hashes. An eventless step (due work that writes no event) changes the state
   * and its schedule rows without a new revision or head, so the state is fenced by what it holds.
   */
  readonly stored: { readonly documentHash: string; readonly stateHash: string };
  /** An eventless chunk changes the continuation without a new revision or head, so it is fenced too. */
  readonly continuation: { readonly hash: string; readonly commandId: string } | null;
  /** The clock facts the place has once written here, which an alarm must cover whatever follows. */
  readonly clock: PlaceClockState;
  /** The stored clock policy, a fence by value, and the policy it holds. */
  readonly clockPolicyText: string | null;
  readonly clockPolicy: TimelineClockPolicy;
}

/** What an act read beside the place, for its batch to check again before it writes the act. */
interface ActFences {
  /** The visitor whose act it is. */
  readonly caller?: PlaceCaller;
  /** The visitors it may have reached. */
  readonly reached?: readonly ReachedVisitor[];
  readonly learned?: ReadonlyMap<string, Pick<HeldLearnedCognition, "version">>;
  readonly bringing?: LockedPartitionState["bringing"];
  readonly proposal?: ReturnType<typeof proposedEvaluation>;
  /** What the act named and its read did not find: its refusal stands while it is still not there. */
  readonly absent?: Readonly<{ item?: string; lead?: WorldLearningRead["lead"] }>;
}

/** What only this act looks up: what it names outside the place, read before it steps. */
type ActEvidence = Pick<ActFences, "bringing" | "proposal" | "absent"> &
  Pick<LockedPartitionState, "witnessedLead">;

/** The clock facts that change with an act, apart from an alarm admission. */
type PlaceClockState = Pick<
  PlaceClockFacts,
  "simulationTime" | "revision" | "continuation" | "nextDueAt" | "gameDeadline"
>;

interface PassFacts {
  readonly perceivedThrough?: string;
  readonly changes: boolean;
  readonly skip?: boolean;
  readonly skippedThrough?: string;
  readonly principal: string;
  readonly hints: boolean;
  readonly pending: boolean;
  readonly line: string | null;
  readonly cursor: { covered: string; carry: Record<string, unknown> } | null;
  readonly depths: Record<string, number> | null;
  readonly controls: readonly { ruleId?: string; enabled: boolean }[] | null;
  readonly authored: readonly unknown[] | null;
}

interface PlaceTransition {
  readonly perceptionsCovered: boolean;
  readonly played: boolean;
  readonly perceptionSteps?: readonly JournalExecuteResult[];
  readonly facts: PassFacts;
  readonly before: LockedPartitionState;
  readonly events: JournalExecuteResult["events"];
  readonly commandType: string;
  readonly line: string;
  readonly pack: ReturnType<typeof heldContent>;
  readonly spaceId: string;
}

// Never expose the unfiltered events or pre-act state on a command receipt.
const transitions = new WeakMap<JournalExecuteResult, PlaceTransition>();

interface QueuedAct {
  readonly writeBatch: (done: () => void, joining?: boolean) => Promise<void>;
  readonly before: LockedPartitionState;
  transition?: PlaceTransition;
  readonly request: JournalExecuteRequest;
  /** Its command's bytes, as the batch sends them. */
  readonly commandHex: string;
  readonly append: WorldCommandAppend;
  readonly fences: ActFences;
  /** The world's rows the act stepped from. */
  readonly held: () => readonly EncodedStateRow[];
  readonly basisRevision: bigint;
  /** Where the place stands once this act is written: the next batch's expected head. */
  readonly after: WrittenPlace;
  readonly incarnation: number;
  readonly idleAdvance: boolean;
  readonly quiet: boolean;
  /** Waits for the act that follows it: no write takes it while nothing is queued behind it. */
  awaited: boolean;
  /** The trace the act arrived in, which its rows and what follows its commit carry as a lone command's
   * would: the write that answers it runs in the trace of whichever act opened the connection. */
  readonly trace: TraceContext | undefined;
  readonly unshown: UnshownCommit | undefined;
  readonly notifier: JournalPostCommitNotifier | undefined;
  readonly act: PlaceActOptions;
  readonly resolve: (result: JournalExecuteResult) => void;
  readonly reject: (error: unknown) => void;
}

/** An act from the moment it is first stepped until its caller has its answer, stepped again or not. */
interface PendingAct {
  readonly bytes: string;
  /** The act's final answer. A {@link PlaceBatchStaleError} says that it ran alone and threw. */
  readonly answer: Promise<JournalExecuteResult>;
}

/** No part of the answer can be spoken. */
export class PlaceAnswerRefusedError extends Error {
  override readonly name = "PlaceAnswerRefusedError";
}

type SpeakLine<T> = (previous: readonly string[]) => Promise<T>;

interface AnswerLine {
  readonly ready: PromiseWithResolvers<string>;
  readonly batch: QueuedAct[];
  readonly journal: PostgreSqlPlaceJournal;
  started: boolean;
}

const answering = new AsyncLocalStorage<AnswerLine>();

/** One caller's act: what it holds for its exact retries once stepped, and whether it went alone. */
interface OwnAct {
  pending?: PendingAct & Pick<PromiseWithResolvers<JournalExecuteResult>, "resolve" | "reject">;
  alone: boolean;
}

/** The batch was refused because the place moved on without this owner (CG040), or an act in it was
 * already decided (CG041). The owner reloads and steps its unanswered acts once more. */
export class PlaceBatchStaleError extends Error {
  constructor(
    readonly decidedCommandId?: string,
    /** The revision the place stood at, when PostgreSQL said. */
    readonly actual?: bigint,
    /** An act of the batch reused a command ID with other bytes (CG001) or has rows PostgreSQL does not
     * take, and PostgreSQL does not say which: every act runs alone, so that act gets its own refusal
     * and the others their answers. */
    readonly alone = false,
  ) {
    super(decidedCommandId ? `place act ${decidedCommandId} already decided` : "place_stale");
    this.name = "PlaceBatchStaleError";
  }
}

/**
 * An act's time was earned on a memory that is gone, or its unwritten steps may not be written yet:
 * it is no answer. The caller earns the time again and steps the act and its due work again. `apart`
 * says to do so through PostgreSQL, one act alone, since its batch cannot say which act is at fault.
 */
export class PlaceTimeStaleError extends Error {
  constructor(readonly apart: boolean) {
    super("place_time_stale");
    this.name = "PlaceTimeStaleError";
  }
}

/** A client act and the due steps its caller stepped before it. */
export interface PlaceActGroup {
  /**
   * An environment boundary is among the steps, stepped before anybody looked for the act's receipt:
   * nothing of the group is written apart from the act, whose batch looks.
   */
  speculative: boolean;
  /** Check the draft before allowing the next deadline to step on it. */
  readonly quiet?: (
    pack: NonNullable<PlaceTransition["pack"]>,
    authored: readonly unknown[] | null,
    before: LockedPartitionState,
    from: bigint,
    through: bigint,
    events: WorldCommandAppend["events"],
    commandId: CommandId,
  ) => boolean;
  barrier?: boolean;
  /** Due steps of the group were lost before they were written: their caller steps them again. */
  dropped?: boolean;
}

/** Runs `work` on a connection of its own: an owner that keeps no socket between invocations opens
 * one per load, write and lone act. */
export type PlaceConnection = <T>(work: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;

/** What an act brings to the journal after its request. */
type PlaceActArguments = [
  step: WorldCommandStep,
  learning?: WorldLearningRead,
  changesetId?: string,
  previewStep?: import("@clockgrove/application").PreviewRunFence,
  visitorPolicy?: InstalledVisitorPolicy["policy"],
  clockPolicyVersion?: bigint,
];

/** What one act brings beside its request: whom its commit notifies, the placement its caller was
 * routed under, a signal for the moment it is stepped into memory, and what counts its round trips. */
export interface PlaceActOptions {
  readonly playerKeys?: import("@clockgrove/application").KeyEncryptionKeys;
  readonly audienceRevision?: bigint;
  readonly ask?: PendingAsk;
  readonly settlement?: {
    readonly values: readonly unknown[];
    committed(): void;
    finish(): Promise<import("@clockgrove/contracts").WorldModeState>;
  };
  readonly admission?: {
    readonly id: string;
    readonly version: string;
    readonly horizon: string;
    readonly prior: string;
  };
  readonly notifier?: JournalPostCommitNotifier;
  readonly fence?: Readonly<{ routingEpoch: bigint; authorityEpoch: bigint }>;
  /**
   * Called once the act is stepped and queued for the next write, with the milliseconds its step
   * took on the memory (0 for an exact retry joining a stepped act); never for an act run alone.
   */
  readonly stepped?: (stepMs: number) => void;
  /** Whether the installed pack can leave this visitor transition to a background pass. */
  readonly canAdvance?: (
    pack: ReturnType<typeof heldContent>,
    events: WorldCommandAppend["events"],
  ) => boolean;
  /** Queue the idle stretch of a played clock behind the act that earned it. */
  readonly settlePlayed?: (facts: PlaceClockFacts, group: PlaceActGroup) => Promise<void>;
  /** The act and due steps this one belongs to. */
  readonly group?: PlaceActGroup;
  /**
   * The caller steps another act of `group` after this one, which its batch then carries too: no
   * write takes this one until an act is queued behind it or the caller calls `release`, however
   * long the act's lookups take. Its caller steps it again if its write fails, with the act.
   */
  readonly followed?: boolean;
  /**
   * The memory (`PlaceClockFacts.incarnation`) the act's time was earned on. The act is decided on
   * that memory, or on committed rows that hold all of it, or fails with `PlaceTimeStaleError`.
   */
  readonly basis?: number;
  /** Runs the act alone, on committed rows. */
  readonly alone?: boolean;
  /**
   * Only looks for the answer the act already has on committed rows, keeping the memory: with none
   * it decides nothing and fails with `PlaceTimeStaleError`.
   */
  readonly receiptOnly?: boolean;
  /** The activation that submitted this act, even when another activation leads the batch. */
  readonly metrics?: RuntimeMetrics;
  /**
   * Wraps each connection this act opens (the load it starts, the batch it leads, its lone run), so
   * its owner counts what the journal sends on its behalf.
   */
  readonly meter?: (client: PostgreSqlClient) => PostgreSqlClient;
  /** The act needs a place load, including one already in progress. */
  readonly onLoad?: () => void;
}

/**
 * The clock facts of the place as its memory holds them, every stepped act applied: what
 * `PostgreSqlWorldOwnerReader.clockOwner` reads, for a live timeline.
 */
export interface PlaceClockFacts {
  readonly gameDeadline?: bigint | null;
  /** Which memory says so: another one may not hold what this one's unwritten acts did. */
  readonly incarnation: number;
  /** Where the place's partition is, and the placement the memory was read under. */
  readonly partitionId: string;
  readonly streamId: string;
  readonly routingEpoch: bigint;
  readonly policy: TimelineClockPolicy;
  readonly simulationTime: bigint;
  readonly revision: bigint;
  readonly horizon: bigint;
  readonly continuation: boolean;
  readonly nextDueAt: bigint | null;
}

export interface PostgreSqlPlaceJournalOptions {
  /** Let earlier perceptions invalidate learned inputs before a played step uses them. */
  readonly beforeDecision?: () => Promise<void> | undefined;
  /** A caller-owned session cannot linger past its answer. */
  readonly turnScoped?: () => boolean;
  /** A lingering writer can outlive the request that pumped the queue. */
  readonly writerConnection?: PlaceConnection;
  readonly looked?: () => LookedPlace | undefined;
  /** The owner's generation (`partition_states.clock_owner_generation`); every batch names it. */
  readonly ownerGeneration: bigint;
  readonly notifier?: JournalPostCommitNotifier;
  readonly fence?: Readonly<{ routingEpoch: bigint; authorityEpoch: bigint }>;
  readonly metrics?: RuntimeMetrics;
  readonly testHooks?: PostgreSqlPlaceJournalTestHooks;
}

export interface PostgreSqlPlaceJournalTestHooks {
  /** Runs before each batch's one call; it may hold the write open or throw to fail it. */
  readonly beforeWrite?: (commandIds: readonly string[]) => Promise<void>;
  /** Runs once a batch has committed, before any of its acts is answered or notified. */
  readonly afterCommit?: (commandIds: readonly string[]) => Promise<void>;
  /** Test-only: the stored function raises after appending every act, so nothing commits. */
  readonly failBeforeCommit?: () => boolean;
}

/**
 * A place owner's journal (issue 1968). It keeps its partition in memory between acts, reading it
 * from PostgreSQL when it starts and again only after a failed write. Each act's kernel step runs
 * against that memory with no database round trip. Every act stepped while a write is in flight goes
 * into the next write: one call to `clockgrove.commit_place_batch`, in one transaction, naming the
 * owner's generation and the head it expects. An act is answered, and its post-commit notifier runs,
 * only once its batch has committed. A failed write throws the memory away; its acts and every act
 * stepped after them are stepped again once against the reloaded place, or fail as the write failed.
 *
 * An act this journal does not batch yet runs alone through `PostgreSqlWorldCommandJournal` once the
 * queue is empty, and the memory is reloaded after it.
 */
export class PostgreSqlPlaceJournal implements WorldCommandJournal, GlancedPlace {
  static transition(result: JournalExecuteResult) {
    return transitions.get(result);
  }

  readonly #open: PlaceConnection;
  /** The one client this journal was given, if it was given one rather than a way to connect. */
  readonly #client: PostgreSqlClient | undefined;
  /** The last capture committed by a batch or by what ran alone, which the next is written against. */
  readonly #captures: CaptureMemory = new Map();
  #memory: PlaceMemory | undefined;
  #learnedRevision = 0;
  #quietHead: WrittenPlace | undefined;
  /** The last save itself fenced and advanced the rule cursor through its entire batch. */
  savedQuietClock(scope: Parameters<PostgreSqlPlaceJournal["clockFacts"]>[0]) {
    if (this.idle && this.#quietHead && this.#quietHead === this.#memory?.written)
      return this.clockFacts(scope);
    return undefined;
  }
  /** The memory each glance was taken of: a write that fails throws that memory away. */
  readonly #glanced = new WeakMap<PlaceGlance, PlaceMemory>();
  /** Reads remembered while no memory is loaded: the memory loaded next keeps them. */
  #seeds = new Map<string, Promise<unknown>>();
  #loading:
    | Promise<{ memory: PlaceMemory; physicalLoad: boolean; empty: boolean; settled: boolean }>
    | undefined;
  #incarnation = 0;
  #queue: QueuedAct[] = [];
  /** Acts stepped and not yet answered, by command ID. */
  readonly #pending = new Map<string, PendingAct>();
  #writing: Promise<void> | undefined;
  /** The batches being written or notified, each with the committed head it was written on. */
  readonly #unnotified = new Set<{ readonly from: bigint; readonly done: Promise<void> }>();
  /** Resolves when the next batch commits or the memory is thrown away: `#writing` spans batches. */
  #settled = Promise.withResolvers<void>();
  /** Set while the last write's connection stays open: gives it the next write. */
  #lingering: ((done?: () => void) => void) | undefined;
  /** Held while an act runs alone: no act steps, loads or writes beside it. */
  #alone: Promise<unknown> | undefined;
  readonly #metrics: RuntimeMetrics;

  constructor(
    client: PostgreSqlClient | PlaceConnection,
    private readonly options: PostgreSqlPlaceJournalOptions,
  ) {
    this.#metrics = options.metrics ?? NO_METRICS;
    if (typeof client === "function") {
      this.#open = client;
      this.#client = undefined;
    } else {
      // One connection holds one transaction: a lookup never opens beside a write.
      let turn: Promise<unknown> = Promise.resolve();
      this.#open = (work) => {
        const run = turn.then(() => work(client));
        turn = run.catch(() => undefined);
        return run;
      };
      this.#client = client;
    }
  }

  /** A connection for `act`'s work, counted by its meter. */
  #connect<T>(
    act: Pick<PlaceActOptions, "meter"> | undefined,
    work: (client: PostgreSqlClient) => Promise<T>,
  ): Promise<T> {
    const meter = act?.meter;
    return this.#open((client) => work(meter === undefined ? client : meter(client)));
  }

  /**
   * How many acts each of the last batches this journal wrote held (for tests and metrics). Only the
   * last {@link BATCH_HISTORY} are kept, so an owner that keeps its journal for the life of a busy
   * place holds a bounded history; `batchesWritten` and `actsWritten` count every batch.
   */
  readonly batches: number[] = [];
  readonly #saved = new Set<CommandId>();

  /** Only a hint to read the receipt. PostgreSQL checks the caller and bytes. */
  saved(id: CommandId): boolean {
    return this.#saved.has(id);
  }

  batchesWritten = 0;
  actsWritten = 0;
  /** How many times this journal read the place from PostgreSQL. */
  loads = 0;
  /** How many batches were refused because the place had moved on without this memory (CG040). */
  staleBatches = 0;

  executeWorldCommand(
    request: JournalExecuteRequest,
    step: WorldCommandStep,
    learning?: WorldLearningRead,
    changesetId?: string,
    previewStep?: import("@clockgrove/application").PreviewRunFence,
    visitorPolicy?: InstalledVisitorPolicy["policy"],
    /** The clock policy version a trusted advance earned its time under, as today's journal takes it. */
    clockPolicyVersion?: bigint,
  ): Promise<JournalExecuteResult> {
    return this.#execute(
      this.options,
      request,
      step,
      learning,
      changesetId,
      previewStep,
      visitorPolicy,
      clockPolicyVersion,
    );
  }

  /** A referee may inspect the live partition, but cannot advance it. Release the
   * synchronous step before the provider starts, even when preparation throws. */
  async readWords<T>(
    request: JournalExecuteRequest,
    act: PlaceActOptions,
    read: (
      locked: LockedPartitionState,
      players: ReturnType<PlaceMemory["live"]["visitors"]["all"]>,
      claim: Record<string, unknown>,
      head: bigint,
    ) => T,
  ): Promise<T> {
    const caller = callerOf(request);
    if (!caller || request.command.type !== "visitor.referee")
      throw new TypeError("Expected visitor words");
    for (;;) {
      while (this.#alone) await this.#alone.catch(() => undefined);
      const memory = await this.#load(request, act);
      if (this.#alone || memory !== this.#memory) continue;
      if (!inScope(request, memory.scope))
        throw new JournalRouteNotFoundError(memory.scope.partitionId);
      if (
        act.fence &&
        (act.fence.routingEpoch !== memory.routingEpoch ||
          act.fence.authorityEpoch !== memory.routingEpoch)
      )
        throw new JournalRevisionConflictError(
          "routing-epoch",
          act.fence.routingEpoch,
          memory.routingEpoch,
        );
      const asked = { caller, everyone: true, persona: undefined };
      if (!memory.visitors.holds(asked)) {
        if (!(await this.#lookUp(memory, act, request, asked, [])))
          throw new JournalRouteNotFoundError(memory.scope.partitionId);
        continue;
      }
      const visiting = memory.visitors.visitorFacts(asked, request.command.payload);
      try {
        return read(
          {
            ...memory.locked,
            ...visiting.locked,
            clockPolicy: memory.clockPolicy,
            ...(memory.sharedWorld && { sharedWorld: true }),
          },
          memory.live.visitors.all(),
          JSON.parse(encodeRequest(request)),
          memory.headSequence,
        );
      } finally {
        memory.live.settle(false);
      }
    }
  }

  /**
   * This journal as one act sees it: its commit notifies `act.notifier`, it is fenced by the
   * placement its caller was routed under, and `act.stepped` says when it is in memory.
   */
  forAct(act: PlaceActOptions, clockPolicyVersion?: bigint): WorldCommandJournal {
    return {
      executeWorldCommand: (request, step, learning, changesetId, previewStep, visitorPolicy) =>
        this.#execute(
          act,
          request,
          step,
          learning,
          changesetId,
          previewStep,
          visitorPolicy,
          clockPolicyVersion,
        ),
      recordUtilityAnswer: (request, answer) =>
        this.#serialized(() =>
          this.#connect(act, (client) =>
            this.#lone(client, act).recordUtilityAnswer(request, answer),
          ),
        ),
      recordedUtilityDecisions: (request, commandId) =>
        this.#serialized(() =>
          this.#connect(act, (client) =>
            this.#lone(client, act).recordedUtilityDecisions(request, commandId),
          ),
        ),
      recordRefereeAnswer: (request, answer) =>
        this.#serialized(() =>
          this.#connect(act, (client) =>
            this.#lone(client, act).recordRefereeAnswer(request, answer),
          ),
        ),
    };
  }

  /** Step each line up to its journal write so the next can cite its speech event. The
   * private batch never joins the ordinary queue, even when a lookup yields between lines. */
  async answer<T>(lines: readonly SpeakLine<T>[]): Promise<T[]> {
    if (!lines.length) return [];
    return this.#drained(async () => {
      const batch: QueuedAct[] = [];
      const spoken: string[] = [];
      const answers: Promise<T>[] = [];
      try {
        for (const speak of lines) {
          const ready = Promise.withResolvers<string>();
          const line: AnswerLine = { journal: this, batch, ready, started: false };
          const answer = answering.run(line, () => speak(spoken));
          // A refusal before the journal was reached must also release the waiter.
          answer.then(() => ready.reject(new PlaceAnswerRefusedError()), ready.reject);
          answers.push(answer);
          spoken.push(await ready.promise);
        }
        if (batch.some((act) => act.incarnation !== this.#memory?.incarnation))
          throw new PlaceBatchStaleError();
        const notify = await this.#write(this.#open, batch);
        await notify?.();
        return await Promise.all(answers);
      } catch (error) {
        this.forget();
        for (const act of batch) act.reject(error);
        // The owner re-earns time and checks every receipt together under the same locks.
        if (error instanceof PlaceBatchStaleError) throw new PlaceTimeStaleError(true);
        throw error;
      }
    });
  }

  #answerLine(): AnswerLine | undefined {
    const line = answering.getStore();
    return line?.journal === this ? line : undefined;
  }

  #blocked(): boolean {
    return this.#alone !== undefined && !this.#answerLine();
  }

  /** Runs one act and gives its final answer to every exact retry that joined it meanwhile. */
  async #execute(
    act: PlaceActOptions,
    request: JournalExecuteRequest,
    ...rest: PlaceActArguments
  ): Promise<JournalExecuteResult> {
    const own: OwnAct = { alone: false };
    const settle = () => own.pending && this.#pending.delete(request.command.commandId);
    try {
      const result = await this.#decide(own, act, request, ...rest);
      settle();
      own.pending?.resolve(result);
      return result;
    } catch (error) {
      settle();
      // What a lone run throws is for its own caller (a paid call to make, say): a retry asks the
      // committed rows itself.
      own.pending?.reject(own.alone ? new PlaceBatchStaleError() : error);
      throw error;
    }
  }

  async #decide(
    own: OwnAct,
    act: PlaceActOptions,
    request: JournalExecuteRequest,
    step: WorldCommandStep,
    learning?: WorldLearningRead,
    changesetId?: string,
    previewStep?: import("@clockgrove/application").PreviewRunFence,
    visitorPolicy?: InstalledVisitorPolicy["policy"],
    clockPolicyVersion?: bigint,
  ): Promise<JournalExecuteResult> {
    const { basis, group } = act;
    const line = this.#answerLine();
    if (line) {
      if (line.started || request.command.type !== VISITOR_ANSWER)
        throw new PlaceAnswerRefusedError();
      line.started = true;
    }
    const runAlone = (step: WorldCommandStep, basis?: number, sent = request) => {
      if (line) throw new PlaceBatchStaleError();
      own.alone = true;
      return this.#runAlone(
        act,
        sent,
        step,
        learning,
        changesetId,
        previewStep,
        visitorPolicy,
        clockPolicyVersion,
        basis,
      );
    };
    // A lone run finds a decided receipt before it steps: the first answer, or no act at all.
    // The look names no expected revision: due steps may have moved the place past it, and a conflict
    // would hide that there is no receipt.
    const receiptOnly = () =>
      runAlone(
        () => {
          throw new PlaceTimeStaleError(true);
        },
        undefined,
        { ...request, command: { ...request.command, expected: {} } },
      );
    if (act.receiptOnly) return receiptOnly();
    const alone = () => {
      // Only a batch writes the alarm receipt. Let the owner admit before running a lone step.
      if (act.admission) throw new PlaceTimeStaleError(true);
      if (group?.speculative) {
        // A lone run writes what is queued first: not a boundary nobody has checked a receipt for.
        if (act.followed) throw new PlaceTimeStaleError(true);
        if (this.#holds(group)) return receiptOnly();
      }
      if (group !== undefined) this.#unhold(group);
      return runAlone(step, basis);
    };
    if (
      // A guard may have learned of a wrong since the last act, even without a decision due.
      learning?.deals !== undefined ||
      learning?.discretion !== undefined ||
      learning?.meeting !== undefined ||
      learning?.encounters !== undefined ||
      // A pending model receipt and a private response must both use the lone journal.
      (visitorPolicy?.residentDecisions?.length &&
        ["visitor.commons", "visitor.move", "visitor.join", "visitor.try"].includes(
          request.command.type,
        )) ||
      learning?.guards !== undefined ||
      act.alone === true ||
      // A client inside an enclosing transaction commits when that transaction does, not here.
      (this.#client !== undefined && joinsWorldCommandGroup(this.#client)) ||
      !batchableRequest(request) ||
      changesetId !== undefined ||
      previewStep !== undefined
    )
      return alone();
    const caller = callerOf(request);
    if (isVisitorCommand(request.command.type) && caller === undefined) return alone();
    // A withdrawal is rare and reads what no act before it left in memory, which it reads afresh.
    // So are writing on a thing and answering one.
    if (READ_AFRESH.has(request.command.type)) return alone();
    // An undo changes the whole place at once, which it reads afresh.
    if (request.recallElsewhere || undoActionOf(request.command.type, request.command.payload))
      return alone();
    // An exact retry is the same bytes from the same visitor: another's answer is not theirs.
    const { principalId, worldMembershipId, personaId } = request.command.attribution;
    const commandHex = hex(request.commandBytes);
    const bytes = JSON.stringify([commandHex, principalId, worldMembershipId, personaId]);
    let evidence: ActEvidence | undefined;
    const advanced = new Set<string>();
    let checkedPerceptions = false;
    let guards: Awaited<ReturnType<typeof readHeldGuards>>;
    let askedShared: PlaceMemory | undefined;
    for (let stale = false; ; ) {
      // An exact retry of an act still waiting for its answer gets that answer, however often the act
      // is stepped again first.
      // Its lane goes free as the stepped act's did; it keeps its slot and deadline until the answer.
      if (line && this.#pending.has(request.command.commandId)) return alone();
      let waiting = own.pending ? undefined : this.#pending.get(request.command.commandId);
      if (waiting !== undefined && waiting.bytes !== bytes) {
        // Other bytes under a pending act's ID: whether the ID is taken is for the committed rows to
        // say once that act settles, since its write may yet fail and leave the ID unused.
        while (waiting !== undefined && waiting.bytes !== bytes) {
          await waiting.answer.catch(() => undefined);
          waiting = this.#pending.get(request.command.commandId);
        }
        if (waiting === undefined) return alone();
      }
      if (waiting !== undefined) {
        if (act.admission) return alone();
        act.stepped?.(0);
        try {
          return await waiting.answer;
        } catch (error) {
          if (!(error instanceof PlaceBatchStaleError || error instanceof PlaceTimeStaleError))
            throw error;
          if (act.followed) throw error;
          return alone();
        }
      }
      while (!line && this.#alone) await this.#alone.catch(() => undefined);
      let memory: PlaceMemory;
      try {
        memory = await this.#load(request, act);
      } catch (error) {
        // Not a ready live place (a branch, say): today's journal decides it, as it always has.
        if (error instanceof JournalRouteNotFoundError) return alone();
        throw error;
      }
      if ((!line && this.#alone) || memory !== this.#memory) continue;
      if (basis !== undefined && basis !== memory.incarnation) throw new PlaceTimeStaleError(false);
      // The same command may have been stepped while this one waited: look again.
      if (!own.pending && this.#pending.has(request.command.commandId)) continue;
      // Another place, or a precondition the memory does not meet: memory may be ahead of the
      // committed place (acts not yet written) or behind it (another writer), so only a lone command,
      // which finds a decided receipt first and then checks against committed rows, may answer.
      if (
        !inScope(request, memory.scope) ||
        !meetsExpected(request, memory) ||
        (act.fence !== undefined &&
          (act.fence.routingEpoch !== memory.routingEpoch ||
            act.fence.authorityEpoch !== memory.routingEpoch)) ||
        // A caller's clock-policy version is met by the policy once every stepped act is written:
        // if a write before this act's fails, this act fails with it, and nothing of it is seen.
        (clockPolicyVersion !== undefined && clockPolicyVersion !== memory.clockPolicy.version)
      )
        return alone();
      // Only a world with an undo line can cancel a queued turn in another place.
      // Its lone transaction checks the waiting row under the undo lock.
      if (memory.takesBack && request.waitingTurn) return alone();
      // Whether a name is taken anywhere in the world is asked, and held, in the transaction that commits
      // what is made: one creation after another, so the second of a name finds the first.
      if (memory.live.head.place && namedByCommand(request.command)) return alone();
      // A resident proposal freezes current membership roles just like a visitor proposal.
      if (
        request.command.type === "world.advance" &&
        visitorPolicy?.commons?.voters?.some((v) => v.proposeAt !== undefined) &&
        memory.live.visitors.all().length
      )
        return alone();
      // Recheck the memberships of standing visitors under the command lock.
      if (memory.live.visitors.instructed?.()) return alone();
      // Whether everyone in a lift may raise the thing, or go where one leads, reads their roles,
      // which no place keeps in memory: they are read, and their memberships locked, with the lone act.
      if (
        visitorsJudged(
          request.command,
          memory.live.head.lifts,
          memory.live.visitors,
          visitorPolicy?.mobility?.bindings.some((b) => b.scopeType === "role")
            ? memory.live.head.gifts
            : undefined,
          memory.live.head.holdsFor,
        ).length > 0
      )
        return alone();
      // Players enter by the first place, so only it knows of all of them. Another asks it for each act
      // until there have been two.
      const { place } = memory.live.head;
      if (
        place !== undefined &&
        !place.first &&
        !memory.sharedWorld &&
        askedShared !== memory &&
        !memory.live.visitors.shared()
      ) {
        try {
          memory.sharedWorld = await this.#connect(act, (client) =>
            withClientTransaction(
              client,
              { authorization: request.authorization, begin: "BEGIN READ ONLY" },
              () =>
                asWorldOwner(client, request.authorization, request.command.target, () =>
                  readSharedWorld(client, request.command.target),
                ),
            ),
          );
        } catch {
          return alone();
        }
        askedShared = memory;
        continue;
      }
      const passes = passesOrder(nextStepAt(memory.live.head.orders), request.command);
      const asked = PlaceVisitors.asked(
        request,
        caller,
        visitorPolicy,
        passes || (caller !== undefined && memory.clockPolicy.time === "play"),
      );
      const learners =
        learning === undefined
          ? []
          : dueLearners(memory.locked, learning.actorIds, learning.decides, learning.through);
      for (const actor of advanced) if (!learners.includes(actor)) learners.push(actor);
      if (advanced.size) learners.sort();
      const unread = learners.filter((actorId) => !memory.learned.has(actorId));
      if (evidence === undefined || unread.length > 0 || !memory.visitors.holds(asked)) {
        // What an act needs beside the place is read once and kept; the act then looks again, since
        // others may have stepped meanwhile. What cannot be read is for the lone run to answer.
        try {
          evidence ??= await this.#evidence(act, request, learning);
          if (!(await this.#lookUp(memory, act, request, asked, unread))) return alone();
        } catch {
          return alone();
        }
        continue;
      }
      if (!checkedPerceptions && learners.length && memory.clockPolicy.time === "play") {
        checkedPerceptions = true;
        const pending = this.options.beforeDecision?.();
        if (pending) {
          // The pass may discard a cached input. Recheck the place and the learners
          // before opening the live step, while there is still nothing to roll back.
          await pending;
          continue;
        }
      }
      const locked = memory.locked;
      const from = memory.simulationTime;
      const visiting =
        asked.caller !== undefined
          ? memory.visitors.visitorFacts(
              { ...asked, caller: asked.caller },
              request.command.payload,
            )
          : asked.everyone
            ? memory.visitors.physicalFacts()
            : undefined;
      const learned = new Map(learners.map((id) => [id, memory.learned.get(id)!]));
      let append: WorldCommandAppend;
      const stepStarted = performance.now();
      try {
        append = step({
          ...locked,
          ...visiting?.locked,
          // Nobody can have reached another place before this world's first entry. A concurrent
          // entry must change this same first place, whose head and state the batch fences.
          ...(memory.emptyWorld &&
          memory.live.head.place?.first &&
          request.command.type === "visitor.join"
            ? { elsewhere: { players: 0, present: false, memberships: [] } }
            : {}),
          ...(learning?.guardsProperty && {
            guardEvidenceFor: (ids: readonly string[]) => {
              const watching = ids.filter((id) => learning.guardsProperty?.(id));
              if (watching.some((id) => !guards?.versions.has(id))) throw new GuardRead(watching);
              return guards?.beliefs ?? [];
            },
          }),
          ...DecisionRead.check(learning, learners),
          learnedActors: learners,
          ...(readsPossessions(request.command) || learning?.possessions || passes
            ? { holdings: { possessions: memory.visitors.possessions, presentPersonas: [] } }
            : {}),
          ...(evidence.bringing === undefined ? {} : { bringing: evidence.bringing }),
          ...(memory.sharedWorld && { sharedWorld: true as const }),
          policyProposalAuthorized: evidence.proposal !== undefined,
          clockPolicy: memory.clockPolicy,
          ...(evidence.witnessedLead === undefined
            ? {}
            : { witnessedLead: evidence.witnessedLead }),
          ...(learned.size === 0
            ? {}
            : {
                learned: {
                  beliefs: [...learned.values()].flatMap(({ beliefs }) => beliefs),
                  episodes: [...learned.values()].flatMap(({ episodes }) => episodes),
                },
              }),
        });
      } catch (error) {
        memory.live.settle(false);
        // A listener only sends the words for screening. Never release unchecked speech on
        // this evidence: an unheard act still needs its full batch fence at commit.
        if (
          error instanceof SpeechNeedsCheck &&
          act.audienceRevision === memory.locked.revision &&
          memory.written.revision === memory.locked.revision
        )
          throw error;
        if (error instanceof DecisionRead) {
          if (guards) return alone();
          for (const actor of error.actors) advanced.add(actor);
          continue;
        }
        if (error instanceof GuardRead) {
          if (learners.length) return alone();
          // Never await with a place open. Step again after the read, checking
          // the audience against any movement since, and fence even a miss.
          const ids = [...new Set([...(guards?.versions.keys() ?? []), ...error.actors])];
          const { authorization } = request;
          guards = await this.#connect(act, (client) =>
            withClientTransaction(
              client,
              { authorization, begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" },
              () =>
                asWorldOwner(client, authorization, memory.scope, () =>
                  readHeldGuards(client, request.command.target, ids),
                ),
            ),
          );
          if (!guards) return alone();
          continue;
        }
        // Work the owner must step first is no answer: the owner steps it on this memory, and the act
        // on top of it. If any of it is out of date, their write fails and both are stepped again.
        // Nor is a step that meets what ends a player's wait: the owner steps to that moment instead.
        // Nor is a control asking for the world's games: its caller steps it again with them.
        // A busy act has no batch to check the caller. Require admission before queueing it.
        if (error instanceof VisitorBusyError && !memory.visitors.holds(asked, true)) {
          await this.#lookUp(memory, act, request, asked, [], true);
          continue;
        }
        if (
          error instanceof VisitorBusyError ||
          error instanceof WorldTimeWorkPendingError ||
          error instanceof WorldRousedEarlierError ||
          error instanceof GamesUnreadError
        )
          throw error;
        // Memory may be ahead of the committed place or behind it, so nothing thrown while stepping
        // on it is an answer: the act runs alone, after the writes before it, on committed rows, and
        // the memory is checked afterwards. A decided refusal is a result, not a throw, and batches.
        return alone();
      }
      if (!batchableAppend(request, append)) {
        memory.live.settle(false);
        return alone();
      }
      const held = memory.rows;
      try {
        applyAppend(memory, append);
        if (request.command.type === "visitor.join") memory.emptyWorld = false;
      } catch {
        // Some of the act may already be in the memory, so nothing more steps on it.
        this.forget();
        return alone();
      }
      const { bringing, proposal, absent } = evidence;
      const fences: ActFences = {
        ...(asked.caller === undefined ? {} : { caller: asked.caller }),
        ...(visiting === undefined ? {} : { reached: visiting.reached }),
        ...(guards ? { learned: guards.versions } : learned.size === 0 ? {} : { learned }),
        ...(bringing === undefined ? {} : { bringing }),
        ...(proposal === undefined ? {} : { proposal }),
        ...(absent === undefined ? {} : { absent }),
      };
      const after: WrittenPlace = {
        revision: memory.locked.revision,
        headSequence: memory.headSequence,
        stored: memory.stored,
        continuation: memory.continuation,
        clock: clockStateOf(memory.locked, memory.live, memory.simulationTime),
        clockPolicyText: memory.clockPolicyText,
        clockPolicy: memory.clockPolicy,
      };
      const settlePlayed =
        group &&
        act.settlePlayed &&
        append.outcome === "committed" &&
        append.clockPolicy?.time === "play" &&
        append.clockPolicy.running &&
        append.clockPolicy.simulationAnchor > after.clock.simulationTime &&
        !after.clock.continuation &&
        (after.clock.nextDueAt === null ||
          after.clock.nextDueAt > append.clockPolicy.simulationAnchor) &&
        memory.authoredRules === null &&
        act.canAdvance?.(
          locked.packContentHash ? heldContent(locked.packContentHash) : undefined,
          append.events,
        )
          ? act.settlePlayed
          : undefined;
      let quiet = false;
      if (group?.quiet) {
        const pack = locked.packContentHash && heldContent(locked.packContentHash);
        try {
          quiet =
            !!pack &&
            !after.clock.continuation &&
            after.clock.simulationTime > from &&
            memory.authoredRules !== undefined &&
            group.quiet(
              pack,
              memory.authoredRules,
              locked,
              from,
              after.clock.simulationTime,
              append.events,
              request.command.commandId,
            );
        } catch {
          // An inconclusive preview leaves the transition to the ordinary committed pass.
          quiet = false;
        }
        if (!quiet) group.barrier = true;
      }
      const queued = new Promise<JournalExecuteResult>((resolve, reject) => {
        (line?.batch ?? this.#queue).push({
          // The preceding writer may pump this batch while reading its own answer.
          writeBatch: AsyncLocalStorage.bind((done, joining) => this.#writeQueued(done, joining)),
          before: locked,
          request,
          commandHex,
          append,
          fences,
          held,
          basisRevision: locked.revision,
          after,
          incarnation: memory.incarnation,
          idleAdvance: settlePlayed !== undefined,
          quiet,
          awaited: settlePlayed !== undefined || (act.followed === true && group !== undefined),
          trace: currentTrace(),
          unshown: unshownCommit(request, append, locked),
          notifier: act.notifier,
          act,
          resolve,
          reject: (error) => {
            if (act.followed && group !== undefined) group.dropped = true;
            reject(error);
          },
        });
      });
      if (line) {
        const speech = append.events.find((event) => event.type === VISITOR_SPEECH);
        if (append.outcome === "rejected" || !speech) line.ready.reject(new PlaceBatchStaleError());
        else line.ready.resolve(speech.eventId);
        return queued;
      }
      if (own.pending === undefined) {
        const { promise, resolve, reject } = Promise.withResolvers<JournalExecuteResult>();
        // Nobody may have joined it.
        promise.catch(() => undefined);
        own.pending = { bytes, answer: promise, resolve, reject };
        this.#pending.set(request.command.commandId, own.pending);
      }
      if (settlePlayed && group) {
        queued.catch(() => undefined);
        try {
          await settlePlayed(factsOf(memory, after.clock), group);
        } finally {
          this.release(group);
        }
      }
      // Let simultaneous visitor submissions already stepping on this turn join the write.
      if (group && !act.followed && isVisitorCommand(request.command.type))
        queueMicrotask(() => this.#pump());
      else this.#pump();
      act.stepped?.(performance.now() - stepStarted);
      try {
        return await queued;
      } catch (error) {
        if (!(error instanceof PlaceBatchStaleError)) throw error;
        // Its caller earns the time again and steps it again with the act that follows it.
        if (act.followed) throw error;
        if (basis !== undefined) {
          if (error.alone || error.decidedCommandId === request.command.commandId)
            return receiptOnly();
          throw new PlaceTimeStaleError(false);
        }
        // Stale twice: another writer keeps moving the place. A lone command waits for its locks and
        // decides on committed rows, as today's journal does.
        if (error.alone || error.decidedCommandId === request.command.commandId || stale)
          return alone();
        stale = true;
        evidence = undefined;
        guards = undefined;
      }
    }
  }

  /**
   * What only this act names outside the place: the offer a Lead answers, a policy proposal's
   * recorded evaluation, a bring's media item. An offer or item that is not there is `absent`: the act
   * is refused for it, and its batch checks that it is still not there.
   */
  async #evidence(
    act: PlaceActOptions,
    request: JournalExecuteRequest,
    learning: WorldLearningRead | undefined,
  ): Promise<ActEvidence> {
    const { authorization, command } = request;
    const lead = learning?.lead;
    const item = command.type === "visitor.bring" ? namedMediaItem(command.payload) : undefined;
    const proposes = command.type === "actor.policy-propose";
    if (lead === undefined && item === undefined && !proposes) return {};
    const scope = {
      tenantId: authorization.tenantId,
      worldId: command.target.worldId,
      timelineId: command.target.timelineId,
      partitionId: request.route!.partitionId,
    };
    return this.#connect(act, (client) =>
      withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
        if (lead !== undefined) {
          const witnessedLead = await asWorldOwner(client, authorization, scope, () =>
            readWitnessedLead(client, scope, lead),
          );
          return witnessedLead ? { witnessedLead } : { absent: { lead } };
        }
        if (item !== undefined) {
          const bringing = await readBringingItem(client, scope, item);
          return bringing ? { bringing } : { absent: { item } };
        }
        // A proposal nobody recorded is refused by its step, a decided refusal like any other.
        return (await proposalRecorded(client, request, false))
          ? { proposal: proposedEvaluation(request) }
          : {};
      }),
    );
  }

  /**
   * Reads into `memory` the visitor facts and learned cognition an act needs and it lacks, in one
   * snapshot. `false` when learned cognition does not decode: the lone run reports that.
   */
  async #lookUp(
    memory: PlaceMemory,
    act: PlaceActOptions,
    request: JournalExecuteRequest,
    asked: ReturnType<typeof PlaceVisitors.asked>,
    learners: readonly string[],
    checkCaller = false,
  ): Promise<boolean> {
    // A perception can invalidate even a cache miss while its snapshot is in flight.
    const revision = this.#learnedRevision;
    const held = memory.visitors.holds(asked, checkCaller);
    if (learners.length === 0 && held) return true;
    const { authorization } = request;
    const route = {
      tenantId: authorization.tenantId,
      worldId: request.command.target.worldId,
      timelineId: request.command.target.timelineId,
      partitionId: request.route!.partitionId,
      spaceId: request.route!.spaceId,
    };
    if (held && memory.clockPolicy.time === "play") {
      const learned = await this.#connect(act, (client) =>
        readHeldLearnedCognition(client, route, learners, {
          ...authorization,
          privacyCeiling: ownerPrivacyCeiling(authorization),
        }),
      );
      if (learned === "malformed-row") return false;
      if (revision === this.#learnedRevision)
        for (const [actorId, held] of learned) memory.learned.set(actorId, held);
      return true;
    }
    return this.#connect(act, (client) =>
      withClientTransaction(
        client,
        { authorization, begin: "BEGIN ISOLATION LEVEL REPEATABLE READ" },
        async () => {
          await memory.visitors.read(client, authorization, route, asked);
          if (learners.length === 0) return true;
          const learned = await asWorldOwner(client, authorization, route, () =>
            readHeldLearnedCognition(client, route, learners),
          );
          if (learned === "malformed-row") return false;
          if (revision === this.#learnedRevision)
            for (const [actorId, held] of learned) memory.learned.set(actorId, held);
          return true;
        },
      ),
    );
  }

  /** The owner recorded what these actors learned: the next act that needs it reads it again, where
   * its batch would otherwise be refused as stale. */
  learnedChanged(actorIds: readonly string[]): void {
    this.#learnedRevision++;
    for (const actorId of actorIds) this.#memory?.learned.delete(actorId);
  }

  /** Records a utility answer as today's journal does, alone, after every act before it is written. */
  recordUtilityAnswer(request: JournalExecuteRequest, answer: unknown): Promise<void> {
    return this.#serialized(() =>
      this.#connect(undefined, (client) =>
        this.#lone(client, this.options).recordUtilityAnswer(request, answer),
      ),
    );
  }

  /** Reads what a command recorded, after every act before this is written. */
  recordedUtilityDecisions(request: JournalExecuteRequest, commandId: string): Promise<unknown> {
    return this.forAct(this.options).recordedUtilityDecisions!(request, commandId);
  }

  /** Records a referee answer as today's journal does, alone, after every act before it is written. */
  recordRefereeAnswer(
    request: JournalExecuteRequest,
    answer:
      | NonNullable<LockedPartitionState["refereeDecision"]>["answer"]
      | NonNullable<LockedPartitionState["characterAnswers"]>,
  ): Promise<void> {
    return this.forAct(this.options).recordRefereeAnswer!(request, answer);
  }

  /** The caller of `group` is done: due steps no act followed (it was refused, say) still go. */
  release(group: PlaceActGroup): void {
    this.#unhold(group);
    this.#pump();
  }

  #unhold(group: PlaceActGroup): void {
    for (const act of this.#queue) if (act.act.group === group) act.awaited = false;
  }

  #holds(group: PlaceActGroup): boolean {
    return this.#queue.some((act) => act.awaited && act.act.group === group);
  }

  /** How many queued acts the next write takes: all but the held steps no act is queued behind. */
  #writable(): number {
    return this.#queue.findLastIndex((act) => !act.awaited) + 1;
  }

  #settle(): void {
    this.#settled.resolve();
    this.#settled = Promise.withResolvers<void>();
  }

  /** Drops the memory; the next act reloads it. */
  forget(): void {
    this.#memory = undefined;
    this.#settle();
    this.#seeds = new Map();
    this.#incarnation += 1;
  }

  /**
   * Runs `operation` once every act stepped before it is written, with no act stepped, loaded or
   * written beside it. Keep the drained memory only while the saved place still matches.
   */
  exclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.#serialized(operation);
  }

  /**
   * Waits while an act runs alone or the memory loads, then says whether the memory holds the place
   * (`clockFacts` can say): a lone act that rolled back leaves the memory as it found it.
   */
  async ready(
    scope: Readonly<{ tenantId: string; worldId: string; timelineId: string; spaceId: string }>,
  ): Promise<boolean> {
    while (this.#blocked() || this.#loading !== undefined) {
      if (this.#blocked()) await this.#alone?.catch(() => undefined);
      await this.#loading?.catch(() => undefined);
    }
    return this.clockFacts(scope) !== undefined;
  }

  /** Whether every act stepped so far is written or failed: nothing waits for a write. */
  get idle(): boolean {
    return this.#writing === undefined && this.#queue.length === 0;
  }

  /** Only a process deadline can pass without a scheduled actor or a standing order answering. */
  quietDeadline(facts: PlaceClockFacts): boolean {
    const memory = this.#memory;
    const at = facts.nextDueAt;
    if (
      !memory ||
      memory.incarnation !== facts.incarnation ||
      memory.authoredRules === undefined ||
      at === null ||
      facts.continuation ||
      memory.live.visitors.instructed?.() ||
      memory.locked.schedules.some((schedule) => BigInt(schedule.dueAt) <= at)
    )
      return false;
    // Orders, rounds and other obligations share the due index with declared processes. The
    // materials' exposure interval does too: a step in which something changed ends its group.
    const { elements: _materials, ...head } = memory.live.head;
    const other = processDeadline(head, false);
    if (other !== null && other <= at) return false;
    const hash = memory.locked.packContentHash;
    return !!hash && !!heldContent(hash);
  }

  /**
   * The place's clock facts as the memory holds them, or `undefined` when the memory is not loaded
   * or holds another place, or while an act runs alone or the memory loads.
   */
  clockFacts(
    scope: Readonly<{ tenantId: string; worldId: string; timelineId: string; spaceId: string }>,
  ): PlaceClockFacts | undefined {
    const memory = this.#memory;
    if (
      memory === undefined ||
      this.#blocked() ||
      this.#loading !== undefined ||
      memory.scope.tenantId !== scope.tenantId ||
      memory.scope.worldId !== scope.worldId ||
      memory.scope.timelineId !== scope.timelineId ||
      memory.scope.spaceId !== scope.spaceId
    )
      return undefined;
    return factsOf(memory, clockStateOf(memory.locked, memory.live, memory.simulationTime));
  }

  holds(scope: Parameters<PostgreSqlPlaceJournal["clockFacts"]>[0]) {
    return this.clockFacts(scope) !== undefined;
  }

  /**
   * What a look reads of the place as the memory holds it, every stepped act applied; `undefined` as
   * for `clockFacts`, or before the first act has made its world live.
   */
  glance(
    scope: Readonly<{ tenantId: string; worldId: string; timelineId: string; spaceId: string }>,
    visitor: VisitorLooker,
    seeds: LookSeeds,
  ): PlaceGlance | undefined {
    const memory = this.clockFacts(scope) && this.#memory;
    if (memory === undefined) return undefined;
    const { live, visitors, headSequence, locked, clockPolicy } = memory;
    const { revision, packContentHash } = locked;
    const at = {
      document: live.document,
      heldForAct: this.#queue.at(-1)?.awaited === true,
      headSequence,
      revision,
      packContentHash,
      clockPolicy,
      brought: visitors.brought,
      fence: {
        partitionId: memory.scope.partitionId,
        streamId: memory.scope.streamId,
        routingEpoch: memory.routingEpoch,
        ownerGeneration: this.options.ownerGeneration,
      },
    };
    const glance = glanceAt(live, at, visitor, seeds);
    if (glance !== undefined) this.#glanced.set(glance, memory);
    return glance;
  }

  async committed(glance: PlaceGlance): Promise<boolean> {
    const memory = this.#glanced.get(glance);
    while (memory !== undefined && memory === this.#memory) {
      if (memory.written.headSequence >= glance.headSequence) return true;
      // Due steps held for the act that found them wait too: their caller always releases them.
      if (this.#writing === undefined && this.#queue.length === 0) return false;
      await this.#settled.promise;
    }
    return false;
  }

  /**
   * The clock facts an alarm plan covers: the committed place's, with the earliest deadline and any
   * open continuation of the acts still waiting for their write, under the committed clock policy
   * and, while a clock control waits for its write, under the policy it sets too. Whether those
   * writes commit or fail, the earliest of their plans wakes no later than the place left behind
   * needs. `undefined` as for `clockFacts`.
   */
  alarmFacts(
    scope: Readonly<{ tenantId: string; worldId: string; timelineId: string; spaceId: string }>,
  ): readonly PlaceClockFacts[] | undefined {
    const stepped = this.clockFacts(scope);
    const memory = this.#memory;
    if (stepped === undefined || memory === undefined) return undefined;
    const committed = factsOf(memory, memory.written.clock, memory.written.clockPolicy);
    const covered = {
      ...committed,
      continuation: committed.continuation || stepped.continuation,
      gameDeadline: leastDue([committed.gameDeadline ?? null, stepped.gameDeadline ?? null]),
      nextDueAt: leastDue([committed.nextDueAt, stepped.nextDueAt]),
    };
    return memory.clockPolicyText === memory.written.clockPolicyText
      ? [covered]
      : [covered, { ...covered, policy: memory.clockPolicy }];
  }

  /**
   * A read the owner looks up beside the place (a route, say), remembered under `key` until the
   * memory is thrown away. A read made while no memory is loaded (the act that loads it) is kept by
   * the memory loaded next. `undefined` while an act runs alone, so the caller reads it itself.
   */
  remember<T>(key: string, read: () => Promise<T>): Promise<T> | undefined {
    if (this.#blocked()) return undefined;
    const held = this.#memory?.remembered ?? this.#seeds;
    let remembered = held.get(key) as Promise<T> | undefined;
    if (remembered === undefined) {
      remembered = read();
      held.set(key, remembered);
      remembered.catch(() => {
        if (held.get(key) === remembered) held.delete(key);
      });
    }
    return remembered;
  }

  /**
   * The due work of the place as its memory holds it, every stepped act applied: what `fallback`
   * would read once those acts are written. Due work built from it names the revision the memory
   * holds, so it steps on the memory and goes into the next batch (issue 1968, decision of
   * 2026-12-23). While the memory cannot say (not loaded, another place, an act alone or a load
   * under way), `fallback` reads PostgreSQL, and an act built from that read runs alone unless the
   * memory meets it.
   */
  dueWork(fallback: DueWorkReader): DueWorkReader {
    const held = (scope: WorldPartitionScope) => {
      const memory = this.#memory;
      return memory === undefined ||
        this.#blocked() ||
        this.#loading !== undefined ||
        memory.scope.tenantId !== scope.tenantId ||
        memory.scope.worldId !== scope.worldId ||
        memory.scope.timelineId !== scope.timelineId ||
        memory.scope.partitionId !== scope.partitionId
        ? undefined
        : memory;
    };
    return {
      pendingWork: (
        authorization: RuntimeAuthorizationContext,
        scope: WorldPartitionScope,
      ): Promise<PendingWorldWork | undefined> => {
        const memory = held(scope);
        if (memory === undefined) return fallback.pendingWork(authorization, scope);
        const { locked } = memory;
        return Promise.resolve({
          revision: locked.revision,
          simulationTime: memory.simulationTime,
          ...pendingDeadlines(locked, memory.live),
          ...(locked.continuation === undefined ? {} : { continuation: locked.continuation }),
        });
      },
      dueSchedules: (
        authorization: RuntimeAuthorizationContext,
        scope: WorldPartitionScope,
        through: bigint,
      ): Promise<readonly DueSchedule[]> => {
        const memory = held(scope);
        if (memory === undefined) return fallback.dueSchedules(authorization, scope, through);
        // The memory's schedules are pending and in the due index's order.
        return Promise.resolve(
          memory.locked.schedules
            .filter((schedule) => BigInt(schedule.dueAt) <= through)
            .map(({ scheduleId, idempotencyKey, dueAt }) => ({
              scheduleId,
              idempotencyKey,
              dueAt: BigInt(dueAt),
            })),
        );
      },
    };
  }

  /**
   * Records a horizon admitted separately or with the first due step, so alarm plans count it
   * as PostgreSQL does.
   */
  admitted(
    scope: Readonly<{ tenantId: string; worldId: string; timelineId: string; spaceId: string }>,
    horizon: bigint,
  ): void {
    const memory = this.#memory;
    if (
      memory !== undefined &&
      memory.scope.tenantId === scope.tenantId &&
      memory.scope.worldId === scope.worldId &&
      memory.scope.timelineId === scope.timelineId &&
      memory.scope.spaceId === scope.spaceId &&
      horizon > memory.admittedHorizon
    )
      memory.admittedHorizon = horizon;
  }

  #load(request: JournalExecuteRequest, act: PlaceActOptions): Promise<PlaceMemory> {
    if (this.#memory) return Promise.resolve(this.#memory);
    this.#loading ??= this.#read(
      request.authorization,
      request.command.target,
      request.route!,
      act,
    ).finally(() => {
      this.#loading = undefined;
    });
    // Each waiter reports the shared read in its own call context.
    return this.#loading.then(({ memory, physicalLoad }) => {
      if (physicalLoad) act.onLoad?.();
      return memory;
    });
  }

  /** The first admitted act needs the clock and waiting queue before entering the lane. */
  async warm(
    authorization: RuntimeAuthorizationContext,
    target: Pick<RuntimeAuthorizationScope, "worldId" | "timelineId">,
    route: NonNullable<JournalExecuteRequest["route"]>,
    claim?: ColdClaim,
  ) {
    if (this.#memory || this.#loading || this.#alone) throw new Error("Place already active");
    this.#loading = this.#read(authorization, target, route, {}, claim).finally(() => {
      this.#loading = undefined;
    });
    const { memory, empty, settled } = await this.#loading;
    return {
      empty,
      settled,
      cut: {
        partitionId: route.partitionId,
        coveredHeadSequence: memory.headSequence,
        packContentHash: memory.locked.packContentHash,
        document: memory.locked.document,
      },
    };
  }

  /** One authorized statement holds the physical cut, schedules, private state and visitor rights.
   * The step settings are local to that statement, as in asWorldOwner. */
  async #read(
    authorization: RuntimeAuthorizationContext,
    target: Pick<RuntimeAuthorizationScope, "worldId" | "timelineId">,
    route: NonNullable<JournalExecuteRequest["route"]>,
    act: PlaceActOptions,
    claim?: ColdClaim,
  ) {
    let physicalLoad = false;
    let empty = false;
    let settled = false;
    const packs = claim && heldPacks();
    const scope = {
      tenantId: authorization.tenantId,
      worldId: target.worldId,
      timelineId: target.timelineId,
      partitionId: route.partitionId,
      spaceId: route.spaceId,
      streamId: route.streamId,
    };
    const key = scope;
    const memory = await this.#connect(act, async (client) => {
      const seed = claim ? undefined : lookedRows(this.options.looked?.(), scope);
      const read = (load: boolean) =>
        authorizedRead(
          client,
          authorization,
          `SELECT jsonb_build_object(
                    'revision', state.revision::text,
                    'coveredHeadSequence', state.covered_head_sequence::text,
                    'simulationTime', state.simulation_time::text,
                    'documentVersion', state.document_version,
                    ${
                      load
                        ? `'document', state.document,
                    'rows', clockgrove.read_partition_rows(state.tenant_id, state.timeline_id,
                      state.partition_id),`
                        : ""
                    }
                    'documentHash', state.document_hash,
                    'stateHash', state.state_hash,
                    'packContentHash', installation.content_hash) AS aggregate,
                  ${CLOCK_POLICY_COLUMNS},
                  state.continuation, state.continuation_hash, state.continuation_command_id,
                  installation.pack_id, installation.pack_version, installation.content_hash,
                  EXISTS (SELECT FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2
                    AND timeline_id=$3 AND event_type='rule.authored') AS authored_rules,
                  ${
                    claim
                      ? `clockgrove.world_unattended($1,$2) IS NOT NULL AS kept,
                  head.head_sequence <= coalesce(cursor.covered_sequence,state.fork_head_sequence,0)
                    AND NOT (coalesce(cursor.carry ? 'held', false) AND state.continuation_command_id IS NULL)
                    AND NOT EXISTS (SELECT FROM clockgrove.rule_firings firing
                      WHERE (firing.tenant_id,firing.world_id,firing.timeline_id,firing.partition_id) =
                        (head.tenant_id,head.world_id,head.timeline_id,head.partition_id)
                        AND firing.disposition='pending') AS settled,
                  CASE WHEN installation.content_hash <> ALL($9::text[]) THEN
                    ARRAY(SELECT jsonb_build_object('resource_kind',resource_kind,'resource_id',resource_id,
                      'resource_version',resource_version,'path',path,'sha256',sha256,'content',encode(content,'base64'))
                      FROM clockgrove_birth.pack_artifact_resources
                      WHERE tenant_id=caller.tenant AND pack_id=installation.pack_id
                        AND pack_version=installation.pack_version ORDER BY path)
                  END AS resources,
                  CASE WHEN installation.content_hash <> ALL($9::text[]) THEN
                    (SELECT authoring_declarations->'facts' FROM clockgrove_birth.pack_artifacts
                      WHERE tenant_id=caller.tenant AND pack_id=installation.pack_id
                        AND pack_version=installation.pack_version AND content_hash=installation.content_hash)
                  END AS facts,`
                      : ""
                  }
                  state.clock_owner_generation::text AS ${claim ? "prior_generation" : "generation"},
                  (SELECT coalesce(jsonb_agg(pending),'[]') FROM (
                     SELECT ${SCHEDULE_COLUMNS} FROM clockgrove.partition_schedules schedule
                      WHERE tenant_id=head.tenant_id AND timeline_id=head.timeline_id
                        AND partition_id=head.partition_id AND status='pending' ORDER BY ${DUE_ORDER}
                  ) pending) AS schedules,
                  (SELECT jsonb_build_object('document_version',document_version,'document',document,'cognition_hash',cognition_hash)
                    FROM clockgrove.partition_cognition
                    WHERE tenant_id=head.tenant_id AND timeline_id=step.timeline AND partition_id=head.partition_id) AS cognition,
                  (SELECT coalesce(jsonb_agg(field#>>'{1,1}'),'[]')
                    FROM clockgrove.partition_state_rows body CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
                    WHERE body.tenant_id=head.tenant_id AND body.timeline_id=step.timeline
                      AND body.partition_id=head.partition_id AND body.collection='visitor' AND field->>0='placedBy'
                      AND clockgrove.visitor_authorized(head.tenant_id,step.world,step.timeline,head.partition_id,head.space_id,NULL,NULL,NULL,field#>>'{1,1}')
                  ) AS admitted,
                  (SELECT coalesce(jsonb_agg(jsonb_build_object('objectId',payload->>'objectId',
                    'mediaId',payload->>'mediaId','mediaKind',payload->>'mediaKind','personaId',payload->>'personaId')
                    ORDER BY partition_sequence),'[]')
                   FROM clockgrove.journal_events events
                   WHERE tenant_id=head.tenant_id AND world_id=step.world AND timeline_id=step.timeline AND partition_id=head.partition_id
                     AND space_id=head.space_id AND event_type='visitor.brought'
                     AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone
                       WHERE gone.tenant_id=head.tenant_id AND gone.timeline_id=step.timeline AND gone.partition_id=head.partition_id
                       AND gone.after_sequence<events.partition_sequence AND gone.through_sequence>=events.partition_sequence)
                     AND NOT EXISTS (SELECT FROM clockgrove.events gone WHERE gone.tenant_id=head.tenant_id AND gone.world_id=step.world
                       AND gone.timeline_id=step.timeline AND gone.event_type='visitor.withdrawn'
                       AND gone.payload->>'objectId'=events.payload->>'objectId')) AS brought,
                  state.clock_policy::text AS clock_policy_text,
                  greatest(state.clock_admitted_horizon, state.simulation_time)::text AS horizon,
                  head.head_sequence::text AS head_sequence, head.routing_epoch::text AS routing_epoch,
                  stream.current_sequence::text AS stream_sequence,
                  EXISTS (SELECT FROM clockgrove.undo_lines AS line WHERE line.tenant_id = state.tenant_id
                    AND line.timeline_id = state.timeline_id) AS takes_back
             FROM clockgrove.partition_states AS state
             JOIN clockgrove.timeline_partitions AS head
               USING (tenant_id, world_id, timeline_id, partition_id, space_id)
             JOIN clockgrove.streams AS stream
               USING (tenant_id, world_id, timeline_id, partition_id, space_id)
             JOIN clockgrove.worlds AS world USING (tenant_id, world_id)
             JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id, timeline_id)
             LEFT JOIN clockgrove_birth.world_birth_states AS birth USING (tenant_id, world_id, timeline_id)
             LEFT JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
             ${claim ? "LEFT JOIN clockgrove.rule_pass_cursors cursor USING (tenant_id, world_id, timeline_id, partition_id)" : ""}
            CROSS JOIN LATERAL (SELECT set_config('app.world_step',head.world_id,true) AS world,
                 set_config('app.world_step_timeline',head.timeline_id,true) AS timeline,
                 set_config('app.privacy_ceiling',${claim ? "$8" : "$7"},true) OFFSET 0) step
            WHERE state.tenant_id=caller.tenant AND state.tenant_id = $1 AND state.world_id = $2 AND state.timeline_id = $3
              AND state.partition_id = $4 AND state.space_id = $5 AND stream.stream_id = $6
              AND world.lifecycle_status = 'ready' AND timeline.state = 'active'
              AND timeline.kind = 'live'`,
          [
            key.tenantId,
            target.worldId,
            key.timelineId,
            route.partitionId,
            route.spaceId,
            route.streamId,
            ...(claim ? [JSON.stringify({ ...claim, observed: String(claim.observed) })] : []),
            JSON.stringify(ownerPrivacyCeiling(authorization)),
            ...(packs ? [[...packs.keys()]] : []),
          ],
          claim ? (sql) => coldClaim(claim, sql) : undefined,
        );
      let row = (await read(!seed)).rows[0] as Record<string, unknown> | undefined;
      if (!row && claim)
        throw new JournalRevisionConflictError(
          "owner-generation",
          this.options.ownerGeneration,
          claim.observed,
        );
      if (!row) throw new JournalRouteNotFoundError(route.partitionId);
      // The act still reads its own owner fence, clock, schedules and private facts. Only
      // immutable physical bytes cross from a look, checked in this statement.
      const header = record(row.aggregate, "partition state");
      if (
        seed &&
        seed.partitionId === route.partitionId &&
        seed.streamId === route.streamId &&
        seed.routingEpoch === BigInt(text(row, "routing_epoch")) &&
        seed.head.toString() === header.coveredHeadSequence &&
        seed.revision.toString() === header.revision &&
        seed.pack === header.packContentHash &&
        seed.stateHash === header.stateHash &&
        seed.documentHash === header.documentHash
      ) {
        row.aggregate = { ...header, document: seed.document, rows: seed.rows };
      } else {
        physicalLoad = true;
        if (seed) row = record((await read(true)).rows[0], "place load");
      }
      const generation = BigInt(row.generation as string);
      if (generation !== this.options.ownerGeneration)
        throw new JournalRevisionConflictError(
          "owner-generation",
          this.options.ownerGeneration,
          generation,
        );
      const routingEpoch = BigInt(row.routing_epoch as string);
      for (const supplied of this.options.fence
        ? [this.options.fence.routingEpoch, this.options.fence.authorityEpoch]
        : [])
        if (supplied !== routingEpoch)
          throw new JournalRevisionConflictError("routing-epoch", supplied, routingEpoch);
      empty = row.empty === true;
      if (packs) {
        settled = row.settled === true;
        const kept = row.kept === true;
        this.remember(`kept:${scope.worldId}`, async () => kept);
        this.remember("clock-authorization", async () => authorization);
        if (row.content_hash != null) {
          const hash = text(row, "content_hash");
          holdContent(
            hash,
            packs.get(hash) ?? decodePackContent(row.resources as unknown[], row.facts),
          );
        }
      }
      if (
        !Array.isArray(row.schedules) ||
        !Array.isArray(row.brought) ||
        !Array.isArray(row.admitted)
      )
        throw new TypeError("Malformed place load");
      const schedules = row.schedules.map(decodePendingScheduleRow);
      const continuation = decodeContinuationRow(row);
      const clockPolicy = clockPolicyOf(row);
      const cognition =
        row.cognition == null ? undefined : decodePartitionCognitionRow(row.cognition);
      const brought = decodeBrought(row.brought);
      return this.#loaded(
        scope,
        row,
        clockPolicy,
        routingEpoch,
        schedules,
        continuation,
        cognition,
        brought,
        await declaresGames(client, key.tenantId, row, authorization),
        new Set<string>(row.admitted),
      );
    });
    this.#memory = memory;
    this.loads += 1;
    return { memory, physicalLoad, empty, settled };
  }

  async loadFirstPlace(
    scope: Omit<PlaceScope, "partitionId" | "streamId">,
    ownerId: string,
    route: string | undefined,
    seat: string | null,
  ) {
    if (this.options.ownerGeneration !== 1n || this.#memory)
      throw new Error("Expected a new place journal");
    const packs = heldPacks();
    return this.#open(async (client) => {
      const { rows } = await withClientStatement(
        client,
        `WITH loaded AS MATERIALIZED (
          SELECT clockgrove.load_first_place($1,$2,$3,$4,$5,$6,$7,$8) AS place
        ) SELECT place || jsonb_build_object('authored_rules', EXISTS (
            SELECT FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2
              AND timeline_id=$3 AND event_type='rule.authored'
          )) AS place, clockgrove.world_unattended($1,$2) IS NOT NULL AS kept FROM loaded`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
          ownerId,
          route ?? null,
          seat,
          [...packs.keys()],
        ],
      );
      const { place, kept } = record(rows[0], "first place");
      if (!place) throw new JournalRouteNotFoundError(scope.spaceId);
      const row = record(place, "first place");
      if ("seat" in row && route !== undefined)
        throw new OwnerSeatTakenError(route, row.seat as string | null);
      if ("observed" in row) return { observed: BigInt(text(row, "observed")) };
      const hash = text(row, "content_hash");
      const pack = holdContent(
        hash,
        packs.get(hash) ?? decodePackContent(row.resources as unknown[], row.facts),
      );
      const full = {
        ...scope,
        partitionId: text(row, "partition_id"),
        streamId: text(row, "stream_id"),
      };
      this.#memory = this.#loaded(
        full,
        row,
        clockPolicyOf(row),
        BigInt(text(row, "routing_epoch")),
        (row.schedules as unknown[]).map(decodePendingScheduleRow),
        decodeContinuationRow(row),
        row.cognition === null ? undefined : decodePartitionCognitionRow(row.cognition),
        decodeBrought(row.brought as unknown[]),
        packDeclaresGames(pack.resources),
      );
      this.#memory.visitors.loadedRights(new Set(row.admitted as string[]));
      this.loads++;
      this.remember(`kept:${scope.worldId}`, async () => kept === true);
      this.remember<RuntimeAuthorizationContext>("clock-authorization", async () => ({
        tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
        principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      }));
      return {
        waiting: row.waiting === true,
        cut: {
          partitionId: decodeOpaqueId(full.partitionId, "PartitionId"),
          coveredHeadSequence: this.#memory.headSequence,
          packContentHash: this.#memory.locked.packContentHash,
          document: this.#memory.locked.document,
        },
      };
    });
  }

  /** Install the complete live cut supplied by a cold alarm claim. */
  loadAlarm(scope: PlaceScope, row: Record<string, unknown>, policy: TimelineClockPolicy) {
    if (!Array.isArray(row.schedules) || !Array.isArray(row.brought))
      throw new Error("Missing alarm state");
    const pack =
      row.packContentHash == null
        ? undefined
        : alarmContent(text(row, "packContentHash"), row.resources, row.facts);
    const { resources: _, facts: __, ...physical } = row;
    this.#memory = this.#loaded(
      scope,
      { ...physical, aggregate: physical },
      policy,
      BigInt(text(row, "routing_epoch")),
      row.schedules.map(decodePendingScheduleRow),
      decodeContinuationRow({ ...row, continuation: row.open_continuation }),
      row.cognition == null ? undefined : decodePartitionCognitionRow(row.cognition),
      decodeBrought(row.brought),
      pack ? packDeclaresGames(pack.resources) : false,
    );
    this.loads++;
  }

  #loaded(
    scope: PlaceScope,
    row: Record<string, unknown>,
    clockPolicy: TimelineClockPolicy,
    routingEpoch: bigint,
    schedules: readonly EncodedScheduleItem[],
    continuation: ReturnType<typeof decodeContinuationRow>,
    cognition: EncodedPartitionCognition | undefined,
    brought: ReturnType<typeof decodeBrought>,
    games: boolean,
    admitted?: ReadonlySet<string>,
  ) {
    const locked = decodeLockedPartitionState(
      {
        ...record(row.aggregate, "partition state"),
        declaresGames: games,
      },
      schedules,
      continuation,
      cognition,
    );
    const live = new LivePartition(locked.document);
    const headSequence = BigInt(row.head_sequence as string);
    const simulationTime = BigInt((row.aggregate as { simulationTime: string }).simulationTime);
    const aggregate = record(row.aggregate, "partition state");
    const stored = {
      documentHash: text(aggregate, "documentHash"),
      stateHash: text(aggregate, "stateHash"),
    };
    // The reads remembered while this loaded are this memory's from the start.
    const remembered = this.#seeds;
    this.#seeds = new Map();
    const loaded: PlaceMemory = {
      incarnation: this.#incarnation,
      scope,
      locked: { ...locked, live },
      live,
      simulationTime,
      headSequence,
      streamSequence: BigInt(row.stream_sequence as string),
      routingEpoch,
      clockPolicy,
      clockPolicyText: (row.clock_policy_text as string | null) ?? null,
      cognition,
      // A whole-state append (including a resident turn) replaces the live partition.
      visitors: new PlaceVisitors(
        {
          get visitors() {
            return loaded.live.visitors;
          },
        },
        brought,
        admitted && { visitors: live.visitors, admitted },
      ),
      sharedWorld: false,
      emptyWorld: row.empty_world === true,
      authoredRules: row.authored_rules === false ? null : undefined,
      learned: new Map(),
      rows: () => decodeStateRows((row.aggregate as { rows: unknown }).rows),
      admittedHorizon: BigInt(row.horizon as string),
      takesBack: row.takes_back === true,
      remembered,
      continuation: continuationOf(continuation),
      stored,
      written: {
        revision: locked.revision,
        headSequence,
        stored,
        continuation: continuationOf(continuation),
        clock: clockStateOf(locked, live, simulationTime),
        clockPolicyText: (row.clock_policy_text as string | null) ?? null,
        clockPolicy,
      },
    };
    return loaded;
  }

  /** Starts the next write if none is in flight. No timer: whatever is queued now goes, but for due
   * steps still waiting for the act that found them. */
  #pump(): void {
    if (this.#writing || this.#writable() === 0) return;
    const written = Promise.withResolvers<void>();
    this.#writing = written.promise;
    const done = () => {
      this.#writing = undefined;
      written.resolve();
      this.#pump();
    };
    const write = this.#queue[0]!.writeBatch;
    const open = this.#lingering;
    this.#lingering = undefined;
    // A join shares its place connection with the first look. Retire any idle rule writer.
    if (this.#queue.some(({ request }) => request.command.type === "visitor.join")) {
      open?.();
      void write(done, true);
    } else if (open) open(done);
    else void write(done);
  }

  /** Hands the open connection to the next write, or `undefined` once none has come for a while. */
  #linger(): Promise<(() => void) | undefined> {
    const next = Promise.withResolvers<(() => void) | undefined>();
    const timer = setTimeout(() => {
      this.#lingering = undefined;
      next.resolve(undefined);
    }, WRITE_CONNECTION_LINGER_MS);
    this.#lingering = (done) => {
      clearTimeout(timer);
      next.resolve(done);
    };
    return next.promise;
  }

  /**
   * Writes batches, one after another on one connection, until none has come for
   * `WRITE_CONNECTION_LINGER_MS`: a busy place pays for connecting, and PostgreSQL for planning the
   * stored function, once and not at every batch. A failed batch ends the connection, and the next
   * opens its own. `done` runs once the last queued batch is settled: no act waits for the connection
   * to close. A journal given one client holds it for each batch's one call only, so its lookups take
   * their turn between them.
   *
   * A committed batch's acts are answered, in order, while the next batch is written: the acts already
   * waiting do not also wait for those answers.
   */
  async #writeQueued(done: () => void, joining = false): Promise<void> {
    if (this.#client !== undefined || joining || this.options.turnScoped?.())
      return void (await this.#write(this.#open)
        .then((answer) => answer?.())
        .finally(done));
    let began = false;
    try {
      const connect = this.options.writerConnection ?? this.#open;
      await connect(async (client) => {
        began = true;
        for (let settled: (() => void) | undefined = done; settled !== undefined; ) {
          let next: Promise<(() => void) | undefined> | undefined;
          try {
            let answer: (() => Promise<void>) | undefined;
            let answered = Promise.resolve();
            do {
              answer = await this.#write((work) => work(client));
              if (answer) answered = answered.then(answer);
              if (this.#writable() === 0) await answered;
            } while (answer && this.#writable() > 0);
            await answered;
            if (answer) next = this.#linger();
          } finally {
            settled();
          }
          settled = await next;
        }
      });
    } catch (error) {
      // Each batch's acts were settled by its own write; closing the connection answers nobody.
      if (began) return;
      // No connection: nothing was sent, and every queued act fails as a failed batch's do.
      const [first] = this.#queue;
      if (first) this.#failed(error, first.request, this.#queue.splice(0));
      done();
    }
  }

  /** Nothing of a batch committed: throw the memory away, and with it every act stepped on it. */
  #failed(error: unknown, first: JournalExecuteRequest, acts: readonly QueuedAct[]): void {
    // The capture its rows were written against may be what this database does not hold.
    if (this.#memory) forgetCapture(this.#memory.scope, this.#captures);
    this.forget();
    if ((error as { code?: unknown } | null)?.code === "CG040") this.staleBatches += 1;
    if ((error as { code?: unknown } | null)?.code === "CG043") {
      // Only a rejected receipt can trip the arrival guard. With one refusal we know
      // who should wait without another trip. Resolve ambiguous refusals alone.
      const refused = acts.filter((act) => act.append.outcome === "rejected");
      const stale = new PlaceBatchStaleError();
      for (const act of acts) {
        if (act.append.outcome !== "rejected") act.reject(stale);
        else
          act.reject(
            refused.length === 1 ? error : new PlaceBatchStaleError(undefined, undefined, true),
          );
      }
      // These acts saw the rolled-back batch but never reached the guard.
      for (const act of this.#queue.splice(0)) act.reject(stale);
      return;
    }
    const failure = placeFailure(error, first);
    for (const act of [...acts, ...this.#queue.splice(0)]) act.reject(failure);
  }

  /**
   * Resolves once the notifiers have run for every batched act a read of the place at `head` saw. A
   * batch is visible to readers before its notifiers run, and the next may commit while they do, so
   * several can be owed at once. One not yet committed is never waited for.
   */
  async notified(head: bigint): Promise<void> {
    await Promise.all(
      [...this.#unnotified].filter(({ from }) => head > from).map(({ done }) => done),
    );
  }

  #takeBatch(): QueuedAct[] {
    const memory = this.#memory;
    // In a world with undo, end the batch with its first visitor act.
    let act = memory?.takesBack
      ? this.#queue.findIndex(({ request }) => isVisitorCommand(request.command.type)) + 1
      : 0;
    // The trailing clock command belongs to the same undo turn as its visitor.
    if (
      act &&
      this.#queue[act]?.act.followed &&
      this.#queue[act]!.act.group === this.#queue[act - 1]!.act.group
    )
      act++;
    // A mode refusal after inference must never roll back a neighbour's act.
    const paid = this.#queue.findIndex(({ act }) => act.settlement);
    if (paid >= 0) {
      const end =
        paid ||
        (this.#queue[1]?.act.followed && this.#queue[1].act.group === this.#queue[0]!.act.group
          ? 2
          : 1);
      act = Math.min(act || Infinity, end);
    }
    // A refused join can restore a watcher's narrower grants. Check later acts after that commits.
    const refusal =
      this.#queue.findIndex(
        ({ request, append }) =>
          request.command.type === "visitor.join" && append.outcome === "rejected",
      ) + 1;
    return this.#queue.splice(0, Math.min(this.#writable(), act || Infinity, refusal || Infinity));
  }

  /**
   * Writes every act now queued as one batch over `connect`. Gives what answers them once they have
   * committed, or `undefined` when they did not and have been refused.
   */
  async #write(
    connect: PlaceConnection,
    batch = this.#takeBatch(),
  ): Promise<(() => Promise<void>) | undefined> {
    const memory = this.#memory;
    const live = batch.filter((act) => memory && act.incarnation === memory.incarnation);
    for (const act of batch) if (!live.includes(act)) act.reject(new PlaceBatchStaleError());
    if (live.length === 0 || memory === undefined) return () => Promise.resolve();
    const first = live[0]!.request;
    const started = Date.now();
    const notified = Promise.withResolvers<void>();
    const owed = { from: memory.written.headSequence, done: notified.promise };
    this.#unnotified.add(owed);
    const settle = () => {
      this.#unnotified.delete(owed);
      notified.resolve();
    };
    let results: JournalExecuteResult[];
    let lockWaitMs: number | undefined;
    try {
      await this.options.testHooks?.beforeWrite?.(live.map((act) => act.request.command.commandId));
      // A batch and any provisional entries it settles commit together.
      // Counted on the act that leads it: every act's entry settles only after its answer.
      const { meter, settlement } = live[0]!.act;
      const save =
        "clockgrove.place_pass_facts($1::jsonb, clockgrove.commit_place_batch($1::jsonb, $2::jsonb, $3::jsonb, $4::json, $5::text))";
      // Materialize the receipt before save_ask consumes it. A stopped world commits
      // only the charge, leaving both the visitor command and its clock unwritten.
      const statement = settlement
        ? `WITH paid AS MATERIALIZED (
             SELECT clockgrove.finish_referee_call($6,$7,$8,$9,$10), mode, reason
             FROM clockgrove.world_mode($6::jsonb->>'tenantId',$6::jsonb->>'worldId',
               $6::jsonb->>'timelineId',$6::jsonb->>'spaceId'))
           SELECT mode, reason, CASE WHEN mode NOT IN ('read_only','paused') THEN ${save} END AS written FROM paid`
        : `SELECT ${save} AS written`;
      const barrier = live.findIndex((act) => !act.quiet);
      const prefix = barrier < 0 ? live.at(-1) : live[barrier - 1];
      const [acts, writes, captures, committed] = encodeBatch(memory.scope, live, this.#captures);
      const { rows } = await connect((client) =>
        statementInParts(meter?.(client) ?? client, statement, [
          JSON.stringify({
            ...(prefix && {
              quietThrough: prefix.after.headSequence.toString(),
              authored: memory.authoredRules,
            }),
            ...quietPerceptionPrefix(live),
            idleAdvance: live.some((act) => act.idleAdvance),
            hasRules: memory.locked.packContentHash
              ? heldContent(memory.locked.packContentHash)?.resources.some(
                  (r) => r.kind === "rules",
                )
              : undefined,
            firings: live.flatMap(({ request }) => request.ruleFiringId ?? []),
            tenantId: first.authorization.tenantId,
            worldId: first.command.target.worldId,
            timelineId: first.command.target.timelineId,
            partitionId: first.route!.partitionId,
            spaceId: first.route!.spaceId,
            streamId: first.route!.streamId,
            generation: this.options.ownerGeneration.toString(),
            revision: memory.written.revision.toString(),
            headSequence: memory.written.headSequence.toString(),
            documentHash: memory.written.stored.documentHash,
            stateHash: memory.written.stored.stateHash,
            continuationHash: memory.written.continuation?.hash ?? null,
            continuationCommandId: memory.written.continuation?.commandId ?? null,
            clockPolicy: memory.written.clockPolicyText,
            packContentHash: memory.locked.packContentHash ?? null,
            lockTimeoutMs: String(WORLD_COMMAND_TIMEOUTS.lockTimeoutMs),
            // Every act was stepped on this placement, whatever fence its caller named.
            routingEpoch: memory.routingEpoch.toString(),
            admission: live.find(({ act }) => act.admission)?.act.admission,
            ...learnedFence(live),
          }),
          acts,
          writes,
          captures,
          this.options.testHooks?.failBeforeCommit?.() ? "before-commit" : null,
          ...(settlement?.values ?? []),
        ]),
      );
      if (settlement) {
        settlement.committed();
        const { mode, reason } = rows[0] as import("@clockgrove/contracts").WorldModeState;
        if (mode === "read_only" || mode === "paused")
          throw new WorldModeRefusedError({ mode, reason });
      }
      committed();
      const written = record(record(rows[0], "place batch").written, "written batch");
      const passes = written.passes as PassFacts | undefined;
      if (passes?.authored) memory.authoredRules = passes.authored;
      results = storedAnswers(live, memory.written.headSequence, written);
      if (typeof written.lockWaitMs === "number") lockWaitMs = written.lockWaitMs;
    } catch (error) {
      this.#failed(error, first, live);
      settle();
      return undefined;
    }
    // Acts queued meanwhile stepped on top of this batch: the next write starts just after it.
    memory.written = live.at(-1)!.after;
    this.#quietHead = live.every((act) => act.quiet) ? memory.written : undefined;
    this.#settle();
    for (const { request, fences } of live) {
      if (!fences.caller) continue;
      memory.visitors.admitted(fences.caller);
      this.#saved.add(request.command.commandId);
      // Keep as many recent visitor keys as the existing history keeps batches.
      if (this.#saved.size > BATCH_HISTORY) this.#saved.delete(this.#saved.values().next().value!);
    }
    this.batches.push(live.length);
    if (this.batches.length > BATCH_HISTORY) this.batches.shift();
    this.batchesWritten += 1;
    this.actsWritten += live.length;
    const took = Date.now() - started;
    return () => this.#answer(live, results, took, lockWaitMs).finally(settle);
  }

  /** Records and answers one committed batch's acts, in the order they were stepped. */
  async #answer(
    live: readonly QueuedAct[],
    results: readonly JournalExecuteResult[],
    took: number,
    lockWaitMs?: number,
  ): Promise<void> {
    for (const act of live)
      withTrace(act.trace, () =>
        this.#measure(act, took, act === live[0] ? lockWaitMs : undefined),
      );
    await this.options.testHooks?.afterCommit?.(live.map((act) => act.request.command.commandId));
    const answers = live.map((act, index) => answerOf(act, results[index]!));
    const group = live[0]?.act.group;
    const stretch =
      group?.quiet &&
      live.every(
        (act) => act.act.group === group && act.transition && act.notifier === live[0]!.notifier,
      );
    const remaining = stretch
      ? answers.filter((_, i) => !live[i]!.transition!.perceptionsCovered)
      : undefined;
    for (const [index, act] of live.entries()) {
      const result = answers[index]!;
      if (act.transition)
        transitions.set(
          result,
          remaining
            ? { ...act.transition, perceptionSteps: index === 0 ? remaining : [] }
            : act.transition,
        );
      const { notifier } = act;
      if (notifier)
        await withTrace(act.trace, () =>
          notifier.notify(result, act.unshown, "live", true, act.append.startingThings),
        ).catch(() => undefined);
      transitions.delete(result);
      act.resolve(result);
    }
  }

  /** The rows a committed act wrote and how long its batch took. */
  #measure(act: QueuedAct, took: number, lockWaitMs?: number): void {
    const metrics = act.act.metrics ?? this.#metrics;
    const point = {
      tenantId: act.request.authorization.tenantId,
      worldId: act.request.command.target.worldId,
      label: commandFamily(act.request.command),
    };
    recordMetric(metrics, {
      ...point,
      name: "journal_latency_ms",
      value: took,
    });
    // The leader owns the batch's one lock acquisition, just as it owns the SQL call.
    if (lockWaitMs !== undefined)
      recordMetric(metrics, { ...point, name: "lock_wait_ms", value: lockWaitMs });
    const { append } = act;
    const { done, put } = append.schedules ?? { done: [], put: [] };
    const inputs = append.inputs === undefined ? {} : { count: append.inputs };
    for (const [name, value] of [
      ["command_events_written", append.events.length],
      ["command_projection_rows_written", append.state === undefined ? 0 : 1],
      ["command_schedules_written", done.length + put.length],
      ["command_dispatches_written", append.dispatches?.length ?? 0],
    ] as const)
      recordMetric(metrics, {
        ...point,
        name,
        value,
        ...(name === "command_events_written" ? inputs : {}),
      });
    if (append.learnedReadFailure !== undefined)
      recordMetric(metrics, {
        ...point,
        name: "learned_read_failures",
        label: append.learnedReadFailure,
        value: 1,
      });
  }

  async #runAlone(
    act: PlaceActOptions,
    request: JournalExecuteRequest,
    step: WorldCommandStep,
    learning?: WorldLearningRead,
    changesetId?: string,
    previewStep?: import("@clockgrove/application").PreviewRunFence,
    visitorPolicy?: InstalledVisitorPolicy["policy"],
    clockPolicyVersion?: bigint,
    basis?: number,
  ): Promise<JournalExecuteResult> {
    const current = await act.settlement?.finish();
    if (current && worldModeRefusesActions(current)) throw new WorldModeRefusedError(current);
    // Inside an enclosing transaction the caller's own writes may stand beside the throw.
    const keep = this.#client === undefined || !joinsWorldCommandGroup(this.#client);
    const sent = { mayHaveWritten: false };
    return this.#serialized(
      () =>
        this.#connect(act, (client) =>
          this.#lone(
            keep ? rollbackWatching(client, sent) : client,
            act,
            clockPolicyVersion,
          ).executeWorldCommand(request, step, learning, changesetId, previewStep, visitorPolicy),
        ),
      keep ? () => !sent.mayHaveWritten : undefined,
      basis,
    );
  }

  /** Today's per-command journal, for what this one does not batch. */
  #lone(
    client: PostgreSqlClient,
    act: PlaceActOptions,
    clockPolicyVersion?: bigint,
  ): PostgreSqlWorldCommandJournal {
    return new PostgreSqlWorldCommandJournal(
      client,
      act.notifier,
      {},
      undefined,
      act.fence,
      clockPolicyVersion,
      this.options.ownerGeneration,
      act.metrics ?? this.#metrics,
      undefined,
      act.ask,
      act.playerKeys,
    );
  }

  /** Check the same facts commit_place_batch locks, without reading any partition documents: the
   * stored state by its hashes, since a step that writes no event changes it under the same revision
   * and head. The check protects looks and clock reads. The save fence still rejects a change that
   * races this check. */
  async #current({ scope, written, routingEpoch, locked }: PlaceMemory): Promise<boolean> {
    const { tenantId, worldId, timelineId, partitionId, spaceId } = scope;
    const authorization: RuntimeAuthorizationContext = {
      tenantId: tenantId as RuntimeAuthorizationContext["tenantId"],
      principalId: `system:world:${worldId}` as RuntimeAuthorizationContext["principalId"],
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    };
    return this.#open((client) =>
      withClientTransaction(client, { authorization, begin: "BEGIN READ ONLY" }, async () => {
        const { rows } = await client.query(
          `SELECT 1 FROM clockgrove.partition_states AS state
           JOIN clockgrove.timeline_partitions AS head
             USING (tenant_id, world_id, timeline_id, partition_id, space_id)
           JOIN clockgrove.worlds AS world USING (tenant_id, world_id)
           JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id, timeline_id)
           LEFT JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
          WHERE state.tenant_id=$1 AND state.world_id=$2 AND state.timeline_id=$3
            AND state.partition_id=$4 AND state.space_id=$5
            AND world.lifecycle_status='ready' AND timeline.state='active' AND timeline.kind='live'
            AND head.head_sequence=$6 AND state.revision=$7 AND state.clock_owner_generation=$8
            AND head.routing_epoch=$9 AND installation.content_hash IS NOT DISTINCT FROM $10
            AND state.continuation_hash IS NOT DISTINCT FROM $11
            AND state.continuation_command_id IS NOT DISTINCT FROM $12
            AND state.clock_policy IS NOT DISTINCT FROM $13::jsonb
            AND state.document_hash=$14 AND state.state_hash=$15`,
          [
            tenantId,
            worldId,
            timelineId,
            partitionId,
            spaceId,
            written.headSequence.toString(),
            written.revision.toString(),
            this.options.ownerGeneration.toString(),
            routingEpoch.toString(),
            locked.packContentHash ?? null,
            written.continuation?.hash ?? null,
            written.continuation?.commandId ?? null,
            written.clockPolicyText,
            written.stored.documentHash,
            written.stored.stateHash,
          ],
        );
        return rows.length === 1;
      }),
    );
  }

  /** Drain writes and exclude readers and steppers until the operation and check finish.
   * Held steps are speculative. Their caller must earn time again on a fresh place. */
  #serialized<T>(
    operation: () => Promise<T>,
    keepOnThrow?: () => boolean,
    basis?: number,
  ): Promise<T> {
    return this.#drained(async () => {
      let result: T;
      try {
        result = await followingCaptures(this.#captures, operation);
      } catch (error) {
        // A rollback rules out our own write, not a departure committed by another writer.
        // Re-earn the act's time on fresh rows only when its transaction provably rolled back.
        if (!keepOnThrow?.()) this.forget();
        else if (this.#memory) {
          const current = await this.#current(this.#memory).catch((failure: unknown) => {
            this.forget();
            throw failure;
          });
          if (!current) {
            this.forget();
            if (basis !== undefined) throw new PlaceTimeStaleError(false);
          }
        }
        throw error;
      }
      // A failed cache check must never turn an already committed operation into a failure.
      const memory = this.#memory;
      if (memory && !(await this.#current(memory).catch(() => false))) this.forget();
      return result;
    }, basis);
  }

  async #drained<T>(operation: () => Promise<T>, basis?: number): Promise<T> {
    while (this.#alone) await this.#alone.catch(() => undefined);
    const run = (async () => {
      while (this.#writing || this.#writable() > 0) {
        this.#pump();
        await this.#writing?.catch(() => undefined);
      }
      await this.#loading?.catch(() => undefined);
      if (basis !== undefined && basis !== this.#incarnation) throw new PlaceTimeStaleError(false);
      const dropped = this.#queue.splice(0);
      // Without a loaded place there is no saved basis for any seeded lookups.
      if (!this.#memory || dropped.length || (this.#client && joinsWorldCommandGroup(this.#client)))
        this.forget();
      for (const step of dropped) step.reject(new PlaceBatchStaleError());
      return operation();
    })();
    this.#alone = run;
    try {
      return await run;
    } finally {
      if (this.#alone === run) this.#alone = undefined;
    }
  }
}

/**
 * `client`, noting in `sent` whether anything it sent may have written: a `COMMIT` (whether or not
 * its reply arrives) or a statement outside `BEGIN … ROLLBACK`, which PostgreSQL commits by itself.
 */
function rollbackWatching(
  client: PostgreSqlClient,
  sent: { mayHaveWritten: boolean },
): PostgreSqlClient {
  let open = false;
  return {
    ...(client.beginFlight && {
      beginFlight: (
        begin: string,
        settings: Parameters<NonNullable<PostgreSqlClient["beginFlight"]>>[1],
      ) => {
        const finish = client.beginFlight!(begin, settings);
        open = true;
        return async (commit: boolean) => {
          if (commit) sent.mayHaveWritten = true;
          open = false;
          await finish(commit);
        };
      },
    }),
    ...(client.queryWithParts && { queryWithParts: client.queryWithParts.bind(client) }),
    query: (text, values) => {
      const head = text.trimStart().slice(0, 16).toUpperCase();
      if (head.startsWith("BEGIN") || head.startsWith("START TRANSACTION")) open = true;
      else if (head.startsWith("ROLLBACK")) open = false;
      else if (head.startsWith("COMMIT") || head.startsWith("END") || !open) {
        sent.mayHaveWritten = true;
        open = false;
      }
      return client.query(text, values);
    },
  };
}

/** Rare acts that read of the journal what a place keeps no memory of. */
const READ_AFRESH: ReadonlySet<string> = new Set([VISITOR_REPLY, VISITOR_WITHDRAW, VISITOR_WRITE]);

/** How many recent batch sizes a journal keeps; its counters keep the totals. */
const BATCH_HISTORY = 64;
/**
 * How long a write's connection stays open for the next batch. Decision (issue 1968): 1 s, past a far
 * database's round trip and the answered clients' next acts, short enough that a quiet place soon
 * holds no socket. No batch waits for it.
 */
const WRITE_CONNECTION_LINGER_MS = 1_000;

/** The visitor a visitor act runs as; none for any other act. */
function callerOf(request: JournalExecuteRequest): PlaceCaller | undefined {
  const { principalId, worldMembershipId, personaId } = request.command.attribution;
  return isVisitorCommand(request.command.type) &&
    principalId === request.authorization.principalId &&
    worldMembershipId !== undefined &&
    personaId !== undefined
    ? {
        principalId,
        worldMembershipId,
        personaId,
        roles: request.authorityDecision.inputs.roles,
      }
    : undefined;
}

/** The learned cognition the batch's acts read, each actor's by every version one of them read. */
function learnedFence(acts: readonly QueuedAct[]) {
  const learned = new Map<string, { actor_id: string; version: string }>();
  for (const { fences } of acts)
    for (const [actorId, { version }] of fences.learned ?? [])
      learned.set(`${version}:${actorId}`, { actor_id: actorId, version: version.toString() });
  return learned.size === 0 ? {} : { learned: [...learned.values()] };
}

/**
 * The batch as `commit_place_batch` takes it: what is each act's own, and what the batch writes
 * together, its callers named by index. The place's state is the last act's, and a world row or
 * schedule occurrence several acts changed is sent as the last of them left it.
 *
 * A visitor's right to visit is checked where an act first relies on it: the check keeps their
 * membership locked until the batch commits, so a later act need not ask again.
 */
function encodeBatch(
  place: PlaceScope,
  batch: readonly QueuedAct[],
  own: CaptureMemory,
): readonly [acts: string, writes: string, captures: string, committed: () => void] {
  const checked = new Set<string>();
  const callers = new Map<string, number>();
  const rows = new Map<string, RowWrite>();
  const schedules = new Map<string, ScheduleWrite>();
  const acts: string[] = [];
  const dispatches: string[] = [];
  const captures: { commandId: string; captures: readonly EncodedUtilityInput[] }[] = [];
  const owners = new Map<string, Readonly<{ by: number; decision_id: string }>>();
  const records: string[] = [];
  let last: Pick<WorldCommandAppend, "state" | "continuation"> | undefined;
  /** Acts that completed an occurrence: each retires expired schedule rows, as it would alone. */
  let completers = 0;
  for (const [index, act] of batch.entries()) {
    const { request, append, fences } = act;
    const { command, authorityDecision } = request;
    const { commandId } = command;
    const caller = callerJson(request);
    const by = callers.get(caller) ?? callers.size;
    callers.set(caller, by);
    const reached = (fences.reached ?? []).filter(({ visitor, authorized }) => {
      const check = `${authorized}:${visitor}`;
      return !checked.has(check) && checked.add(check);
    });
    acts.push(encodeAct(act, by, reached));
    for (const dispatch of append.dispatches ?? [])
      dispatches.push(encodeSchedules({ act: index + 1, ...dispatch }));
    if (append.outcome !== "committed") continue;
    const owner = {
      by,
      command_id: commandId,
      decision_id: authorityDecision.authorityDecisionId,
    };
    if (append.utilityInputs?.length) {
      owners.set(commandId, { by, decision_id: owner.decision_id });
      captures.push({ commandId, captures: append.utilityInputs });
    }
    for (const record of [
      ...(append.cognitionReads ?? []),
      ...(fences.proposal === undefined ? [] : [proposalCitation(request, append)]),
    ])
      records.push(
        JSON.stringify({
          ...owner,
          draft_index: record.draftIndex,
          object_id: record.objectId,
          simulation_time: record.simulationTime.toString(),
          document_version: record.documentVersion,
          document: record.document,
          reads_hash: record.readsHash,
        }),
      );
    const { state } = append;
    if (state === undefined) continue;
    last = append;
    const changed = append.rowChanges ?? stateRowChanges(act.held(), state.rows);
    for (const { table, key } of changed.removed) {
      const address = JSON.stringify([table, key]);
      const held = rows.get(address);
      // A row the batch itself put may never have been stored.
      rows.set(address, held?.put || held?.dropped ? { dropped: true } : {});
    }
    for (const put of changed.put) rows.set(JSON.stringify([put.table, put.key]), { put });
    if (append.schedules?.done.length) completers += 1;
    for (const { scheduleId, idempotencyKey } of append.schedules?.done ?? []) {
      const occurrence = JSON.stringify([scheduleId, idempotencyKey]);
      const held = schedules.get(occurrence);
      schedules.set(
        occurrence,
        held?.put === undefined
          ? { done: { scheduleId, idempotencyKey, by: commandId } }
          : { ...held, put: { ...held.put, doneBy: commandId } },
      );
    }
    for (const item of append.schedules?.put ?? []) {
      const occurrence = JSON.stringify([item.scheduleId, item.idempotencyKey]);
      schedules.set(occurrence, {
        ...schedules.get(occurrence),
        put: { ...item, by: commandId },
      });
    }
  }
  const chain = chainCaptures(place, captures, own);
  const state = last?.state;
  const written = [...schedules.values()];
  const addressed = (kept: (row: RowWrite) => unknown) =>
    [...rows].filter(([, row]) => kept(row)).map(([address]) => address);
  return [
    `[${acts.join(",")}]`,
    `{"callers":[${[...callers.keys()].join(",")}],"dispatches":[${dispatches.join(",")}],"records":[${records.join(",")}]${
      state === undefined
        ? ""
        : `,"state":{"revision":"${state.revision}","simulationTime":"${state.simulationTime}","document":${JSON.stringify(state.document)},"documentHash":${JSON.stringify(state.documentHash)},"stateHash":${JSON.stringify(state.stateHash)},"continuation":${encodeSchedules(last?.continuation ?? null)},"rows":{"put":${JSON.stringify([...rows.values()].flatMap(({ put }) => (put === undefined ? [] : [[put.table, put.key, put.value]])))},"removed":[${addressed((row) => !row.put && !row.dropped).join(",")}],"dropped":[${addressed((row) => row.dropped).join(",")}]},"schedules":${encodeSchedules(
            {
              done: written.flatMap(({ done }) => done ?? []),
              put: written.flatMap(({ put }) => put ?? []),
              completers,
            },
          )}}`
    }}`,
    captureRowsJson(chain.rows, ({ command_id }) => owners.get(command_id)!),
    chain.committed,
  ];
}

/** What a batch does to one world row: puts it, removes a stored one, or undoes its own put. */
interface RowWrite {
  readonly put?: EncodedStateRow;
  readonly dropped?: boolean;
}

/** What a batch does to one schedule occurrence: takes a stored one off the queue, then puts it. */
interface ScheduleWrite {
  readonly done?: Readonly<{ scheduleId: string; idempotencyKey: string; by: CommandId }>;
  readonly put?: EncodedScheduleItem & Readonly<{ by: CommandId; doneBy?: CommandId }>;
}

function ownerPrivacyCeiling(
  authorization: RuntimeAuthorizationContext,
): RuntimeAuthorizationContext["privacyCeiling"] {
  // The world owner's ceiling `asWorldOwner` installs: the caller's, with private cognition.
  const own = authorization.privacyCeiling;
  const categories = own.allowedCategories.includes("private_cognition")
    ? own.allowedCategories
    : [...own.allowedCategories, "private_cognition" as const];
  return { version: own.version, allowedCategories: categories };
}

/** Whose rows an act writes: what `installAuthorization` installs for a lone command. */
function callerJson({ authorization }: JournalExecuteRequest): string {
  const own = authorization.privacyCeiling;
  return JSON.stringify({
    principalId: authorization.principalId,
    privacyCeiling: JSON.stringify(own),
    ownerCeiling: JSON.stringify(ownerPrivacyCeiling(authorization)),
    callerKind: authorization.callerKind ?? "",
    authenticationMethod: authorization.authentication?.method ?? "",
  });
}

function encodeAct(act: QueuedAct, by: number, reached: readonly ReachedVisitor[]): string {
  const { request, append, fences } = act;
  const { command, authorityDecision } = request;
  const committed = append.outcome === "committed";
  const { caller, bringing, proposal, absent } = fences;
  return jsonText({
    by,
    commandId: command.commandId,
    commandType: command.type,
    commandBytes: act.commandHex,
    ask: act.act.ask,
    target: command.target,
    route: request.route,
    expected: Object.fromEntries(
      Object.entries(command.expected).map(([name, value]) => [
        name,
        typeof value === "bigint" ? value.toString() : value,
      ]),
    ),
    attribution: command.attribution,
    correlationId: command.context.correlationId,
    causationId: command.attribution.immediateCauseId,
    traceId: act.trace?.traceId,
    decision: authorityDecision,
    outcome: append.outcome,
    visitorDenial: append.visitorDenial,
    mobility: append.mobility,
    referee: append.referee,
    basisRevision: act.basisRevision.toString(),
    revision: committed ? append.state?.revision.toString() : undefined,
    events: append.events.map((event) => ({
      ...event,
      simulationTime: event.simulationTime.toString(),
    })),
    stableResult: append.stableResult,
    projectionDelta: append.projectionDelta,
    visitor: caller && {
      membershipId: caller.worldMembershipId,
      personaId: caller.personaId,
      roles: caller.roles,
    },
    reached:
      reached.length === 0
        ? undefined
        : reached.map(({ eventId, authorized }) => ({ event_id: eventId, authorized })),
    bringing,
    proposal,
    absent,
    evidence: writesVisitorEvidence(append.events) ? true : undefined,
    graph: committed ? append.graph : undefined,
    clockPolicy:
      committed && append.clockPolicy !== undefined
        ? encodeCanonicalNode(append.clockPolicy)
        : undefined,
  });
}

/** `encodeSchedules` for a value that rarely holds a bigint: its replacer runs only for one that does. */
function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return encodeSchedules(value);
  }
}

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += HEX[byte];
  return out;
}
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

function pendingDeadlines(
  locked: LockedPartitionState,
  live: LivePartition,
): Pick<PendingWorldWork, "nextDueAt" | "standingDueAt"> {
  const standingDueAt = live.visitors.instructed?.()
    ? leastDue(
        live.visitors
          .all()
          .map(({ standing }) =>
            standing && "instruction" in standing && standing.due ? BigInt(standing.due) : null,
          ),
      )
    : null;
  return {
    nextDueAt: leastDue([
      processDeadline(live.head),
      standingDueAt,
      ...locked.schedules.map((schedule) => BigInt(schedule.dueAt)),
    ]),
    ...(standingDueAt !== null && { standingDueAt }),
  };
}

/** The clock facts of a place state that an act can change. */
function clockStateOf(
  locked: LockedPartitionState,
  live: LivePartition,
  simulationTime: bigint,
): PlaceClockState {
  return {
    simulationTime,
    revision: locked.revision,
    continuation: locked.continuation !== undefined,
    gameDeadline: gameDeadline(live.head.games),
    nextDueAt: pendingDeadlines(locked, live).nextDueAt,
  };
}

/** The place's clock facts, with the admitted horizon of its memory and, unless given, its policy. */
function factsOf(
  memory: PlaceMemory,
  clock: PlaceClockState,
  policy: TimelineClockPolicy = memory.clockPolicy,
): PlaceClockFacts {
  return {
    ...clock,
    incarnation: memory.incarnation,
    partitionId: memory.scope.partitionId,
    streamId: memory.scope.streamId,
    routingEpoch: memory.routingEpoch,
    policy,
    horizon:
      memory.admittedHorizon > clock.simulationTime ? memory.admittedHorizon : clock.simulationTime,
  };
}

/**
 * The memory after an act: the state, schedules and continuation `append_command` writes. An act that
 * ran on the live world left it there; any other act's state is decoded as a load decodes it.
 */
function applyAppend(memory: PlaceMemory, append: WorldCommandAppend): void {
  if (append.outcome === "committed" && append.clockPolicy !== undefined) {
    memory.clockPolicy = append.clockPolicy;
    memory.clockPolicyText = JSON.stringify(encodeCanonicalNode(append.clockPolicy));
  }
  const state = append.state;
  if (append.outcome !== "committed" || state === undefined) {
    memory.live.settle(false);
    return;
  }
  if (append.events.some(({ type }) => type === "rule.authored")) memory.authoredRules = undefined;
  memory.visitors.apply(append.events);
  memory.headSequence += BigInt(append.events.length);
  memory.streamSequence += BigInt(append.events.length);
  // `append_command` stores `continuation ?? null`: a committed state without one has none.
  const continuation = append.continuation ?? undefined;
  memory.continuation = continuationOf(continuation);
  memory.rows = () => state.rows;
  memory.simulationTime = state.simulationTime;
  memory.stored = { documentHash: state.documentHash, stateHash: state.stateHash };
  if (append.rowChanges !== undefined) {
    memory.live.settle(true);
    const { continuation: _before, ...held } = memory.locked;
    memory.locked = {
      ...held,
      revision: state.revision,
      coveredHeadSequence: memory.headSequence,
      document: memory.live.document,
      schedules: state.schedules,
      ...(continuation === undefined
        ? {}
        : {
            continuation: {
              commandId: continuation.commandId,
              record: decodeWorldContinuation(continuation),
            },
          }),
    };
    return;
  }
  const locked = decodeLockedPartitionState(
    {
      revision: state.revision.toString(),
      coveredHeadSequence: memory.headSequence.toString(),
      simulationTime: state.simulationTime.toString(),
      documentVersion: state.documentVersion,
      document: state.document,
      documentHash: state.documentHash,
      stateHash: state.stateHash,
      rows: state.rows.map(({ table, key, value }) => [table, key, value]),
      packContentHash: memory.locked.packContentHash,
      declaresGames: memory.locked.declaresGames,
    },
    state.schedules,
    continuation,
    memory.cognition,
  );
  memory.live = new LivePartition(locked.document);
  memory.locked = { ...locked, live: memory.live };
}

function continuationOf(
  continuation: EncodedWorldContinuation | undefined,
): WrittenPlace["continuation"] {
  return continuation === undefined
    ? null
    : { hash: continuation.documentHash, commandId: continuation.commandId };
}

function inScope(request: JournalExecuteRequest, scope: PlaceScope): boolean {
  const { route, command } = request;
  return (
    route !== undefined &&
    request.authorization.tenantId === scope.tenantId &&
    command.target.tenantId === scope.tenantId &&
    command.target.worldId === scope.worldId &&
    command.target.timelineId === scope.timelineId &&
    route.partitionId === scope.partitionId &&
    route.spaceId === scope.spaceId &&
    route.streamId === scope.streamId
  );
}

/** Whether the act's preconditions hold against the memory; a lone command decides any that do not. */
function meetsExpected(request: JournalExecuteRequest, memory: PlaceMemory): boolean {
  const { partitionRevision, streamSequence, routingEpoch } = request.command.expected;
  return (
    (partitionRevision === undefined || BigInt(partitionRevision) === memory.locked.revision) &&
    (streamSequence === undefined || BigInt(streamSequence) === memory.streamSequence) &&
    (routingEpoch === undefined || BigInt(routingEpoch) === memory.routingEpoch)
  );
}

function batchableRequest(request: JournalExecuteRequest): boolean {
  const type = request.command.type;
  return (
    request.route !== undefined &&
    request.authorityDecision.outcome === "allow" &&
    request.authorityDecision.inputs.promotion === undefined &&
    // Both read what an earlier act's receipt holds: a referee's answer, or the act warned of.
    type !== "visitor.referee" &&
    !permanentDeparture(request.command) &&
    !restoring(request.command) &&
    !(
      isVisitorCommand(type) &&
      (request.command.payload as { confirmCommandId?: unknown } | null)?.confirmCommandId !==
        undefined
    )
  );
}

/** A batch writes only its own place's events; an act that writes elsewhere runs alone. */
function batchableAppend(request: JournalExecuteRequest, append: WorldCommandAppend): boolean {
  const route = request.route!;
  return append.events.every(
    (event) => event.partitionId === route.partitionId && event.streamId === route.streamId,
  );
}

/** The answer a lone command gives for the same append and stored result. */
/**
 * Each act's answer as its stored receipt reads: `commit_place_batch` builds the same envelopes from
 * the same acts, and says only what it alone knows. Sending every receipt back would cost the owner
 * more than writing them.
 */
function storedAnswers(
  acts: readonly QueuedAct[],
  headSequence: bigint,
  { streamSequence, recordedAt, passes }: Record<string, unknown>,
): JournalExecuteResult[] {
  if (typeof streamSequence !== "string" || typeof recordedAt !== "string")
    throw new TypeError("PostgreSQL returned a malformed place batch");
  let stream = BigInt(streamSequence);
  let partition = headSequence;
  return acts.map((act) => {
    const {
      request: { command },
      append,
      fences,
    } = act;
    const { tenantId, worldId, timelineId } = command.target;
    const { commandId } = command;
    const events = append.events.map(({ spaceId: _, ...draft }): EventEnvelope<string, unknown> => {
      stream += 1n;
      partition += 1n;
      return Object.freeze({
        ...draft,
        envelopeVersion: 3,
        tenantId,
        worldId,
        timelineId,
        streamSequence: stream,
        partitionSequence: partition,
        recordedAt,
        commandId,
      });
    });
    if (passes && act.notifier) {
      const facts = passes as PassFacts;
      act.transition = {
        played: act.after.clockPolicy.time === "play",
        perceptionsCovered: !!facts.perceivedThrough && partition <= BigInt(facts.perceivedThrough),
        facts:
          facts.skippedThrough && partition <= BigInt(facts.skippedThrough)
            ? { ...facts, skip: true }
            : facts,
        before: act.before,
        events,
        commandType: command.type,
        line: lineName(timelineId, facts.line),
        pack: act.before.packContentHash ? heldContent(act.before.packContentHash) : undefined,
        spaceId: act.request.route!.spaceId,
      };
    }
    return {
      receiptVersion: 2,
      ...(append.outcome === "rejected" ? { outcome: "rejected" } : {}),
      // The caller's own copy of the JSON the receipt stores, a bigint as its digits.
      value: JSON.parse(encodeSchedules(append.stableResult ?? null)) as unknown,
      projectionDelta: append.projectionDelta ?? null,
      // A visitor's answer never says who else sensed or heard the act, and none says who holds what.
      events:
        fences.caller === undefined && !events.some(({ type }) => type === VISITOR_HOLDING)
          ? events
          : events.filter((event) => !isVisitorEvidence(event)),
    };
  });
}

/** Only a complete live fold can attest that no actor noticed a step. The database
 * also checks for work not in the fold (guide readings and relationship decay). */
function quietPerceptionPrefix(live: readonly QueuedAct[]) {
  let perceivedThrough: string | undefined;
  let tail: WorldCommandAppend["perceptions"];
  for (const { append, after, request } of live) {
    const declared = append.perceptions;
    if (append.outcome !== "committed" || !append.events.length) break;
    if (after.clockPolicy.time !== "play") break;
    // A bare clock vote has no physical sources. The next minute needn't replay it.
    if (
      request.command.type === "visitor.wait" &&
      append.events.length === 1 &&
      append.events[0]?.type === CLOCK_POLICY_CHANGED &&
      !declared
    ) {
      perceivedThrough = after.headSequence.toString();
      continue;
    }
    if (
      declared?.perceptions?.length !== 0 ||
      !declared.end ||
      declared.hearingRange ||
      declared.end.ownerDeaths?.size
    )
      break;
    tail = declared;
    perceivedThrough = after.headSequence.toString();
  }
  return { perceivedThrough, decay: tail && decayCandidates(tail) };
}

function answerOf(act: QueuedAct, stored: JournalExecuteResult): JournalExecuteResult {
  const { append, request } = act;
  if (append.perceptions === undefined || stored.outcome === "rejected") return stored;
  const consolidationCadence = consolidationCadenceOf(request, append);
  return {
    ...stored,
    perceptions: append.perceptions,
    ...(consolidationCadence && { consolidationCadence }),
  };
}

function placeFailure(error: unknown, request: JournalExecuteRequest): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "CG042") return new PlaceAnswerRefusedError();
  if (code === "CG040") {
    const detail = (error as { detail?: unknown }).detail;
    const revision =
      typeof detail === "string"
        ? (JSON.parse(detail) as { revision?: string }).revision
        : undefined;
    return new PlaceBatchStaleError(
      undefined,
      revision === undefined ? undefined : BigInt(revision),
    );
  }
  // A reused command ID, or rows of one act that PostgreSQL refuses (a data exception, class 22, or an
  // integrity violation, class 23, a muted visitor's speech, CG151), is that act's own failure, never
  // its neighbours'.
  if (code === "CG001" || code === "CG151" || (typeof code === "string" && /^2[23]/u.test(code)))
    return new PlaceBatchStaleError(undefined, undefined, true);
  if (code === "CG041") {
    // A driver that keeps only the SQLSTATE (the runtime's Hyperdrive client) does not say which act
    // was decided: every act then runs alone, and each finds its own receipt or runs.
    const detail = (error as { detail?: unknown }).detail;
    return typeof detail === "string"
      ? new PlaceBatchStaleError(detail)
      : new PlaceBatchStaleError(undefined, undefined, true);
  }
  return mapDatabaseError(error, request);
}
