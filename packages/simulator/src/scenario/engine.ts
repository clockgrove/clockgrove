import {
  type AttributionEnvelope,
  asksHowKnown,
  authoredSources,
  type BeliefRevisedPayload,
  type CognitiveEventDraft,
  type ConsolidationPolicy,
  DEFAULT_DEED_POLICY,
  type DisclosurePolicy,
  decodeAttributionEnvelope,
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  decodeExecutionContextRef,
  decodeOpaqueId,
  decodePerceptionRecorded,
  decodeRuleFiringId,
  type EpisodeRecordedPayload,
  isAuthoringCommandType,
  type ReplySource,
  type SpaceId,
  withStances,
} from "@clockgrove/contracts";
import {
  type AuthoringDefinitions,
  DomainValidationError,
  guardedSubjects,
  hasBuyingWork,
  hearSubjects,
  LEARNED_REF_PREFIX,
  type LearnedCognition,
  type NamedRandomState,
  positionAt,
  type RuleDefinition,
  replayWorldEvents,
  type StancesAnswered,
  scriptedConversationAnswer,
  type WorldBehaviorPack,
  type WorldEvent,
  type WorldState,
  worldEventRole,
} from "@clockgrove/domain";
import {
  addResourceQuantityChanges,
  type BeliefHistoryRevision,
  type BeliefPolicy,
  canonicalBytes,
  characterRooms,
  checkResourceQuantityConservation,
  checkWorldTransitionInvariants,
  createDeterministicIdSource,
  dispatchWorldDecision,
  emptyResourceQuantityChanges,
  evaluateRules,
  executeWorldKernel,
  foldWorldCognition,
  goingAlong,
  kernelEventAbout,
  LiveWorld,
  leadInvitation,
  learnedCognition,
  learningOn,
  openLiveWorld,
  PERCEIVABLE_EVENT_TYPES,
  type PerceivedRuleEvent,
  perceivedRuleEvents,
  perceptionStateAtEvent,
  RESOURCE_CONSERVATION_INVARIANT,
  RESOURCE_CONSERVATION_VERSION,
  type Regard,
  type RelationshipHistoryRevision,
  type RelationshipPolicy,
  RULE_MAX_FIRINGS,
  type RuleCommandIntent,
  type RuleTraceEntry,
  regardFor,
  resolveAudience,
  restoreNamedRandomState,
  ruleCommandPayload,
  ruleFiringId,
  type ScheduledItem,
  STANCE_ANSWER,
  serializeNamedRandomState,
  type WorldCommand,
  type WorldKernelInput,
  type WorldKernelOutcome,
  type WorldKernelResult,
  type WorldPerceptionPolicy,
  type WorldScheduledPayload,
  withAmounts,
  withDealEvidence,
  worldLearnedCognition,
  worldPerceptions,
  worldRegistryIdentity,
  worldStateFingerprint,
} from "@clockgrove/kernel";
import { checkCapabilityCommand, type ValidatedWorldPack } from "@clockgrove/world-pack-sdk";
import { decodeCanonicalBytes } from "../canonical-decode.js";
import { type GenesisBundle, pinnedArchetypes } from "../genesis.js";
import type { RandomStreamRecord, RecordList, ScenarioAnswer, ScenarioRun } from "./bundle.js";
import { eventMatches, firingView, materialEvent } from "./compare.js";
import type { AskStep, CapabilityVia, ScenarioDocument, ScenarioStep } from "./document.js";
import { SCENARIO_LIMITS } from "./document.js";
import { ScenarioMaintenance } from "./maintenance.js";
import { howKnownScenarioAnswer, MemoryQuestion, RecordedSources } from "./memory-answers.js";
import { RoutineDiversity } from "./routine-diversity.js";
import { DigestStream, EventBlockTree, ResourceLedger, SubjectTable } from "./summary.js";
import {
  clonePlain,
  compareText,
  deepFreeze,
  isOneOf,
  isRecord,
  plain,
  type Rec,
  refuse,
} from "./support.js";

/**
 * World event types whose vocabulary-declared actor is the object that was moved or given, not the
 * one that moved or gave it: a body put into, removed from or transferred between containers, its
 * location changing with them, a resource taken from it. `summary.causes` credits these to their
 * attribution's effective actor and payload `actorId` only, so a dead body acted upon is not acting.
 * Any other type, a new or pack-declared one included, is credited to its declared actor.
 */
const MOVED_OBJECT_TYPES: ReadonlySet<string> = new Set([
  "containment.put",
  "containment.removed",
  "containment.transferred",
  "location.changed",
  "resource.transferred",
]);

export type Sha256 = (bytes: Uint8Array) => Promise<string>;

/**
 * Where a plan's kernel calls run. Without a driver each call is the pure kernel in memory. A driver
 * runs the same call elsewhere (the Journal parity harness runs it through the journal use cases) and
 * returns the kernel's outcome, or `undefined` when the call was answered from a stored outcome (an
 * exact retry the Journal deduplicates): no kernel call ran and nothing changed. `restart` runs at a
 * `restart` step, after the snapshot round trip. A rule firing's command (and each continuation of it)
 * comes with `context.ruleFiringId`, the firing's ID, so a driver can hand it to the command draft.
 */
export interface ScenarioKernelDriver {
  call(
    input: WorldKernelInput,
    context?: ScenarioKernelCallContext,
  ): Promise<WorldKernelOutcome | undefined>;
  restart?(): Promise<void>;
}

/** What the runner knows of a kernel call beyond its input: the rule firing whose command it runs. */
export interface ScenarioKernelCallContext {
  readonly ruleFiringId?: string;
}

/** The commands one reaction tree runs by default before its further firings are suppressed. */
export const SCENARIO_RULE_TREE_BUDGET: number = RULE_MAX_FIRINGS;

export type LearningRecordList = "beliefs" | "episodes" | "consolidations" | "decisions";

export interface PlanContext {
  /** Private birth recording needs the journal drafts and restart values behind comparisons. */
  readonly opening?: {
    omit?(ruleId: string): boolean;
    beforeKernelCall(): void;
    cognitive(call: number, commandId: string, draft: CognitiveEventDraft): void;
    resume(values: Readonly<Rec>): void;
  };
  readonly scenario: ScenarioDocument;
  readonly pack: ValidatedWorldPack;
  readonly seed: GenesisBundle;
  readonly behaviorPack: WorldBehaviorPack | null;
  readonly sha256: Sha256;
  readonly authoredBranch?: { readonly principalId: string; readonly worldMembershipId: string };
  /** Observes each settled relationship revision in plan order, independently of bundle recording. */
  readonly onRelationshipRevision?: (
    run: string,
    eventId: string,
    payload: RelationshipHistoryRevision["payload"],
  ) => void;
  /** Observes copies of the same records that enter the four learning comparison streams. */
  readonly onLearningRecord?: (
    run: string,
    list: LearningRecordList,
    record: Readonly<Rec>,
  ) => void;
  /** All emitted cognitive comparison records, including relationships and accessibility. */
  readonly onCognitiveRecord?: (
    run: string,
    list: LearningRecordList | "relationships" | "accessibility",
    record: Readonly<Rec>,
  ) => void;
  /** Actual maintenance invocations, before no-change suppression; refusals do not invoke it. */
  readonly onConsolidationInvocation?: (
    run: string,
    id: string,
    actorId: string,
    simulationTime: number,
  ) => void;
  /** The kernel driver of each plan, by run name; absent for the pure kernel. */
  readonly driver?: (run: string) => ScenarioKernelDriver;
  readonly advanceReadBoundary?: "authored" | "public-command";
  /** Internal, for tests at the bound: a lower reaction-tree budget; absent for the default. */
  readonly ruleTreeBudget?: number;
  readonly disclosure?: DisclosurePolicy;
  /** The pack's visitor policy with its facts and rooms: where a character may go, and with what. */
  readonly visitorMap?: Parameters<typeof goingAlong>[0] & {
    readonly spaceDefinitions: Parameters<typeof characterRooms>[1];
  };
  /**
   * The pack's cognitive actors (its perception policy), belief policy and relationship policy, or
   * null for a pack that declares none: then no cognition is settled and the run records none.
   */
  readonly dealPolicy?: RelationshipPolicy;
  readonly cognition?: {
    readonly perception: WorldPerceptionPolicy;
    readonly belief: BeliefPolicy;
    readonly relationship: RelationshipPolicy;
    readonly consolidation?: ConsolidationPolicy | null;
  } | null;
}

interface Item {
  readonly id: string;
  readonly kind: string;
  readonly dueAt: bigint;
  readonly payload: unknown;
  readonly raw: unknown;
}

interface Accepted {
  readonly ok: true;
  readonly complete: boolean;
  readonly continuation: unknown;
  readonly events: number;
}
interface Refused {
  readonly ok: false;
  readonly code: string;
  readonly path: string;
  readonly check: string | undefined;
}
/** A driver answered the call from a stored outcome. */
interface Stored {
  readonly ok: "stored";
}

/**
 * A capability step's verdict: the `via` and `capability` fields of its command record, and either the
 * attribution its command runs under or the refusal recorded as its outcome.
 */
type Through =
  | { readonly ok: true; readonly record: Rec; readonly attribution: AttributionEnvelope }
  | { readonly ok: false; readonly record: Rec; readonly outcome: Rec };

/** An ordered record list: an array in full recording, a `DigestStream` in summarised recording. */
type Sink = Rec[] | DigestStream;

/** The expected partition revision every scenario command carries. */
function expectedRevisionOf(command: WorldCommand): bigint {
  const revision = command.expected.partitionRevision;
  if (revision === undefined)
    throw new TypeError("a scenario command always carries its expected revision");
  return revision;
}

/**
 * The decision kind the scenario recorder (not the kernel) records in place of the
 * `planning-request` draft a resolved utility decision point answered. Its `answer` is the
 * live record's status, with `no-model` meaning pack check supplied no answer.
 */
const DECISION_POINT_KIND = "decision-point";
const PLANNING_REQUEST_KIND = "planning-request";

/** The `decision-point` record replacing `request`, the planning request `resolution` answered. */
function decisionPointOf(
  request: Readonly<Record<string, unknown>>,
  resolution: NonNullable<WorldKernelResult["utilityDecisions"]>[number],
): Record<string, unknown> {
  const { record } = resolution;
  return {
    schemaVersion: 1,
    requestId: request.requestId,
    objectId: request.objectId,
    simulationTime: request.simulationTime,
    commandId: request.commandId,
    pointId: record.pointId,
    menu: record.options.map((option) => option.key),
    fallback: record.fallback,
    answer: record.status === "off" ? "no-model" : record.status,
    choice: record.choice,
  };
}

/** Payload keys naming the object an event is about, in priority order (`childId` for births). */
const SUBJECT_KEYS = ["objectId", "childId", "fromObjectId"] as const;

/** The object an event is about: its first subject key, else `payload.object.objectId`. */
function subjectOf(event: { readonly payload: unknown }): string | null {
  const payload = isRecord(event.payload) ? event.payload : {};
  for (const key of SUBJECT_KEYS) {
    const value = payload[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  const nested = payload.object;
  return isRecord(nested) && typeof nested.objectId === "string" ? nested.objectId : null;
}

const omitCall = (entry: Rec): Rec => {
  const { call: _call, ...rest } = entry;
  return rest;
};

/** An intent or trace entry as the run records it: without the identity keys its firing carries. */
const unkeyed = (entry: RuleCommandIntent | RuleTraceEntry): Rec => {
  const { triggerKey: _trigger, firingKey: _firing, ...rest } = entry as unknown as Rec;
  return rest;
};

/** The trace outcomes recorded as suppressed firings, by the reason recorded. */
const SUPPRESSED: ReadonlyMap<string, string> = new Map([
  ["depth-exceeded", "depth"],
  ["fanout-exceeded", "fanout"],
  ["cooldown", "cooldown"],
]);

/** A firing waiting to run after the transition that fired it: an intent, or a suppression. */
interface PendingFiring {
  readonly call: number;
  readonly depth: number;
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly firedAt: bigint;
  readonly triggerKey: string;
  readonly intentKey: string;
  readonly intent: RuleCommandIntent | null;
  readonly commandType: string;
  readonly commandVersion: number;
  readonly suppressed: string | null;
  /** For a character's rule: whose it is, and the event it perceived. */
  readonly perceived?: { readonly characterId: string; readonly eventId: string };
}

/** Event, perception and schedule rules fire at their trigger's own time; threshold and geofence rules at an endpoint. */
const isFlowRule = (rule: RuleDefinition): boolean =>
  rule.trigger.kind === "event" ||
  rule.trigger.kind === "perception" ||
  rule.trigger.kind === "schedule";

const sortedCounts = (counts: ReadonlyMap<string, number>): Record<string, number> =>
  Object.fromEntries([...counts].sort(([left], [right]) => compareText(left, right)));

function describeRandom(state: NamedRandomState): readonly RandomStreamRecord[] {
  return Object.entries(state)
    .sort(([left], [right]) => compareText(left, right))
    .map(([name, stream]) => {
      return plain({
        name,
        algorithm: stream.algorithm.algorithm,
        algorithmVersion: stream.algorithm.version,
        draws: stream.draws,
        state: [...stream.state],
      });
    });
}

function collectStrings(value: unknown, into: Set<string>): void {
  if (typeof value === "string") into.add(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
  else if (isRecord(value)) for (const key of Object.keys(value)) collectStrings(value[key], into);
}

/** Reads the kernel's schedule queue; an entry that is not a well-formed schedule item is an internal defect. */
function scheduleItems(schedules: unknown): readonly Item[] {
  if (!Array.isArray(schedules)) throw new TypeError("the schedule queue is not a list");
  return schedules.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.kind !== "string" ||
      typeof item.dueAt !== "bigint"
    )
      throw new TypeError("a schedule item is malformed");
    return { id: item.id, kind: item.kind, dueAt: item.dueAt, payload: item.payload, raw: item };
  });
}

/** A detached view of the latest completed step. */
export interface PlanSnapshot {
  readonly state: WorldState;
  readonly stateHash: string;
  /** Event records from the latest completed step, in execution order. */
  readonly events: readonly Readonly<Rec>[];
}

/** A single-writer execution session; supplied steps have already been decoded. */
export interface PlanExecution {
  /** What the actor's stances answer, run as its own act; undefined when the words raise none. */
  stanceAnswer(
    actor: string,
    text: string,
    from?: string,
  ): Promise<{ readonly text: string; readonly sources?: readonly ReplySource[] } | undefined>;
  /**
   * Answer from the retained actor-relative cognition without adding a scenario step, or with the
   * line `authored` for the actor.
   */
  scriptedQuestion(
    actor: string,
    text: string,
    from?: string,
    authored?: string,
  ): Promise<{ readonly text: string; readonly sources?: readonly ReplySource[] }>;
  snapshot(): Promise<PlanSnapshot>;
  step(step: ScenarioStep): Promise<void>;
  finish(): Promise<ScenarioRun>;
}

/** Executes one step plan against the post-seed world and returns its canonical run record. */
export async function executePlan(
  ctx: PlanContext,
  name: string,
  planPath: string,
  steps: readonly ScenarioStep[],
): Promise<ScenarioRun> {
  const execution = createPlanExecution(ctx, name, planPath, steps);
  for (const step of steps) await execution.step(step);
  return execution.finish();
}

/** Future memory questions must be registered before their evidence is processed. */
export function createPlanExecution(
  ctx: PlanContext,
  name: string,
  planPath: string,
  steps: readonly ScenarioStep[] = [],
  options: {
    readonly captureStepEvents?: boolean;
    readonly captureDisclosureEpisodes?: boolean;
  } = {},
): PlanExecution {
  const { scenario, pack, seed, behaviorPack, sha256 } = ctx;
  const driver = ctx.driver?.(name);
  const policy = pack.behaviorPolicy;
  const behavior = policy === null || behaviorPack === null ? null : { policy, behaviorPack };
  if (behavior === null && steps.length > 0)
    return refuse("MISSING_BEHAVIOR_POLICY", "manifest.policies", "steps need a behaviour policy");
  const registry = worldRegistryIdentity();
  const catalog = registry.commands.map(([type, version]) => ({ type, version }));
  const reducers = new Set(registry.reducers.map(([type, version]) => `${type}@${version}`));
  const scriptedRefs = new Set<string>(
    (seed.state.scriptedCognition?.entries ?? []).map((entry) => entry.ref),
  );
  const rules = pack.rules;
  // Rules run by default (issue 525); `rules: "off"` records their intents without running them.
  const executing = scenario.rules !== "off";
  const treeBudget = ctx.ruleTreeBudget ?? SCENARIO_RULE_TREE_BUDGET;
  const ruleDefinitions = new Map(rules.map((rule) => [`${rule.id}@${rule.version}`, rule]));

  const idFor = (stepKey: string): string =>
    createDeterministicIdSource({
      commandId: decodeOpaqueId(`${pack.id}@${pack.version}`, "CommandId"),
      eventIndex: 0,
      randomStream: `scenario:${scenario.name}:${stepKey}`,
    }).next("CommandId");
  const runId = idFor("run");
  const attribution = decodeAttributionEnvelope({
    effectiveActorId: "simulator-scenario",
    causalRootActionId: runId,
    authorityDecisionId: "simulator-scenario-authority",
  });

  let state: WorldState = seed.state;
  // The world the pure kernel's calls run on, kept live between them; built once per run.
  let live: LiveWorld | undefined;
  // States a live call produced (the look-ahead's included): the live world moves to one of these
  // by its changed rows alone, adopting a look-ahead's result or discarding it.
  const lineage = new WeakSet<WorldState>();
  /** The live world at the run's state: moved there when the state is of its lineage, else built. */
  function liveAtState(): LiveWorld {
    if (live?.state === state) return live;
    if (live !== undefined && lineage.has(state)) live.adopt(state);
    else {
      // The run's state came from elsewhere (a restart, a seed): keep it live from here, once every
      // state check has run over the whole of it and its decision queue.
      live =
        behavior === null
          ? openLiveWorld(state, { archetypes: pinnedArchetypes(pack) })
          : openLiveWorld(state, behavior.behaviorPack, schedules as readonly unknown[]);
      state = live.state;
    }
    lineage.add(state);
    return live;
  }
  /**
   * The state hash of `value`: the live world's running fingerprint when it holds `value`, else the
   * same fingerprint from scratch.
   */
  function stateHashOf(value: WorldState): string {
    return live !== undefined && live.holds(value) ? live.stateHash : worldStateFingerprint(value);
  }
  function executeLive(
    input: WorldKernelInput,
    on: LiveWorld,
  ): ReturnType<typeof executeWorldKernel> {
    ctx.opening?.beforeKernelCall();
    const outcome = executeWorldKernel(input, { mode: "production", live: on });
    if (outcome.ok) lineage.add(outcome.result.state);
    return outcome;
  }
  let schedules: unknown = seed.schedules;
  let random: NamedRandomState = restoreNamedRandomState(seed.randomState);
  const randomBefore = describeRandom(random);
  const scheduleInitial = scheduleItems(schedules).map((item) =>
    plain({ scheduleId: item.id, kind: item.kind, dueAt: item.dueAt, payload: item.payload }),
  );
  let cooldowns: readonly unknown[] = [];
  let heldGroup: unknown;
  let callCount = 0;
  // Rule execution: the causal depth of the transition running now (0 for a step's own command),
  // the firing whose command is running, the firings queued by the transitions since the last
  // step or firing ran, and the firing IDs already run, each with the simulation time it ran at
  // (a trigger before that time is never evaluated again), so a firing never runs twice.
  let depth = 0;
  // The deepest committed firing run at `at` by a command step or an advance's part; later
  // zero-time transitions at `at` continue that chain (see evaluatePasses), across chunks, advance
  // steps and restarts, until time moves or a step issues its own command, so a firing's depth
  // never depends on where an advance is cut (issue 525).
  let carried: { readonly at: bigint; readonly depth: number } | undefined;
  let firedDepth = 0;
  // The commands the reaction tree being run has executed, and how deep runFirings is nested.
  let treeCommands = 0;
  let firingLevel = 0;
  let runningFiring: string | undefined;
  let pending: PendingFiring[] = [];
  let ranFirings = new Map<string, bigint>();
  let ranPrunedAt: bigint | undefined;
  // Threshold and geofence rules compare the state at the last point every advance mode stops at
  // with the state at the next; `advanceEnd` is the target of the advance whose chunk is running.
  let endpointBase: WorldState = state;
  let advanceEnd: bigint | undefined;

  const diversity =
    scenario.routineDiversity === undefined
      ? undefined
      : new RoutineDiversity(scenario.routineDiversity);
  scenario.routineDiversity?.actorIds.forEach((actorId, index) => {
    if (
      !seed.state.entities.some((actor) => actor.objectId === actorId && actor.actor !== undefined)
    )
      refuse(
        "MALFORMED_INPUT",
        `scenario.routineDiversity.actorIds[${index}]`,
        "must name a seeded resident",
      );
  });
  const summarised = scenario.recording === "summarised";
  const streams: DigestStream[] = [];
  const stream = (): DigestStream => {
    const created = new DigestStream(sha256);
    streams.push(created);
    return created;
  };
  const sink = (): Sink => {
    if (summarised) return stream();
    const list: Rec[] = [];
    return list;
  };
  const finish = async (list: Sink): Promise<RecordList> =>
    list instanceof DigestStream ? list.finish() : list;

  function recordLearning(list: LearningRecordList, sink: Sink, record: Rec): void {
    sink.push(record);
    ctx.onCognitiveRecord?.(name, list, deepFreeze(plain(record)));
    ctx.onLearningRecord?.(name, list, deepFreeze(plain(record)));
  }

  const commandRecords: Rec[] = [];
  // A summarised run also hashes its events in blocks, so a reference miss can name where they differ.
  const eventBlocks = summarised ? new EventBlockTree(sha256) : undefined;
  const eventRecords: Sink = summarised ? new DigestStream(sha256, eventBlocks) : [];
  if (eventRecords instanceof DigestStream) streams.push(eventRecords);
  const rawEvents: WorldEvent[] = [];
  let stepEvents: Rec[] = [];
  const mutationRecords = sink();
  const scheduledInputs = sink();
  const decisionRecords = sink();
  const ruleEvaluations = sink();
  const ruleIntents = sink();
  const ruleTrace = sink();
  const ruleFirings = sink();
  const perceptionRecords = sink();
  const cognitive = ctx.cognition ?? null;
  const answers: ScenarioAnswer[] = [];
  const questions = new Map<string, Map<string, MemoryQuestion>>();
  for (const step of steps.flatMap<ScenarioStep>((step) =>
    step.kind === "sequence" ? step.steps : [step],
  )) {
    if (step.kind !== "ask" || !cognitive?.perception.actors.includes(step.actor)) continue;
    const pending = questions.get(step.actor) ?? new Map<string, MemoryQuestion>();
    pending.set(step.key, new MemoryQuestion(step));
    questions.set(step.actor, pending);
  }
  const episodeRecords = sink();
  const beliefRecords = sink();
  const relationshipRecords = sink();
  const maintenance = cognitive?.consolidation?.consolidation
    ? new ScenarioMaintenance(
        cognitive.consolidation,
        state.worldId,
        state.timelineId,
        cognitive.belief.policyVersion,
        (id, actorId, time) => ctx.onConsolidationInvocation?.(name, id, actorId, time),
      )
    : undefined;
  let consolidationRecords: Sink | undefined;
  let accessibilityRecords: Sink | undefined;
  // What learning needs of the declared actors' settled cognition, and nothing when it is off: each
  // belief's revisions (the fold checks a new revision against its belief's whole chain), each
  // belief's latest revision, each learning actor's episodes that can still reach its learned input
  // (at most MAX_SCRIPTED_ENTRIES per actor, see `retainLearnedEpisodes`), and the learned decision
  // input they give the next kernel call. Revisions grow by one per meal of a learning actor at a food
  // or water holder; the rest is bounded by the world.
  let episodes: EpisodeRecordedPayload[] = [];
  // Only actor-scoped disclosure actors retain direct memories independently of learning.
  // Accessibility maintenance retires them; command budgets do not cap lifetime memory.
  const disclosureEpisodes = new Map<string, EpisodeRecordedPayload>();
  const disclosureActors = new Set(
    options.captureDisclosureEpisodes
      ? ctx.disclosure?.actors
          .filter(
            ({ retrievalScopes }) =>
              retrievalScopes === undefined || retrievalScopes.includes("actor"),
          )
          .map(({ actorId }) => actorId)
      : [],
  );
  const recorded = new RecordedSources(
    new Set([...questions.keys(), ...disclosureActors]),
    ctx.visitorMap,
  );
  // What each actor last said about the world to each person who asked, with its sources.
  const lastSaid = new Map<string, readonly ReplySource[]>();
  const saidKey = (actor: string, from?: string) => JSON.stringify([actor, from ?? null]);
  function authoredAnswer(
    step: AskStep,
    answer: string,
    mode: ScenarioAnswer["mode"] = "cognitive",
  ): ScenarioAnswer {
    return {
      mode,
      step: step.key,
      actor: step.actor,
      question: step.question,
      answer,
      cited: [],
      withheld: [],
      sources: authoredSources(answer, step.actor),
    };
  }
  function answered(
    question: AskStep,
    answer: () => ScenarioAnswer,
    mode: ScenarioAnswer["mode"] = "cognitive",
  ): ScenarioAnswer {
    const key = saidKey(question.actor, question.from);
    const said = lastSaid.get(key);
    const given =
      said !== undefined && asksHowKnown(question.question)
        ? { ...howKnownScenarioAnswer(question, said), mode }
        : answer();
    if (given.sources !== undefined) lastSaid.set(key, given.sources);
    return given;
  }
  /** What an actor's disclosure policy and its stances now keep out of its answers. */
  const disclosureOf = (actorId: string) =>
    withStances(
      ctx.disclosure?.actors.find((actor) => actor.actorId === actorId),
      actorId,
      guardedSubjects(behavior?.policy.stances, state.stances, actorId),
    );
  /** The last thing an actor's stances had it answer. */
  let stanceAnswered: StancesAnswered | undefined;
  /** An actor's answer by its stances, as the act a hosted turn runs; undefined when none is raised. */
  async function answerByStance(
    step: AskStep,
    at: string,
    mode?: ScenarioAnswer["mode"],
  ): Promise<ScenarioAnswer | undefined> {
    const heard = hearSubjects(behavior?.policy.stances, step.actor, step.question);
    if (heard === undefined) return undefined;
    const personaId = step.from ?? "someone";
    const principalId =
      state.visitors?.find((visitor) => visitor.personaId === personaId)?.principalId ?? personaId;
    const by = decodeAttributionEnvelope({ ...attribution, effectiveActorId: step.actor });
    const payload = {
      schemaVersion: 1,
      speaker: { principalId, personaId },
      subjects: heard.subjects,
      claims: heard.claims,
      together: false,
      silent: false,
    };
    const command = makeCommand(idFor(`answer:${step.key}`), STANCE_ANSWER, payload, by);
    const expected = state.revision;
    endpointBase = state;
    carried = undefined;
    stanceAnswered = undefined;
    const outcome = await runChain(command, at, by);
    entry(step, "answer", 0, command, STANCE_ANSWER, 1, payload, expected, outcome);
    const said = stanceAnswered as StancesAnswered | undefined;
    if (said === undefined)
      return refuse("INVALID_STEP", `${at}.actor`, "the character cannot answer now");
    await runCarried(at);
    const lines = said.answers.map((one) => one.said.words).join(" ");
    return answered(step, () => authoredAnswer(step, lines, mode), mode);
  }
  let talks = 0;
  const beliefHistory: BeliefHistoryRevision[] = [];
  const latestBeliefs = new Map<string, BeliefRevisedPayload>();
  let learned =
    cognitive?.belief.learning === true
      ? worldLearnedCognition(cognitive.perception.actors, [], [], cognitive.belief)
      : undefined;
  // Each relationship edge's revisions, trimmed before each call to those the fold can still need:
  // the revisions at or after the state's time, and the one before them (`trimRelationshipHistory`).
  // An edge's evidence and decay revisions are bounded by the perceptions that form it.
  const relationshipHistory = new Map<string, RelationshipHistoryRevision[]>();
  // The learned cognition the chunk being cut at firing times started with, else null.
  const witnessedLeads = new Map<string, NonNullable<WorldKernelInput["witnessedLead"]>>();
  let heldLearned: { readonly value: LearnedCognition | undefined } | null = null;
  // The look-ahead's kernel calls, in order. The kernel is pure, so the advance that follows reuses
  // each outcome whose input it repeats exactly (same command, continuation, state, schedules, random
  // state, attribution and learned input) instead of computing the same span twice.
  let lookedAhead: {
    readonly command: WorldCommand;
    readonly continuation: unknown;
    readonly state: WorldState;
    readonly schedules: unknown;
    readonly random: NamedRandomState;
    readonly reads: LearnedCognition | undefined;
    readonly outcome: ReturnType<typeof executeWorldKernel>;
  }[] = [];

  // Summarised recording only: what the §9.3 long-run invariants and declared equivalences need,
  // in memory that does not grow with the horizon.
  const subjects = new SubjectTable();
  const causes = new SubjectTable();
  const ledger = new ResourceLedger(seed.state);
  // The kernel's own resource accounting over the whole run, checked once against the final state.
  const conservation = emptyResourceQuantityChanges();
  let replayState: WorldState | undefined = seed.state;
  let replayFailure: string | null = null;
  let schedulePeak = scheduleItems(schedules).length;
  let scheduleDuplicateIds = 0;
  let undispatchedDecisions = 0;
  const views = scenario.equivalences
    .filter((declared) => summarised && (declared.left === name || declared.right === name))
    .map((declared) => ({
      declared,
      events: stream(),
      decisions: stream(),
      intents: stream(),
      trace: stream(),
      firings: stream(),
    }));
  const counted = scenario.assertions.flatMap((assertion) =>
    summarised && assertion.kind === "eventCount" && assertion.run === name
      ? [{ assertion, observed: 0 }]
      : [],
  );
  const eventCounts = new Map<string, number>();
  const usedScripted = new Set<string>();
  const envelopes = new Map<
    string,
    {
      command: WorldCommand;
      type: string;
      version: number;
      payload: Rec;
      through: Through | null;
    }
  >();

  /**
   * A step submitted through a capability binding: the pack decides with `checkCapabilityCommand`. An
   * accepted command is attributed to the actor (`effectiveActorId`), initiated by the scenario; a
   * refused one never reaches the kernel and its refusal is the step's outcome.
   */
  const through = (
    via: CapabilityVia,
    type: string,
    version: number,
    payload: Rec,
    at: string,
  ): Through => {
    const requested = {
      actorId: via.actor,
      id: via.capability.id,
      version: via.capability.version,
    };
    const checked = checkCapabilityCommand(pack, {
      actorId: via.actor,
      capability: via.capability,
      type,
      version,
      payload,
    });
    if (!checked.ok) {
      const { code } = checked.error;
      const path =
        checked.error.path === "type" || checked.error.path.startsWith("payload.")
          ? `${at}.${checked.error.path}`
          : `${at}.via.${checked.error.path}`;
      return {
        ok: false,
        record: { via: requested, capability: null },
        outcome: plain({ status: "refused", code, path, calls: 0, events: 0 }),
      };
    }
    return {
      ok: true,
      record: { via: requested, capability: { ...checked.value } },
      attribution: decodeAttributionEnvelope({
        effectiveActorId: via.actor,
        initiatorId: attribution.effectiveActorId,
        causalRootActionId: attribution.causalRootActionId,
        authorityDecisionId: attribution.authorityDecisionId,
      }),
    };
  };

  const authoredCommands = new Set<WorldCommand>();
  /** Commands a character's own rule gave. */
  const characterCommands = new Set<WorldCommand>();

  // The type and payload are author-supplied data; the kernel validates them when it executes the command.
  const makeCommand = (
    commandId: string,
    type: string,
    payload: Rec,
    by: AttributionEnvelope = attribution,
    authored = false,
  ): WorldCommand => {
    if (authored) by = decodeAttributionEnvelope({ ...by, ...ctx.authoredBranch });
    const command = {
      schemaVersion: 1,
      commandId,
      type,
      target: {
        version: 1,
        tenantId: state.tenantId,
        worldId: state.worldId,
        timelineId: state.timelineId,
        kind: "world",
        id: state.worldId,
      },
      expected: { partitionRevision: state.revision },
      issuedAt: pack.clockPolicy.wallEpoch,
      context: decodeExecutionContextRef({
        version: 1,
        correlationId: runId,
        requestId: commandId,
      }),
      attribution: {
        ...(by.principalId === undefined ? {} : { principalId: by.principalId }),
        ...(by.worldMembershipId === undefined ? {} : { worldMembershipId: by.worldMembershipId }),
        ...(by.initiatorId === undefined ? {} : { initiatorId: by.initiatorId }),
        effectiveActorId: by.effectiveActorId,
        causalRootActionId: by.causalRootActionId,
      },
      payload,
    } as unknown as WorldCommand;
    if (authored) authoredCommands.add(command);
    return command;
  };

  /** A kernel call's events, and what the pack's characters perceived of them when a rule waits on it. */
  function withPerceived(
    before: WorldState,
    events: readonly (WorldEvent & { readonly eventId: string })[],
  ): readonly unknown[] {
    if (cognitive === null || !rules.some(({ trigger }) => trigger.kind === "perception"))
      return events;
    const byId = new Map(events.map((event) => [event.eventId, event]));
    const perceived = worldPerceptions(
      before,
      events.map((event) => ({ eventId: event.eventId, commandId: "", kernelEvent: event })),
      cognitive.perception,
    ).map(({ draft }) => draft);
    return [
      ...events,
      ...perceivedRuleEvents(perceived, (eventId, as) => kernelEventAbout(byId.get(eventId)!, as)),
    ];
  }

  /**
   * Evaluates `subset` of the pack's rules over one transition, records each pass, and returns the
   * firings it queues (only while executing). `threaded` threads the held group of an incomplete
   * kernel call, which only the event and schedule rules read.
   */
  function evaluatePasses(
    call: number,
    firstPass: number,
    subset: readonly RuleDefinition[],
    transition: {
      readonly from: bigint;
      readonly to: bigint;
      readonly before: WorldState;
      readonly after: WorldState;
      readonly events: readonly unknown[];
    },
    holdEnd: boolean,
    threaded: boolean,
    endpoint: boolean,
  ): { readonly passes: number; readonly queued: readonly PendingFiring[] } {
    const queued: PendingFiring[] = [];
    // A zero-time transition at the instant firings just ran is what their commands set in
    // motion (a re-dued decision, say): it runs at their depth, not at the step's.
    const level =
      depth === 0 &&
      carried !== undefined &&
      transition.from === carried.at &&
      transition.to === carried.at
        ? carried.depth
        : depth;
    let continuation: unknown;
    for (let pass = firstPass; pass < firstPass + SCENARIO_LIMITS.chunksPerAdvance; pass += 1) {
      const outcome = evaluateRules({
        rules: subset,
        catalog,
        transition,
        cooldowns,
        depth: level,
        holdEnd,
        ...(continuation === undefined ? {} : { continuation }),
        ...(!threaded || heldGroup === undefined ? {} : { heldGroup }),
      });
      const span = {
        call,
        pass,
        from: transition.from,
        to: transition.to,
        ...(executing ? { depth: level } : {}),
        ...(endpoint ? { endpoint: true } : {}),
      };
      if (!outcome.ok) {
        ruleEvaluations.push(
          plain({ ...span, refusal: { code: outcome.error.code, path: outcome.error.path } }),
        );
        return { passes: pass + 1 - firstPass, queued };
      }
      const result = outcome.result;
      ruleEvaluations.push(
        plain({
          ...span,
          complete: result.complete,
          intents: result.intents.length,
          trace: result.trace.length,
        }),
      );
      for (const intent of result.intents) {
        const record = plain({ call, ...unkeyed(intent) });
        ruleIntents.push(record);
        for (const view of views) view.intents.push(omitCall(record));
      }
      let next = 0;
      for (const entry of result.trace) {
        const record = plain({ call, ...unkeyed(entry) });
        ruleTrace.push(record);
        for (const view of views) view.trace.push(omitCall(record));
        // The firings in the evaluator's order: an emitting entry owns the rule's next intents.
        const rule = ruleDefinitions.get(`${entry.ruleId}@${entry.ruleVersion}`);
        if (rule === undefined) throw new Error("a trace entry names no rule of the pack");
        const emitted = entry.outcome === "emitted";
        const reason = SUPPRESSED.get(entry.outcome) ?? null;
        if (!emitted && reason === null) continue;
        const trigger = rule.trigger;
        const held = (heldGroup as { events?: readonly unknown[] } | undefined)?.events ?? [];
        const source =
          trigger.kind === "perception"
            ? ([...held, ...transition.events] as PerceivedRuleEvent[]).find(
                ({ eventId }) => eventId === entry.triggerKey,
              )
            : undefined;
        rule.intents.forEach((declared, index) => {
          const intent = emitted ? result.intents[next++] : undefined;
          if (emitted && intent === undefined) throw new Error("an emitting firing lost an intent");
          if (!executing) return;
          queued.push({
            call,
            depth: level + 1,
            ruleId: entry.ruleId,
            ruleVersion: entry.ruleVersion,
            firedAt: entry.firedAt,
            triggerKey: entry.triggerKey,
            intentKey: intent?.intentKey ?? `${entry.firingKey}/${index}`,
            intent: intent ?? null,
            commandType: declared.commandType,
            commandVersion: declared.commandVersion,
            suppressed: reason,
            ...(trigger.kind === "perception" && source !== undefined
              ? {
                  perceived: {
                    characterId: trigger.characterId,
                    eventId: source.sourceEventId,
                  },
                }
              : {}),
          });
        });
      }
      cooldowns = result.cooldowns;
      if (result.complete) {
        if (threaded) heldGroup = result.heldGroup;
        return { passes: pass + 1 - firstPass, queued };
      }
      continuation = result.continuation;
    }
    throw new Error("rule evaluation did not converge");
  }

  /**
   * Evaluates the pack's rules over one kernel call. With rules executing, event and schedule rules
   * read every call, and threshold and geofence rules, which compare two states, read only the
   * calls that end where a run stops in every advance mode: a command's call, the end of an
   * advance, or the time a rule fires. They compare that state with the state at the last such
   * point, so a live run's extra chunk boundaries never change what they see (issue 525).
   */
  function evaluateTransition(
    call: number,
    before: WorldState,
    after: WorldState,
    committed: readonly (WorldEvent & { readonly eventId: string })[],
    complete: boolean,
  ): void {
    if (rules.length === 0) return;
    const events = withPerceived(before, committed);
    const transition = {
      from: before.simulationTime,
      to: after.simulationTime,
      before,
      after,
      events,
    };
    if (!executing) {
      evaluatePasses(call, 0, rules, transition, !complete, true, false);
      return;
    }
    const flow = rules.filter(isFlowRule);
    const ends = rules.filter((rule) => !isFlowRule(rule));
    const evaluated =
      flow.length === 0
        ? { passes: 0, queued: [] }
        : evaluatePasses(call, 0, flow, transition, !complete, true, false);
    const queued = [...evaluated.queued];
    const to = after.simulationTime;
    const settled =
      complete &&
      (advanceEnd === undefined ||
        to === advanceEnd ||
        queued.some((firing) => firing.suppressed === null && firing.firedAt === to));
    if (settled) {
      if (ends.length > 0) {
        const base = endpointBase;
        queued.push(
          ...evaluatePasses(
            call,
            evaluated.passes,
            ends,
            { from: base.simulationTime, to, before: base, after, events: [] },
            false,
            false,
            true,
          ).queued,
        );
      }
      endpointBase = after;
    }
    // The evaluator's order across both evaluations: time, rule id, version (the sort is stable).
    queued.sort(
      (left, right) =>
        (left.firedAt < right.firedAt ? -1 : left.firedAt > right.firedAt ? 1 : 0) ||
        compareText(left.ruleId, right.ruleId) ||
        left.ruleVersion - right.ruleVersion,
    );
    pending.push(...queued);
  }

  /**
   * A pure look-ahead: runs the advance `command` through the kernel without recording anything and
   * returns the times from now on at which an event or schedule rule emits an intent, ascending. The
   * advance then stops at the first, so each firing runs at its own simulation time, after that
   * time's transitions, whatever the step size (issue 525).
   */
  function firingTimes(command: WorldCommand): bigint[] {
    const flow = rules.filter(isFlowRule);
    const now = state.simulationTime;
    const times = new Set<bigint>();
    // Native runs look ahead on the live world; the advance then adopts or discards what it did.
    // With a driver, the driver runs the acts and owns the state, so the runner has no live world
    // to hand on: every act's state comes from outside the runner's lineage, and looking ahead live
    // would first rebuild every row from that state, costing more than the one decode it saves.
    // The driven look-ahead stays on the plain kernel, which gives the same result.
    const on = driver === undefined ? liveAtState() : undefined;
    let at = { state, schedules, random };
    let ahead = { cooldowns, heldGroup };
    let continuation: unknown;
    lookedAhead = [];
    for (let attempt = 0; attempt < SCENARIO_LIMITS.chunksPerAdvance; attempt += 1) {
      const input = kernelInput(command, continuation, attribution, at);
      const outcome = on !== undefined ? executeLive(input, on) : executeWorldKernel(input);
      lookedAhead.push({ command, continuation, ...at, reads: learnedReads(), outcome });
      if (!outcome.ok) break;
      const result = outcome.result;
      let passContinuation: unknown;
      for (let pass = 0; pass < SCENARIO_LIMITS.chunksPerAdvance; pass += 1) {
        const evaluated = evaluateRules({
          rules: flow,
          catalog,
          transition: {
            from: at.state.simulationTime,
            to: result.state.simulationTime,
            before: at.state,
            after: result.state,
            events: withPerceived(at.state, result.events),
          },
          cooldowns: ahead.cooldowns,
          depth,
          holdEnd: !result.complete,
          ...(passContinuation === undefined ? {} : { continuation: passContinuation }),
          ...(ahead.heldGroup === undefined ? {} : { heldGroup: ahead.heldGroup }),
        });
        if (!evaluated.ok) break;
        for (const entry of evaluated.result.trace)
          if (entry.outcome === "emitted" && entry.firedAt >= now) times.add(entry.firedAt);
        if (evaluated.result.complete) {
          ahead = { cooldowns: evaluated.result.cooldowns, heldGroup: evaluated.result.heldGroup };
          break;
        }
        ahead = { cooldowns: evaluated.result.cooldowns, heldGroup: ahead.heldGroup };
        passContinuation = evaluated.result.continuation;
      }
      // Later firings remain predicted boundaries even when an earlier firing cuts this command.
      if (result.complete || result.continuation === undefined) break;
      at = { state: result.state, schedules: result.schedules, random: result.updatedRandomState };
      continuation = result.continuation;
    }
    return [...times].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }

  function resolvePerception(
    call: number,
    event: {
      readonly type: string;
      readonly eventId: string;
      readonly payload: unknown;
      readonly attribution?: unknown;
    },
    after: WorldState,
  ): void {
    const perception = scenario.perception;
    if (perception === null) return;
    const type = event.type;
    if (!isOneOf(PERCEIVABLE_EVENT_TYPES, type)) return;
    const payload = isRecord(event.payload) ? event.payload : {};
    const entities = after.entities;
    // Who performed the event and what it was done to, from its type's declared roles; a role
    // whose id names no object of the state (a scenario's own attribution) is no one to perceive.
    const role = (name: "actor" | "target"): string | null => {
      const id = worldEventRole(event, name);
      return id !== null && entities.some((entity) => entity.objectId === id) ? id : null;
    };
    const actorId = role("actor");
    const targetId = role("target");
    const spaceOf = (id: string | null): string | null => {
      const entity =
        id === null ? undefined : entities.find((candidate) => candidate.objectId === id);
      return typeof entity?.spaceId === "string" ? entity.spaceId : null;
    };
    const spaceId = spaceOf(actorId) ?? spaceOf(targetId);
    const base = { call, eventId: event.eventId, type };
    if (spaceId === null || (actorId === null && targetId === null)) {
      perceptionRecords.push(plain({ ...base, status: "not-addressable" }));
      return;
    }
    const regionId = payload.regionId;
    const modality = perception.modalities[type] ?? perception.modality;
    const outcome = resolveAudience(
      {
        version: 1,
        type,
        eventId: event.eventId,
        modality,
        sourceRevision: after.revision,
        spaceId,
        actorId,
        targetId,
        regionIds: typeof regionId === "string" ? [regionId] : [],
      },
      perceptionStateAtEvent(after),
      perception.policy,
    );
    if (!outcome.ok) {
      perceptionRecords.push(
        plain({
          ...base,
          status: "refused",
          modality,
          refusal: { code: outcome.error.code, path: outcome.error.path },
        }),
      );
      return;
    }
    const value = outcome.value;
    perceptionRecords.push(
      plain({
        ...base,
        status: "resolved",
        modality,
        spaceId,
        actorId,
        targetId,
        resolverVersion: value.resolverVersion,
        sourceRevision: value.sourceRevision,
        reasons: value.reasons.map((reason) => ({ ...reason, sources: [...reason.sources] })),
        perceptions: value.perceptions.map((entry) => ({ ...entry })),
        clientInterestHash: value.clientInterest.hash,
      }),
    );
  }

  /** What `holderId` makes of who speaks to it, now; undefined when nobody is named. */
  function regardOf(holderId: string, personId: string | undefined): Regard | undefined {
    if (cognitive === null || personId === undefined) return undefined;
    return regardFor({
      holderId,
      personId,
      at: Number(state.simulationTime),
      ...dealEvidence(cognitive),
    });
  }

  function dealEvidence(cognitive: NonNullable<typeof ctx.cognition>) {
    return {
      beliefs: [...latestBeliefs.values()],
      relationships: [...relationshipHistory.values()].flatMap((history) => {
        const latest = history.at(-1);
        return latest === undefined ? [] : [latest.payload];
      }),
      deeds: cognitive.perception.deeds ?? DEFAULT_DEED_POLICY,
      policy: cognitive.relationship,
    };
  }

  /**
   * Settles the declared actors' cognition after one kernel call, before the next: the call's events
   * fold, from the state before it, into perceptions, `direct` episodes and belief revisions under the
   * pack's belief policy, and relationship revisions under its relationship policy, every known edge
   * decaying up to the call's end time (`foldWorldCognition`, pure). The actors' beliefs and episodes
   * become the learned input of the next call; nothing reads relationships.
   */
  function settleCognition(
    call: number,
    commandId: string,
    before: WorldState,
    events: readonly (WorldEvent & { readonly eventId: string })[],
    complete: boolean,
  ): void {
    if (cognitive === null) return;
    const scope = { worldId: state.worldId, timelineId: state.timelineId };
    const relating = cognitive.relationship.relationships;
    if (relating) trimRelationshipHistory(relationshipHistory, Number(before.simulationTime));
    const folded = foldWorldCognition(
      before,
      events.map((event) => ({ eventId: event.eventId, commandId, kernelEvent: event })),
      cognitive.perception,
      { policy: cognitive.belief, scope, history: beliefHistory },
      {
        policy: cognitive.relationship,
        scope,
        history: [...relationshipHistory.values()].flat(),
        decayUntil: Number(state.simulationTime),
        decayCommandId: commandId,
      },
    );
    for (const { draft } of folded.relationships) {
      ctx.opening?.cognitive(call, commandId, draft);
      const record = plain({
        call,
        eventId: draft.eventId,
        payloadHash: draft.payloadHash,
        ...draft.payload,
      });
      relationshipRecords.push(record);
      ctx.onCognitiveRecord?.(name, "relationships", deepFreeze(plain(record)));
      const payload = draft.payload as unknown as RelationshipHistoryRevision["payload"];
      ctx.onRelationshipRevision?.(name, draft.eventId, deepFreeze(plain(payload)));
      const history = relationshipHistory.get(payload.relationshipId) ?? [];
      history.push({ timelineId: scope.timelineId, payload });
      relationshipHistory.set(payload.relationshipId, history);
    }
    let changed = false;
    for (const { draft } of folded.perceptions) {
      ctx.opening?.cognitive(call, commandId, draft);
      maintenance?.observe(draft);
      if (draft.type === "PerceptionRecorded" && recorded.actors.size > 0)
        recorded.perceived(decodePerceptionRecorded(draft.payload));
      if (
        draft.type === "PerceptionRecorded" &&
        draft.payload.sourceEventType === "social.lead-offered"
      ) {
        const observed = decodePerceptionRecorded(draft.payload);
        if (
          observed.detailLevel === "full" &&
          observed.perceived?.actorId &&
          observed.perceived.targetId === draft.actorId
        ) {
          const offered = events.find(
            (event) =>
              event.eventId === observed.sourceEventId && event.type === "social.lead-offered",
          );
          if (offered?.type !== "social.lead-offered")
            throw new Error("witnessed Lead is missing its physical offer");
          witnessedLeads.set(commandId, {
            movementId: offered.payload.movementId,
            guideId: observed.perceived.actorId,
            recipientId: draft.actorId,
            invitationId: commandId,
          });
        }
      }
      if (draft.type === "EpisodeRecorded") {
        const episode = decodeEpisodeRecorded(draft.payload);
        recorded.remembered(episode);
        if (episode.provenance.epistemic === "direct") {
          if (disclosureActors.has(episode.provenance.ownerActorId))
            disclosureEpisodes.set(episode.episodeId, episode);
          for (const question of questions.get(episode.provenance.ownerActorId)?.values() ?? [])
            question.consider(episode);
        }
        if (learningOn(cognitive.belief, episode.provenance.ownerActorId)) {
          episodes.push(episode);
          changed = true;
        }
        recordLearning(
          "episodes",
          episodeRecords,
          plain({ call, eventId: draft.eventId, payloadHash: draft.payloadHash, ...draft.payload }),
        );
      } else if (draft.type === "BeliefRevised") {
        recordLearning(
          "beliefs",
          beliefRecords,
          plain({ call, eventId: draft.eventId, payloadHash: draft.payloadHash, ...draft.payload }),
        );
        changed = true;
      }
    }
    for (const revision of folded.revisions) {
      beliefHistory.push(revision);
      latestBeliefs.set(revision.payload.beliefId, revision.payload);
      recorded.believed(revision.payload);
    }
    recorded.settled();
    const jobs =
      complete && maintenance
        ? maintenance.settle(
            Number(state.simulationTime),
            new Set(
              state.entities
                .filter(
                  (entity) =>
                    entity.spaceId === ctx.pack.spaces[0]?.id &&
                    entity.lifecycle?.status !== "dead",
                )
                .map((entity) => entity.objectId),
            ),
          )
        : [];
    for (const job of jobs) {
      if (job.refusal) {
        recordLearning("consolidations", (consolidationRecords ??= sink()), {
          call,
          actorId: job.actorId,
          consolidationId: job.id,
          simulationTime: Number(state.simulationTime),
          refusal: job.refusal,
        });
        continue;
      }
      let changedAccess = false;
      for (const draft of job.drafts) {
        ctx.opening?.cognitive(call, commandId, draft);
        const record = plain({
          call,
          eventId: draft.eventId,
          payloadHash: draft.payloadHash,
          ...draft.payload,
        });
        if (draft.type === "BeliefRevised") {
          const payload = decodeBeliefRevised(draft.payload);
          beliefHistory.push({ timelineId: scope.timelineId, payload });
          latestBeliefs.set(payload.beliefId, payload);
          recordLearning("beliefs", beliefRecords, record);
          changed = true;
        } else if (draft.type === "EpisodeAccessibilityChanged") {
          if (draft.payload.accessibility === "inaccessible")
            disclosureEpisodes.delete(String(draft.payload.episodeId));
          (accessibilityRecords ??= sink()).push(record);
          ctx.onCognitiveRecord?.(name, "accessibility", deepFreeze(plain(record)));
          changedAccess = true;
        } else {
          recordLearning("consolidations", (consolidationRecords ??= sink()), record);
        }
      }
      if (changedAccess && maintenance) {
        const active = maintenance.accessibleEpisodes(job.actorId);
        for (const q of questions.get(job.actorId)?.values() ?? []) q.replaceEpisodes(active);
        if (learningOn(cognitive.belief, job.actorId)) {
          episodes = episodes
            .filter((episode) => episode.provenance.ownerActorId !== job.actorId)
            .concat(active);
          changed = true;
        }
      }
    }
    if (!changed) return;
    episodes = retainLearnedEpisodes(cognitive.perception.actors, episodes, cognitive.belief);
    learned = worldLearnedCognition(
      cognitive.perception.actors,
      [...latestBeliefs.values()],
      episodes,
      cognitive.belief,
    );
  }

  /**
   * The kernel input for one call from `at` (the state, schedule queue and random state the call
   * starts from). The kernel validates every member of its input; the runner only assembles it.
   * While an advance is cut at firing times, every call reads the learned cognition its chunk
   * started with, as the uncut call would.
   */
  function learnedReads(): LearnedCognition | undefined {
    return heldLearned === null ? learned : heldLearned.value;
  }

  /**
   * The rooms a character may walk between and what goes along, as the world's own commands judge
   * them; no rooms, so that the kernel refuses it, when it may not go. A scenario has no visitors, so
   * nobody holds anything: what goes along is inside whoever goes.
   */
  function goingFrom(state: WorldState, command: WorldCommand, by: AttributionEnvelope) {
    const map = ctx.visitorMap;
    if (map === undefined) return {};
    const { toSpaceId } = command.payload as { readonly toSpaceId?: SpaceId };
    const character = state.entities.find(({ objectId }) => objectId === by.effectiveActorId);
    const along =
      character === undefined || toSpaceId === undefined
        ? []
        : goingAlong(
            { ...map, ...withAmounts(map, ctx.behaviorPack?.policy.amounts, state) },
            { state, possessions: [] },
            character,
            toSpaceId,
          );
    if (along === undefined) return { rooms: [] };
    return {
      rooms: characterRooms(map, map.spaceDefinitions, state),
      ...(along.length > 0 && { along }),
    };
  }

  function kernelInput(
    command: WorldCommand,
    continuation: unknown,
    by: AttributionEnvelope,
    at: {
      readonly state: WorldState;
      readonly schedules: unknown;
      readonly random: NamedRandomState;
    },
  ): WorldKernelInput {
    const { state, schedules, random } = at;
    const authored = authoredCommands.has(command);
    if (authored) by = decodeAttributionEnvelope({ ...by, ...ctx.authoredBranch });
    if (behavior === null) throw new Error("a kernel call needs a behaviour policy");
    const terms =
      behavior.policy.shops?.trustTerms?.length && cognitive
        ? withDealEvidence(behavior.policy, dealEvidence(cognitive))
        : ctx.dealPolicy
          ? withDealEvidence(behavior.policy, {
              policy: ctx.dealPolicy,
              beliefs: [],
              relationships: [],
              deeds: DEFAULT_DEED_POLICY,
            })
          : behavior.policy;
    const reads = learnedReads();
    const invitation = leadInvitation(command.type, command.payload);
    const witnessed = invitation && witnessedLeads.get(invitation.invitationId);
    return {
      partition: {
        schemaVersion: 1,
        partitionId: state.partitionId,
        revision: state.revision,
        state,
      },
      ...(behavior.policy.utility?.work && {
        ...(ctx.visitorMap && {
          search: { map: ctx.visitorMap, perception: cognitive?.perception },
        }),
        ...(cognitive &&
          hasBuyingWork(behavior.policy) && { salePerception: cognitive.perception }),
      }),
      ...(ctx.visitorMap &&
        (ctx.visitorMap.fastenings || state.fastenings?.braces.length) && {
          passages: ctx.visitorMap,
        }),
      input: { kind: "command", command },
      simulationTime: state.simulationTime,
      attribution: by,
      ...(authored
        ? {
            branchAuthoringAuthorized: true,
            branchAuthoringDefinitions: {
              archetypes: pack.definitions.archetypes,
              traits: pack.definitions.traits,
              assets: pack.assets.map((asset) => asset.id),
            } as unknown as AuthoringDefinitions,
          }
        : {}),
      policies: {
        schemaVersion: 1,
        policyVersions: { routine: behavior.policy.version },
        policy: terms,
      },
      pack: {
        schemaVersion: 1,
        packId: pack.id,
        packVersion: pack.version,
        pack:
          terms === behavior.policy
            ? behavior.behaviorPack
            : { ...behavior.behaviorPack, policy: terms },
      },
      randomState: random,
      ids: createDeterministicIdSource({
        commandId: command.commandId,
        eventIndex: 0,
        randomStream: "scenario",
      }),
      schedules,
      ...(continuation === undefined ? {} : { continuation }),
      ...(reads === undefined ? {} : { learnedCognition: reads }),
      ...(witnessed ? { witnessedLead: witnessed } : {}),
      ...(characterCommands.has(command) ? { byCharacter: true } : {}),
      ...(String(command.type) === "character.go" ? goingFrom(state, command, by) : {}),
    } as unknown as WorldKernelInput;
  }

  async function applyCall(
    command: WorldCommand,
    continuation: unknown,
    by: AttributionEnvelope,
  ): Promise<Accepted | Refused | Stored> {
    // Unreachable: a plan without a behaviour policy has no steps.
    if (behavior === null)
      return refuse(
        "MISSING_BEHAVIOR_POLICY",
        "manifest.policies",
        "steps need a behaviour policy",
      );
    const ahead = lookedAhead.shift();
    const reused =
      ahead !== undefined &&
      driver === undefined &&
      by === attribution &&
      ahead.command === command &&
      ahead.continuation === continuation &&
      ahead.state === state &&
      ahead.schedules === schedules &&
      ahead.random === random &&
      ahead.reads === learnedReads()
        ? ahead.outcome
        : undefined;
    let outcome = reused;
    if (outcome === undefined) {
      lookedAhead = [];
      const on = driver === undefined ? liveAtState() : undefined;
      const input = kernelInput(command, continuation, by, { state, schedules, random });
      outcome =
        driver === undefined
          ? executeLive(input, on!)
          : runningFiring === undefined
            ? await driver.call(input)
            : await driver.call(input, { ruleFiringId: runningFiring });
    }
    if (outcome === undefined) return { ok: "stored" };
    if (!outcome.ok)
      return {
        ok: false,
        code: String(outcome.error.code),
        path: String(outcome.error.path),
        check: outcome.error.check === undefined ? undefined : String(outcome.error.check),
      };
    const result = outcome.result;
    // Drivers may aggregate catch-up and client commands; native calls validate each command.
    const causeFailure =
      driver === undefined
        ? undefined
        : checkWorldTransitionInvariants(state, result.state, result.events, behavior.policy);
    if (causeFailure !== undefined)
      refuse("RESOURCE_CAUSE_INVARIANT", String(causeFailure.path), String(causeFailure.check));
    const call = callCount;
    callCount += 1;
    const before = state;
    const beforeItems = scheduleItems(schedules);
    state = result.state;
    schedules = result.schedules;
    random = result.updatedRandomState;

    if (summarised) addResourceQuantityChanges(conservation, result.events);
    for (const event of result.events) {
      if (!summarised) rawEvents.push(event);
      const type = event.type;
      if (event.type === "social.answered") stanceAnswered = event.payload;
      eventCounts.set(type, (eventCounts.get(type) ?? 0) + 1);
      const version = event.schemaVersion;
      const record: Rec = plain({
        call,
        ...event,
        reducer: reducers.has(`${type}@${version}`) ? { type, version } : null,
        ...(runningFiring === undefined ? {} : { ruleFiringId: runningFiring }),
      });
      eventRecords.push(record);
      if (options.captureStepEvents) stepEvents.push(record);
      if (!summarised) continue;
      const subject = subjectOf(event);
      if (subject !== null) subjects.add(subject, type, event.simulationTime);
      ledger.add(event);
      const acting = new Set<string>();
      const effective = (event as { attribution?: { effectiveActorId?: unknown } }).attribution
        ?.effectiveActorId;
      if (typeof effective === "string") acting.add(effective);
      const payload: unknown = event.payload;
      const named = isRecord(payload) ? payload.actorId : undefined;
      if (typeof named === "string") acting.add(named);
      // The world vocabulary's declared performer: a mover, an eater, a conceiving parent. A type
      // whose declared actor is the object moved or given is credited to its attribution alone.
      const declared = MOVED_OBJECT_TYPES.has(type) ? null : worldEventRole(event, "actor");
      if (declared !== null) acting.add(declared);
      for (const actorId of acting) causes.add(actorId, type, event.simulationTime);
      for (const entry of counted) if (eventMatches(entry.assertion, record)) entry.observed += 1;
      for (const view of views) {
        const { eventTypes, ignoreEventTypes } = view.declared;
        if (
          !materialEvent(record) ||
          ignoreEventTypes.includes(type) ||
          (eventTypes.length > 0 && !eventTypes.includes(type))
        )
          continue;
        view.events.push({ type, simulationTime: record.simulationTime, payload: record.payload });
      }
    }
    if (summarised && replayState !== undefined) {
      try {
        replayState = replayWorldEvents(replayState, result.events);
      } catch (error) {
        if (!(error instanceof DomainValidationError)) throw error;
        replayState = undefined;
        replayFailure = "replay-threw";
      }
    }
    for (const mutation of result.scheduleMutations)
      mutationRecords.push(plain({ call, ...mutation }));
    const currentItems = scheduleItems(schedules);
    const afterItems = new Map(currentItems.map((item) => [item.id, item.dueAt]));
    if (summarised) {
      schedulePeak = Math.max(schedulePeak, currentItems.length);
      scheduleDuplicateIds += currentItems.length - afterItems.size;
    }
    for (const item of beforeItems) {
      if (afterItems.get(item.id) === item.dueAt) continue;
      let dispatch: Rec | null = null;
      if (item.kind === "world.decision") {
        try {
          const dispatched = dispatchWorldDecision(
            item.raw as ScheduledItem<WorldScheduledPayload>,
          );
          dispatch = {
            commandId: dispatched.commandId,
            type: dispatched.type,
            schemaVersion: dispatched.schemaVersion,
          };
        } catch (error) {
          // Only the kernel's "cannot be dispatched" RangeError is an undispatchable decision.
          if (!(error instanceof RangeError)) throw error;
          dispatch = null;
        }
        if (dispatch === null && !afterItems.has(item.id)) undispatchedDecisions += 1;
      }
      scheduledInputs.push(
        plain({
          call,
          scheduleId: item.id,
          kind: item.kind,
          dueAt: item.dueAt,
          payload: item.payload,
          disposition: afterItems.has(item.id) ? "rescheduled" : "consumed",
          dispatch,
        }),
      );
    }
    const resolutions = new Map<
      string,
      NonNullable<WorldKernelResult["utilityDecisions"]>[number]
    >();
    for (const resolution of result.utilityDecisions ?? [])
      if (resolution.deferred !== true) resolutions.set(resolution.commandId, resolution);
    for (const original of result.decisionDrafts) {
      let draft: { kind: string; decision: unknown; randomDraws?: unknown } = original;
      const request: unknown = original.decision;
      if (
        resolutions.size > 0 &&
        original.kind === PLANNING_REQUEST_KIND &&
        isRecord(request) &&
        typeof request.commandId === "string"
      ) {
        const resolution = resolutions.get(request.commandId);
        if (resolution !== undefined)
          draft = {
            kind: DECISION_POINT_KIND,
            decision: decisionPointOf(request, resolution),
            randomDraws: [],
          };
      }
      if (diversity !== undefined && draft.kind === "routine" && isRecord(draft.decision)) {
        const decision = draft.decision;
        if (
          typeof decision.objectId === "string" &&
          typeof decision.simulationTime === "bigint" &&
          isRecord(decision.selectedAction) &&
          typeof decision.selectedAction.kind === "string"
        )
          diversity.add({
            objectId: decision.objectId,
            simulationTime: decision.simulationTime,
            selectedAction: { kind: decision.selectedAction.kind },
          });
      }
      const strings = new Set<string>();
      collectStrings(draft.decision, strings);
      const refs = [...strings].filter((text) => scriptedRefs.has(text)).sort(compareText);
      for (const ref of refs) usedScripted.add(ref);
      const record = plain({
        call,
        kind: draft.kind,
        decision: draft.decision,
        randomDraws: draft.randomDraws ?? [],
        scriptedRefs: refs,
      });
      recordLearning("decisions", decisionRecords, record);
      for (const view of views)
        view.decisions.push({ kind: record.kind, decision: record.decision });
    }
    evaluateTransition(call, before, state, result.events, result.complete);
    for (const event of result.events) resolvePerception(call, event, state);
    settleCognition(call, command.commandId, before, result.events, result.complete);
    return {
      ok: true,
      complete: result.complete,
      continuation: result.continuation,
      events: result.events.length,
    };
  }

  /** Chains kernel calls through continuations until the command completes or is refused. */
  async function runChain(
    command: WorldCommand,
    at: string,
    by: AttributionEnvelope = attribution,
  ): Promise<Rec> {
    let continuation: unknown;
    let calls = 0;
    let events = 0;
    for (let attempt = 0; attempt < SCENARIO_LIMITS.chunksPerAdvance; attempt += 1) {
      const step = await applyCall(command, continuation, by);
      for (const open of streams) await open.drain();
      if (step.ok === "stored") return { status: "stored", calls, events };
      if (!step.ok)
        return plain({
          status: "refused",
          code: step.code,
          path: step.path,
          check: step.check,
          calls,
          events,
        });
      calls += 1;
      events += step.events;
      if (step.complete) return { status: "accepted", calls, events };
      if (step.continuation === undefined)
        throw new Error("an incomplete kernel call omitted its continuation");
      continuation = step.continuation;
    }
    return refuse(
      "SCENARIO_BOUND_EXCEEDED",
      at,
      `a step needs more than ${SCENARIO_LIMITS.chunksPerAdvance} kernel chunks; raise maxInputs or maxEvents`,
    );
  }

  /** Runs the queued firings of a command step or an advance part, then carries their depth. */
  async function runCarried(at: string): Promise<void> {
    firedDepth = 0;
    await runFirings(at);
    const deepest = Math.max(firedDepth, carried?.at === state.simulationTime ? carried.depth : 0);
    carried = deepest === 0 ? undefined : { at: state.simulationTime, depth: deepest };
  }

  /**
   * Runs the queued firings in the evaluator's order, each as an ordinary world command at the
   * current simulation time; the firings its own transitions queue (at its depth + 1) run right
   * after it, before the next. Every firing is recorded: `committed`, `refused` with its code, or
   * `suppressed` with its reason. A refused intent is never retried.
   */
  async function runFirings(at: string): Promise<void> {
    if (firingLevel === 0) treeCommands = 0;
    firingLevel += 1;
    try {
      await runQueued(at);
    } finally {
      firingLevel -= 1;
    }
  }

  async function runQueued(at: string): Promise<void> {
    const queue = pending;
    pending = [];
    for (const firing of queue) {
      const firingId = decodeRuleFiringId(
        ruleFiringId({
          worldId: state.worldId,
          timelineId: state.timelineId,
          ruleId: firing.ruleId,
          ruleVersion: firing.ruleVersion,
          triggerKey: firing.triggerKey,
          intentKey: firing.intentKey,
        }),
      );
      const rule = ruleDefinitions.get(`${firing.ruleId}@${firing.ruleVersion}`);
      const base = {
        call: firing.call,
        firingId,
        ruleId: firing.ruleId,
        ruleVersion: firing.ruleVersion,
        depth: firing.depth,
        trigger: {
          kind: rule?.trigger.kind ?? null,
          key: firing.triggerKey,
          firedAt: firing.firedAt,
          ...(firing.perceived === undefined ? {} : { perceived: firing.perceived }),
        },
        intent: {
          intentKey: firing.intentKey,
          commandType: firing.commandType,
          commandVersion: firing.commandVersion,
          ...(firing.intent === null ? {} : { payload: firing.intent.payload }),
        },
      };
      const record = (outcome: Rec): void => {
        const firingRecord = plain({ ...base, ...outcome });
        ruleFirings.push(firingRecord);
        for (const view of views) view.firings.push(firingView(firingRecord));
      };
      // Prune once per simulation time, not per firing: a large tree at one instant stays linear.
      if (ranPrunedAt !== state.simulationTime) {
        for (const [id, time] of ranFirings) if (time < state.simulationTime) ranFirings.delete(id);
        ranPrunedAt = state.simulationTime;
      }
      const intent = firing.intent;
      if (intent === null || firing.suppressed !== null) {
        record({ commandId: null, disposition: "suppressed", reason: firing.suppressed });
        continue;
      }
      if (ranFirings.has(firingId)) {
        record({ commandId: null, disposition: "suppressed", reason: "duplicate" });
        continue;
      }
      // One reaction tree (the firings a step's or part's transitions set off, at every depth) runs
      // at most the evaluator's own RULE_MAX_FIRINGS commands; the rest are suppressed.
      if (treeCommands >= treeBudget) {
        record({ commandId: null, disposition: "suppressed", reason: "budget" });
        continue;
      }
      if (ctx.opening?.omit?.(firing.ruleId)) {
        record({ commandId: null, disposition: "suppressed", reason: "opening-alternative" });
        continue;
      }
      treeCommands += 1;
      ranFirings.set(firingId, state.simulationTime);
      const payload = ruleCommandPayload(intent) as Rec;
      // A character's rule acts as the character, held to what the kernel lets it do.
      const by =
        firing.perceived === undefined
          ? attribution
          : decodeAttributionEnvelope({
              ...attribution,
              effectiveActorId: firing.perceived.characterId,
            });
      const command = makeCommand(idFor(`rule:${firingId}`), intent.commandType, payload, by);
      if (firing.perceived !== undefined) characterCommands.add(command);
      const outer = { depth, runningFiring };
      depth = firing.depth;
      runningFiring = firingId;
      let outcome: Rec;
      try {
        outcome = await runChain(command, at, by);
      } finally {
        depth = outer.depth;
        runningFiring = outer.runningFiring;
      }
      if (outcome.status === "accepted") firedDepth = Math.max(firedDepth, firing.depth);
      record(
        outcome.status === "refused"
          ? {
              commandId: command.commandId,
              disposition: "refused",
              code: outcome.code,
              path: outcome.path,
              check: outcome.check,
            }
          : outcome.status === "stored"
            ? { commandId: command.commandId, disposition: "stored" }
            : {
                commandId: command.commandId,
                disposition: "committed",
                calls: outcome.calls,
                events: outcome.events,
              },
      );
      await runQueued(at);
    }
  }

  const entry = (
    step: ScenarioStep,
    role: string,
    chunk: number,
    command: WorldCommand | null,
    type: string | null,
    version: number | null,
    payload: Rec | null,
    expectedRevision: bigint | null,
    outcome: Rec,
    extra: Rec = {},
  ): void => {
    commandRecords.push(
      plain({
        step: step.key,
        role,
        chunk,
        commandId: command === null ? null : command.commandId,
        type,
        version,
        payload,
        expectedRevision,
        outcome,
        ...extra,
      }),
    );
  };

  async function applyStep(
    step: ScenarioStep,
    index: number,
    at = `${planPath}[${index}]`,
  ): Promise<void> {
    if (step.kind === "sequence") {
      for (const [member, entry] of step.steps.entries())
        await applyStep(entry, index, `${at}.steps[${member}]`);
      return;
    }
    if (step.kind === "batch") {
      for (const [member, command] of step.commands.entries())
        await applyStep(command, index, `${at}.commands[${member}]`);
      return;
    }
    if (step.kind === "ask") {
      const target = state.entities.find((entity) => entity.objectId === step.actor);
      if (target === undefined || target.lifecycle?.status === "dead")
        return refuse(
          "INVALID_STEP",
          `${at}.actor`,
          "an absent or dead actor cannot answer a question",
        );
      const stance =
        target.conversationMode === "canonical"
          ? undefined
          : await answerByStance(step, at, target.conversationMode ?? "cognitive");
      if (stance !== undefined) {
        answers.push(stance);
        questions.get(step.actor)?.delete(step.key);
        return;
      }
      const scripted = scriptedConversationAnswer(target?.scriptedConversationLines, step.question);
      if (scripted !== undefined && target?.conversationMode !== "canonical") {
        const mode = target?.conversationMode ?? "cognitive";
        answers.push(answered(step, () => authoredAnswer(step, scripted, mode), mode));
        return;
      }
      if (target?.conversationMode === "interpreted") {
        const coordinates =
          target.movement?.status === "active"
            ? positionAt(target.movement.segment, state.simulationTime)
            : target.pose.coordinates;
        answers.push({
          mode: "interpreted",
          step: step.key,
          actor: step.actor,
          question: step.question,
          answer: `${target.objectId} is at (${coordinates.join(", ")}) in ${target.pose.frameId} of ${target.spaceId}.`,
          cited: [],
          withheld: [],
        });
        return;
      }
      if (
        target?.conversationMode === "canonical" ||
        !cognitive?.perception.actors.includes(step.actor)
      )
        return refuse(
          "INVALID_STEP",
          `${at}.actor`,
          "a question names a cognitive actor or an interpreted surface in the pack",
        );
      const pending = questions.get(step.actor);
      const question = pending?.get(step.key);
      if (question === undefined) throw new TypeError("the scenario question was not prepared");
      const disclosure = disclosureOf(step.actor);
      answers.push(
        answered(step, () =>
          question.answer(
            latestBeliefs.values(),
            recorded,
            disclosure,
            undefined,
            regardOf(step.actor, step.from),
          ),
        ),
      );
      pending?.delete(step.key);
      return;
    }
    // Every step starts where every advance mode stops, so the endpoint rules' base is the state.
    endpointBase = state;
    // A step's own command is a new cause: it and what it sets off start at depth 0. A command
    // that commits nothing (refused, or a retry that changes nothing) is no cause, so the chain it
    // interrupted keeps its depth (issue 525).
    const interrupted = carried;
    if (step.kind === "command" || step.kind === "retry") carried = undefined;
    const keepDepthUnlessCommitted = (outcome: Rec): Rec => {
      const events = typeof outcome["events"] === "number" ? outcome["events"] : 0;
      if (events === 0) carried = interrupted;
      return outcome;
    };
    if (step.kind === "command") {
      const verdict =
        step.via === undefined
          ? null
          : through(step.via, step.type, step.version, step.payload, at);
      const command = makeCommand(
        idFor(step.key),
        step.type,
        clonePlain(step.payload),
        verdict?.ok === true ? verdict.attribution : attribution,
        step.via === undefined &&
          ctx.authoredBranch !== undefined &&
          isAuthoringCommandType(step.type),
      );
      envelopes.set(step.key, {
        command,
        type: step.type,
        version: step.version,
        payload: step.payload,
        through: verdict,
      });
      const expected = state.revision;
      entry(
        step,
        "command",
        0,
        command,
        step.type,
        step.version,
        step.payload,
        expected,
        keepDepthUnlessCommitted(
          verdict === null
            ? await runChain(command, at)
            : verdict.ok
              ? await runChain(command, at, verdict.attribution)
              : verdict.outcome,
        ),
        verdict?.record,
      );
      await runCarried(at);
    } else if (step.kind === "retry") {
      const original = envelopes.get(step.of);
      if (original === undefined)
        return refuse("INVALID_STEP", `${at}.of`, "retry names no earlier command step");
      const expected = expectedRevisionOf(original.command);
      const verdict = original.through;
      entry(
        step,
        "retry",
        0,
        original.command,
        original.type,
        original.version,
        original.payload,
        expected,
        keepDepthUnlessCommitted(
          verdict === null
            ? await runChain(original.command, at)
            : verdict.ok
              ? await runChain(original.command, at, verdict.attribution)
              : verdict.outcome,
        ),
        { of: step.of, ...verdict?.record },
      );
      await runCarried(at);
    } else if (step.kind === "advance") {
      if (step.to < state.simulationTime)
        refuse(
          "INVALID_STEP",
          `${at}.to`,
          "advance target lies before the current simulation time",
        );
      const targets: bigint[] = [];
      if (step.mode === "fast-forward") targets.push(step.to);
      else {
        const stepMs = step.stepMs;
        if (stepMs === null) throw new TypeError("a decoded live advance always has stepMs");
        for (let time: bigint = state.simulationTime; time < step.to; ) {
          time = time + stepMs < step.to ? time + stepMs : step.to;
          targets.push(time);
          if (targets.length > SCENARIO_LIMITS.chunksPerAdvance)
            refuse(
              "SCENARIO_BOUND_EXCEEDED",
              `${at}.stepMs`,
              `a live advance is at most ${SCENARIO_LIMITS.chunksPerAdvance} chunks`,
            );
        }
        if (targets.length === 0) targets.push(step.to);
      }
      // With event or schedule rules executing, a look-ahead stops the advance at each time a rule
      // emits, so its firing runs there, after that time's transitions, in either advance mode.
      const lookAhead = executing && rules.some(isFlowRule);
      const advanceCommand = (key: string, targetTime: bigint): [WorldCommand, Rec] => {
        const payload: Rec = {
          schemaVersion: 1,
          targetTime,
          maxInputs: step.maxInputs,
          maxEvents: step.maxEvents,
        };
        return [makeCommand(idFor(key), "world.advance", clonePlain(payload)), payload];
      };
      let refused = false;
      for (const [chunk, target] of targets.entries()) {
        let predicted: bigint[] = [];
        // The chunk is recorded once: its own command and target, its parts' calls and events summed.
        const [chunkCommand, chunkPayload] = advanceCommand(`${step.key}:${chunk}`, target);
        let parts = 0;
        let stalled = 0;
        const partCommands: Rec[] = [];
        let calls = 0;
        let events = 0;
        let last: Rec = { status: "accepted" };
        heldLearned = lookAhead ? { value: learned } : null;
        try {
          for (let part = 0; ; part += 1) {
            // Each independently submitted command freezes its own learned inputs, including
            // its continuations. An authored chunk keeps the snapshot taken before this loop.
            if (lookAhead && ctx.advanceReadBoundary === "public-command")
              heldLearned = { value: learned };
            const now = state.simulationTime;
            const horizon = predicted.find((time) => time > now && time < target) ?? target;
            const partCommand = (to: bigint): WorldCommand =>
              part === 0 && to === target
                ? chunkCommand
                : advanceCommand(
                    part === 0 ? `${step.key}:${chunk}` : `${step.key}:${chunk}:${part}`,
                    to,
                  )[0];
            let end = horizon;
            // The look-ahead runs the command this part runs when no firing cuts it short, so the
            // advance reuses the look-ahead's kernel calls in that case.
            let command = partCommand(horizon);
            if (lookAhead) {
              const times = firingTimes(command);
              const first = times.find((time) => time < horizon);
              if (first !== undefined) {
                end = first;
                command = partCommand(end);
              }
              predicted = [
                ...times.filter((time) => time > end),
                ...predicted.filter((time) => time > horizon),
              ];
            }
            advanceEnd = step.to;
            try {
              last = await runChain(command, `${at}.maxInputs`);
            } finally {
              advanceEnd = undefined;
              lookedAhead = [];
            }
            parts += 1;
            if (!summarised) partCommands.push({ commandId: command.commandId, targetTime: end });
            calls += Number(last.calls ?? 0);
            events += Number(last.events ?? 0);
            await runCarried(`${at}.maxInputs`);
            if (last.status === "refused") refused = true;
            if (refused || end === target || (end > now && state.simulationTime <= now)) break;
            stalled = state.simulationTime > now ? 0 : stalled + 1;
            if (stalled >= SCENARIO_LIMITS.chunksPerAdvance)
              refuse(
                "SCENARIO_BOUND_EXCEEDED",
                `${at}.maxInputs`,
                `an advance stopped more than ${SCENARIO_LIMITS.chunksPerAdvance} times without progress`,
              );
          }
        } finally {
          heldLearned = null;
        }
        entry(
          step,
          "advance",
          chunk,
          chunkCommand,
          "world.advance",
          1,
          chunkPayload,
          expectedRevisionOf(chunkCommand),
          last.status === "stored" ? last : { ...last, calls, events },
          {
            mode: step.mode,
            // A summarised run keeps its records bounded: the part count only.
            ...(parts > 1 ? { parts, ...(summarised ? {} : { partCommands }) } : {}),
          },
        );
        if (refused) break;
      }
    } else {
      const hashBefore = stateHashOf(state);
      const randomBefore2 = serializeNamedRandomState(random);
      const snapshot = canonicalBytes({
        kind: "clockgrove.scenario-restart",
        version: 1,
        state,
        ...resumeValues(randomBefore2),
      });
      const decoded = decodeCanonicalBytes(snapshot);
      if (!decoded.ok)
        throw new Error("the restart snapshot did not round-trip through canonical bytes");
      const restored = clonePlain(decoded.value);
      if (
        !isRecord(restored) ||
        !isRecord(restored.state) ||
        typeof restored.randomState !== "string" ||
        !Array.isArray(restored.cooldowns)
      )
        throw new Error("the restart snapshot lost a member");
      // The snapshot is the canonical encoding of the state held just above; `stateIdentical` below records
      // whether the round trip reproduced it.
      state = restored.state as unknown as WorldState;
      schedules = restored.schedules;
      random = restoreNamedRandomState(restored.randomState);
      cooldowns = restored.cooldowns;
      heldGroup = restored.heldGroup === null ? undefined : restored.heldGroup;
      if (executing) {
        if (!Array.isArray(restored.ranFirings))
          throw new Error("the restart snapshot lost a member");
        ranFirings = new Map(restored.ranFirings as [string, bigint][]);
        ranPrunedAt = undefined;
        const kept = restored.carried;
        carried =
          isRecord(kept) && typeof kept.at === "bigint" && typeof kept.depth === "number"
            ? { at: kept.at, depth: kept.depth }
            : undefined;
      }
      await driver?.restart?.();
      // The restored world is opened now, every state check run over the whole of it and its
      // decision queue, before it is reported restored; `WholeWorldRefused` ends the run.
      live = undefined;
      liveAtState();
      const hashAfter = stateHashOf(state);
      entry(step, "restart", 0, null, null, null, null, null, {
        status: "restored",
        byteLength: snapshot.length,
        bytesHash: await sha256(snapshot),
        stateHashBefore: hashBefore,
        stateHashAfter: hashAfter,
        stateIdentical: hashBefore === hashAfter,
        randomStateIdentical: randomBefore2 === serializeNamedRandomState(random),
      });
    }
  }

  function resumeValues(randomState: string) {
    return {
      schedules,
      randomState,
      cooldowns,
      heldGroup: heldGroup ?? null,
      ...(executing ? { ranFirings: [...ranFirings] } : {}),
      ...(executing && carried !== undefined
        ? { carried: { at: carried.at, depth: carried.depth } }
        : {}),
    };
  }

  async function finishRun(): Promise<ScenarioRun> {
    ctx.opening?.resume(resumeValues(serializeNamedRandomState(random)));
    // State hashes cover the physical state only, as the runtime's live state hash does (issue 483).
    const finalStateHash = stateHashOf(state);
    let replayed: WorldState | undefined = replayState;
    if (!summarised) {
      try {
        replayed = replayWorldEvents(seed.state, rawEvents);
      } catch (error) {
        if (!(error instanceof DomainValidationError)) throw error;
        replayed = undefined;
        replayFailure = "replay-threw";
      }
    }
    const replayedHash = replayed === undefined ? null : worldStateFingerprint(replayed);

    // The event stream closes first: its last batch feeds the event blocks.
    const events = await finish(eventRecords);
    const summary = summarised
      ? {
          subjects: subjects.toRecords(),
          causes: causes.toRecords("actorId"),
          resources: ledger.toRecords(),
          conservation: {
            check: `${RESOURCE_CONSERVATION_INVARIANT}@${RESOURCE_CONSERVATION_VERSION}`,
            violation: checkResourceQuantityConservation(seed.state, state, conservation) ?? null,
          },
          schedulePeak,
          scheduleDuplicateIds,
          undispatchedDecisions,
          equivalenceViews: await Promise.all(
            views.map(async (view) => ({
              id: view.declared.id,
              events: await view.events.finish(),
              decisions: await view.decisions.finish(),
              rules: {
                intents: await view.intents.finish(),
                trace: await view.trace.finish(),
                firings: await view.firings.finish(),
                cooldowns,
              },
            })),
          ),
          eventCountAssertions: counted.map((entry) => ({
            id: entry.assertion.id,
            observed: entry.observed,
          })),
          eventBlocks: await eventBlocks!.finish(),
        }
      : null;

    const finalItems = scheduleItems(schedules);
    const nextDueAt = finalItems.reduce<bigint | null>(
      (best, item) => (best === null || item.dueAt < best ? item.dueAt : best),
      null,
    );

    return plain({
      name,
      ...(diversity === undefined ? {} : { routineDiversity: diversity.report() }),
      randomState: { before: randomBefore, after: describeRandom(random) },
      commands: commandRecords,
      scheduledInputs: await finish(scheduledInputs),
      scheduleMutations: await finish(mutationRecords),
      schedule: {
        initial: scheduleInitial,
        remaining: finalItems.map((item) => ({
          scheduleId: item.id,
          kind: item.kind,
          dueAt: item.dueAt,
          payload: item.payload,
        })),
        nextDueAt,
      },
      events,
      decisions: await finish(decisionRecords),
      scriptedInputsUsed: [...usedScripted].sort(compareText),
      rules: {
        evaluated: rules.length > 0,
        rules: rules.map((rule) => ({ id: rule.id, version: rule.version })),
        evaluations: await finish(ruleEvaluations),
        intents: await finish(ruleIntents),
        trace: await finish(ruleTrace),
        ...(executing
          ? { firings: await finish(ruleFirings) }
          : { disposition: "recorded-not-executed" as const }),
        cooldowns,
      },
      perception: await finish(perceptionRecords),
      ...(answers.length === 0 ? {} : { answers }),
      ...(cognitive === null
        ? {}
        : {
            cognition: {
              perceptionPolicy: cognitive.perception.policyVersion,
              beliefPolicy: cognitive.belief.policyVersion,
              learning: cognitive.belief.learning ? "on" : "off",
              relationshipPolicy: cognitive.relationship.policyVersion,
              episodes: await finish(episodeRecords),
              beliefs: await finish(beliefRecords),
              ...(consolidationRecords
                ? { consolidations: await finish(consolidationRecords) }
                : {}),
              ...(accessibilityRecords
                ? { accessibility: await finish(accessibilityRecords) }
                : {}),
              relationships: await finish(relationshipRecords),
            },
          }),
      eventCounts: sortedCounts(eventCounts),
      startStateHash: seed.finalStateHash,
      finalState: state,
      finalStateHash,
      replay: {
        from: "post-seed-state",
        eventCount: summarised
          ? [...eventCounts.values()].reduce((sum, count) => sum + count, 0)
          : rawEvents.length,
        replayedStateHash: replayedHash,
        finalStateHash,
        failure: replayFailure,
        matches: replayedHash !== null && replayedHash === finalStateHash,
      },
      ...(summary === null ? {} : { recording: "summarised" as const, summary }),
    });
  }

  let busy = false;
  let terminal = false;
  let nextIndex = 0;
  const keys = new Set<string>();
  const enter = (): void => {
    if (busy) throw new Error("plan execution is busy");
    if (terminal) throw new Error("plan execution is terminal");
    busy = true;
  };
  return {
    async stanceAnswer(actor, question, from) {
      enter();
      try {
        if (hearSubjects(behavior?.policy.stances, actor, question) === undefined) return undefined;
        talks += 1;
        stepEvents = [];
        const step: AskStep = {
          kind: "ask",
          key: `talk-${talks}`,
          actor,
          question,
          ...(from === undefined ? {} : { from }),
        };
        const answer = await answerByStance(step, `talk[${talks}]`);
        return (
          answer && { text: answer.answer, ...(answer.sources && { sources: answer.sources }) }
        );
      } finally {
        busy = false;
      }
    },
    async scriptedQuestion(actor, text, from, authored) {
      enter();
      try {
        const asked: AskStep = {
          kind: "ask",
          key: "talk",
          actor,
          question: text,
          ...(from === undefined ? {} : { from }),
        };
        if (authored !== undefined) {
          const { answer, sources } = answered(asked, () => authoredAnswer(asked, authored));
          return { text: answer, ...(sources && { sources }) };
        }
        const disclosure = disclosureOf(actor);
        if (
          disclosure?.retrievalScopes !== undefined &&
          !disclosure.retrievalScopes.includes("actor")
        )
          return { text: "I don't know." };
        const question = new MemoryQuestion(
          asked,
          "runtime",
          [...relationshipHistory.values()].flatMap((history) => {
            const latest = history.at(-1);
            return latest === undefined ? [] : [latest.payload];
          }),
        );
        question.replaceEpisodes(
          [...disclosureEpisodes.values()].filter(
            (episode) => episode.provenance.ownerActorId === actor,
          ),
        );
        const { answer, sources } = answered(asked, () =>
          question.answer(
            latestBeliefs.values(),
            recorded,
            disclosure,
            {
              communicationStyle: state.entities.find((entity) => entity.objectId === actor)
                ?.personality?.communicationStyle,
            },
            regardOf(actor, from),
          ),
        );
        return { text: answer, ...(sources && { sources }) };
      } finally {
        busy = false;
      }
    },
    async snapshot() {
      enter();
      try {
        return clonePlain({
          state,
          stateHash: stateHashOf(state),
          events: stepEvents,
        });
      } finally {
        busy = false;
      }
    },
    async step(step) {
      enter();
      try {
        if (behavior === null)
          refuse("MISSING_BEHAVIOR_POLICY", "manifest.policies", "steps need a behaviour policy");
        if (nextIndex >= SCENARIO_LIMITS.steps)
          refuse("SCENARIO_BOUND_EXCEEDED", planPath, "too many steps");
        if (keys.has(step.key))
          refuse("INVALID_STEP", `${planPath}[${nextIndex}].key`, "duplicate step key");
        keys.add(step.key);
        stepEvents = [];
        await applyStep(step, nextIndex++);
      } catch (error) {
        terminal = true;
        throw error;
      } finally {
        busy = false;
      }
    },
    async finish() {
      enter();
      terminal = true;
      try {
        return await finishRun();
      } finally {
        busy = false;
      }
    },
  };
}

/**
 * Drops each edge's revisions the next fold can no longer need: those before the last revision older
 * than `from`, the time the next call starts at. Every evidence and decay revision that call makes
 * is at or after `from`, so that last older revision (or revision 1) is history enough for
 * `reviseRelationship`, which refuses a history that does not reach back before the evidence's time.
 */
function trimRelationshipHistory(
  histories: Map<string, RelationshipHistoryRevision[]>,
  from: number,
): void {
  for (const [relationshipId, history] of histories) {
    const older = history.findLastIndex(({ payload }) => payload.simulationTime < from);
    if (older > 0) histories.set(relationshipId, history.slice(older));
  }
}

/**
 * The episodes that can still reach their owner's learned input: those with an entry among the
 * owner's top `MAX_SCRIPTED_ENTRIES` episode entries (`learnedCognition` without beliefs). An episode
 * entry's value and ref never change and episode entries are never withdrawn, so an episode outside
 * that top can never enter the owner's learned input again, whatever its beliefs later do.
 */
function retainLearnedEpisodes(
  actorIds: readonly string[],
  episodes: readonly EpisodeRecordedPayload[],
  policy: BeliefPolicy,
): EpisodeRecordedPayload[] {
  const kept = new Set<string>();
  for (const actorId of actorIds)
    for (const { ref } of learnedCognition(actorId, [], episodes, policy).entries) {
      const episodeId = ref.slice(LEARNED_REF_PREFIX.length);
      const participant = episodeId.indexOf("#");
      kept.add(participant === -1 ? episodeId : episodeId.slice(0, participant));
    }
  return episodes.filter((episode) => kept.has(episode.episodeId));
}
