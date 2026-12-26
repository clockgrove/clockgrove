import {
  changesWorld,
  decodeCanonicalNode,
  decodeVisitorSound,
  encodeCanonicalNode,
  JournalRouteNotFoundError,
  nextContinuationCommandId,
  type PerceivedCause,
  type PhysicalReplayEvent,
  perceivePage,
  physicalSources,
  plainValue,
  type RuleFiringCommand,
  RuleFiringTakenBackError,
  replayToSequence,
  replayVisitorEvent,
  ruleCommandId,
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_SOUND,
  visitorActsDone,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldCommandResult,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  type CommandId,
  decodeOpaqueId,
  decodeRuleFiringId,
  type RuleFiringEvaluation,
  type RuleFiringValue,
} from "@clockgrove/contracts";
import { replayWorldEvents, type WorldEvent, type WorldState } from "@clockgrove/domain";
import {
  evaluateRules,
  kernelEventAbout,
  namesNobody,
  type PerceivedAs,
  perceivedRuleEvents,
  type RuleHeldGroup,
  type RuleSuppression,
  type RuleTraceEntry,
  type RuleTransitionEvent,
  type RuleValue,
  ruleCommandPayload,
  ruleFiringId,
  type WorldPerceptionPolicy,
  worldRegistryIdentity,
} from "@clockgrove/kernel";
import {
  type PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlRuleFiringStore,
  PostgreSqlRuleReplayReader,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
  type RuleFiringDraft,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";

import { installedPerceptionPolicy } from "./scene-perceptions.js";
import type { RuntimeScope } from "./types.js";

/** Events read per page while gathering the next command's transition (partition replay's page). */
const RULE_PASS_PAGE = 2_000n;
/** Pending firings a pass resumes before it evaluates the next transition. */
const RULE_PASS_PENDING = 64;
/** `evaluateRules` calls one transition may take, each at most `RULE_MAX_FIRINGS` firings. */
const RULE_PASS_CALLS = 64;
const KERNEL_EVENT_TYPES: ReadonlySet<string> = new Set(WORLD_KERNEL_EVENT_TYPES);
/** The trace outcomes recorded as suppressed firings, with their reasons (as the scenario engine). */
const SUPPRESSED: ReadonlyMap<string, string> = new Map([
  ["depth-exceeded", "depth"],
  ["fanout-exceeded", "fanout"],
  ["cooldown", "cooldown"],
  ["disabled", "disabled"],
  ["host-disabled", "host-disabled"],
]);

/** The durable partition cut delivered by a commit or read during paused-clock recovery. */
export interface RulePassTarget {
  readonly scope: WorldPartitionScope;
  readonly partitionSequence: bigint;
}

/** The replayed state at a partition's rule cursor, as a pass that moved the cursor left it. */
export interface RulePassState {
  readonly scope: WorldPartitionScope;
  /** The line of history it is of: an undo leaves the state at the same sequence another. */
  readonly line: string;
  readonly packHash: string;
  readonly coveredSequence: bigint;
  readonly state: WorldState;
  /** The policy its characters perceive by, in a world where one's rule waits on a perception. */
  readonly perception?: WorldPerceptionPolicy;
}

/** What the post-commit pass needs of its owner: submitting a rule command, and test seams. */
export interface RulePassOwner {
  /** Submits a firing's command through the ordinary command path; a retry finds its receipt. */
  submit(scope: RuntimeScope, firing: RuleFiringCommand): Promise<WorldCommandResult>;
  /** Runs after a firing's command is decided and before the firing is settled. */
  beforeSettle?(): Promise<void>;
  /**
   * Kept by the owner between its passes: the state the last pass reached at the cursor it recorded.
   * A pass whose cursor is that sequence starts from it; any other pass replays from the latest
   * snapshot or the birth, and a pass that moved the cursor replaces it.
   */
  readonly reached?: { state?: RulePassState };
}

interface DeclaredRule {
  readonly id: string;
  readonly version: number;
  readonly trigger: { readonly kind: string; readonly quantity?: string };
  readonly intents: readonly { readonly commandType: string; readonly commandVersion: number }[];
}

/** Whether a rule watches who holds a thing or whether it burns: what only a visitor's act changes. */
const watchesThing = ({ trigger }: DeclaredRule) =>
  trigger.kind === "threshold" && trigger.quantity?.startsWith("thing.") === true;

/** `state` with each thing held and burning as it was in `earlier`, before a visitor's act. */
function thingsAsIn(state: WorldState, earlier: WorldState): WorldState {
  const were = new Map(earlier.entities.map((thing) => [thing.objectId, thing]));
  return {
    ...state,
    entities: state.entities.map((entity) => {
      const { heldBy: _held, burning: _lit, ...thing } = entity;
      const { heldBy, burning } = were.get(entity.objectId) ?? entity;
      return { ...thing, ...(heldBy && { heldBy }), ...(burning && { burning }) };
    }),
  };
}

interface HeldTransition {
  readonly group: RuleHeldGroup;
  readonly nextCommandId: CommandId;
  /** Causal depth of the command that opened the continuation. */
  readonly depth: number;
  /** First event in the most recent nonempty chunk, scoped to this partition. */
  readonly cutoffPartitionSequence?: bigint;
  /** The first chunk pins authored rules across a continued transition. */
  readonly ruleCutoffPartitionSequence?: bigint;
  /** Operational cutoff in previously stored continuations. */
  readonly journalPosition?: bigint;
}

interface CarriedRuleDepth {
  readonly at: bigint;
  readonly depth: number;
}

type SourcedRuleEvent = RuleTransitionEvent & {
  readonly eventId: string;
  readonly triggerCommandId: CommandId;
  readonly journalEventId: string;
};

function causeOf({ characterId, eventId }: Readonly<Record<string, unknown>>): PerceivedCause {
  return {
    characterId: decodeOpaqueId(characterId, "ObjectId"),
    eventId: decodeOpaqueId(eventId, "EventId"),
  };
}

/** What a visitor's act was about: who did it when asked, the things used, and whoever spoke or was spoken to. */
const VISITOR_ABOUT = [
  "asked",
  "targetId",
  "toolId",
  "objectId",
  "speakerActorId",
  "recipientActorId",
];

/**
 * What the world's characters perceived of a command, as their rules read it. They are the
 * perceptions the cognition pass records, worked out again from the journal, so neither pass waits on
 * the other. `after` bounds their times when the command also moved the world.
 */
function perceivedEvents(
  before: WorldState,
  command: readonly PhysicalReplayEvent[],
  policy: WorldPerceptionPolicy,
  after: WorldState | undefined,
): SourcedRuleEvent[] {
  const sources = new Map(command.map((event) => [event.eventId as string, event]));
  const drafts = perceivePage(before, physicalSources(command), policy, {
    seekingFood: false,
  }).perceptions.map(({ draft }) => draft);
  const about = (eventId: string, as: PerceivedAs): readonly string[] => {
    const source = sources.get(eventId);
    const payload = (source?.payload ?? {}) as Readonly<Record<string, unknown>>;
    if (source !== undefined && KERNEL_EVENT_TYPES.has(source.type))
      return kernelEventAbout(
        plainValue(decodeCanonicalNode(payload.kernelEvent as never)) as never,
        as,
      );
    // What a sound was made at is known only to whoever saw it made.
    if (source?.type === VISITOR_SOUND) {
      const { at, saw } = decodeVisitorSound(source);
      if (at === undefined || !saw.includes(as.characterId)) return [];
      return at.kind === "character" ? [at.characterId] : at.kind === "thing" ? [at.objectId] : [];
    }
    const done = visitorActsDone(payload);
    // The sound of a deed tells what was done, never to what, with what or by whom.
    if (done.length > 0 && namesNobody(as.sense) && payload.asked !== as.characterId) return [];
    return [
      ...VISITOR_ABOUT.flatMap((key) => {
        const id = payload[key];
        return typeof id === "string" ? [id] : [];
      }),
      // Whoever sees one knows each thing it was done to, and whose that was or is now.
      ...done.flatMap(({ about }) => about),
    ];
  };
  const acts = (eventId: string) => {
    const source = sources.get(eventId);
    return source === undefined || KERNEL_EVENT_TYPES.has(source.type)
      ? []
      : visitorActsDone(source.payload ?? {});
  };
  return perceivedRuleEvents(drafts, about, acts).map((event) => {
    const source = sources.get(event.sourceEventId)!;
    // A visitor acts at its own earned time, which the world's clock may trail.
    const at = BigInt(source.simulationTime ?? event.simulationTime);
    return {
      ...event,
      simulationTime: after !== undefined && at > after.simulationTime ? after.simulationTime : at,
      triggerCommandId: source.commandId!,
      journalEventId: source.eventId,
    };
  });
}

/**
 * The post-commit rule pass (issue 526), run as the world's system principal outside the command's
 * transaction, after `recordCommittedPerceptions`'s pattern. It first resumes the partition's pending
 * firings: each resubmits its command under the request ID its firing ID derives, which finds the
 * first attempt's receipt, and is settled from it. It then evaluates the pack's rules over the next
 * committed command after its cursor, one command per pass: it records every firing (emitting, or
 * suppressed by a control, depth, fanout or cooldown) and moves the cursor in one transaction, then submits each
 * emitting firing's command in order and settles the firing. A pass that fails leaves the cursor or the
 * pending firings for the next pass. It resolves `continue: true` after a full pending page or while
 * the cursor trails the delivered command's events after a pass that moved it.
 */
export async function recordCommittedRuleFirings(
  client: PostgreSqlClient,
  artifacts: PostgreSqlArtifactStore,
  target: RulePassTarget,
  owner: RulePassOwner,
  hostEnabled = true,
): Promise<{ readonly continue: boolean }> {
  const { tenantId, worldId, timelineId, partitionId } = target.scope;
  const scope = { tenantId, worldId, timelineId, partitionId };
  const to = target.partitionSequence;
  const authorization = {
    tenantId,
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const store = new PostgreSqlRuleFiringStore(client);
  const reached = (sequence: bigint, packHash: string | undefined) => {
    const kept = owner.reached?.state;
    return kept !== undefined &&
      kept.coveredSequence === sequence &&
      kept.packHash === packHash &&
      kept.line === line &&
      kept.scope.tenantId === tenantId &&
      kept.scope.worldId === worldId &&
      kept.scope.timelineId === timelineId &&
      kept.scope.partitionId === partitionId
      ? kept
      : undefined;
  };
  const reach = (state: Omit<RulePassState, "scope" | "line" | "coveredSequence">) => {
    if (owner.reached !== undefined)
      owner.reached.state = { ...state, scope, line, coveredSequence: through };
  };

  let space: RuntimeScope | undefined;
  /** Runs a firing's command and settles it; what the pass answers when it can't go on from there. */
  const run = async (firing: RuleFiringCommand) => {
    if (space === undefined) {
      const spaceId = await store.spaceOf(authorization, scope);
      if (spaceId === undefined) throw new Error("the rule pass's partition has no space");
      space = { tenantId, worldId, timelineId, spaceId: decodeOpaqueId(spaceId, "SpaceId") };
    }
    try {
      const decided = await owner.submit(space, firing);
      return await settle(firing.firingId, decided.outcome === "rejected", decided.value);
    } catch (error) {
      // The undo's own commit brings the next pass, which starts from the world gone back to.
      if (error instanceof RuleFiringTakenBackError) return { continue: false };
      throw error;
    }
  };
  /**
   * A firing no longer pending was settled by another pass, or an undo took its command back and it
   * waits again under another ID. The pass starts over, so that what waits runs in its order.
   */
  const settle = async (firingId: string, rejected: boolean, value: unknown) => {
    await owner.beforeSettle?.();
    const stored = value as {
      readonly refusal?: { readonly code?: unknown };
      readonly reasonCode?: unknown;
    } | null;
    const reason = String(stored?.refusal?.code ?? stored?.reasonCode ?? "refused");
    const settled = await store.settle(
      authorization,
      tenantId,
      firingId,
      rejected ? "refused" : "committed",
      rejected ? reason : null,
    );
    return settled ? undefined : { continue: true };
  };
  // A pending firing's command may have been decided before its pass stopped: its receipt, found by
  // the request ID the firing ID derives, settles it without a second submission.
  const pendingPage = hostEnabled
    ? await store.pending(authorization, scope, RULE_PASS_PENDING)
    : [];
  for (const pending of pendingPage) {
    const receipt = await store.receipt(authorization, tenantId, pending.commandId);
    if (receipt !== undefined) {
      const over = await settle(pending.firingId, receipt.status === "rejected", receipt.result);
      if (over) return over;
      continue;
    }
    const intent = pending.intent as { commandType: string; command: unknown };
    const over = await run({
      firingId: decodeRuleFiringId(pending.firingId),
      triggerCommandId: decodeOpaqueId(pending.triggerCommandId, "CommandId"),
      commandType: intent.commandType,
      payload: plainValue(decodeCanonicalNode(intent.command as never)) as Record<string, unknown>,
      ...(pending.trigger.perceived !== undefined && {
        perceived: causeOf(pending.trigger.perceived as Record<string, unknown>),
      }),
    });
    if (over) return over;
  }
  if (pendingPage.length === RULE_PASS_PENDING) return { continue: true };

  // Before anything the pass goes by is read: what it then records holds only while the world is on this line.
  const { line, cursor: stored } = await store.start(authorization, scope);
  const { branch, authored: hasAuthoredRules } = await new PostgreSqlBranchTimelines(client, {
    artifacts,
    decodeResource,
  }).ruleSources(authorization, scope);
  const cursor = stored ?? branch?.cursor ?? { coveredSequence: 0n, carry: {} };
  const { carry, coveredSequence: covered } = cursor;
  const kept =
    carry.held === undefined
      ? undefined
      : (plainValue(decodeCanonicalNode(carry.held as never)) as HeldTransition);
  const nextReceipt = kept && (await store.chunkReceipt(authorization, scope, kept.nextCommandId));
  // An undo may have brought the chunk back to run again, under an ID of its line.
  const held = kept && nextReceipt ? { ...kept, nextCommandId: nextReceipt.commandId } : kept;
  const nextValue =
    nextReceipt?.status === "committed"
      ? (nextReceipt.result as { readonly complete?: boolean; readonly eventCount?: number })
      : undefined;
  // Empty chunks are represented only by their receipts. Read them in order before advancing
  // past the held group, even when a later command has already delivered its events.
  const emptyChunk = nextValue?.eventCount === 0 ? held : undefined;
  if (covered >= to && emptyChunk === undefined) return { continue: false };

  // The installed pack's rules (its content hash is the replay's); a pack without rules has no rows.
  const installedOf = (kind: "rules" | "policies") =>
    new PostgreSqlWorldOwnerReader(client)
      .installedResources(authorization, { tenantId, worldId, timelineId } as never, kind)
      .catch((error: unknown) => {
        if (error instanceof JournalRouteNotFoundError) return undefined;
        throw error;
      });
  const installed = await installedOf("rules");
  const packRules = (installed?.resources ?? []).map((resource) =>
    decodeResource(resource.content, resource.path),
  ) as DeclaredRule[];
  const answersPerception = ({ trigger }: DeclaredRule) => trigger.kind === "perception";
  // Whether a character's rules may wait on what it perceives: only then are perceptions worked out
  // here, and the words of a room read, for whoever may answer them.
  const answers = hasAuthoredRules || packRules.some(answersPerception);

  // The next command's events: the run of events after the cursor that share its command ID.
  const events = new PostgreSqlRuleReplayReader(
    client,
    authorization,
    scope.worldId,
    answers ? "perceptions" : "rules",
  );
  const partition = { tenantId, timelineId, partitionId };
  const command: PhysicalReplayEvent[] = [];
  for (let from = covered + 1n; emptyChunk === undefined && from <= to; from += RULE_PASS_PAGE) {
    const end = from + RULE_PASS_PAGE - 1n < to ? from + RULE_PASS_PAGE - 1n : to;
    const page = await events.readPartition(partition, { from, to: end });
    const first = command[0] ?? page[0];
    const run = page.findIndex((event) => event.commandId !== first?.commandId);
    command.push(...(run === -1 ? page : page.slice(0, run)));
    // An empty page is a range that an undo took back: the next command is past it.
    if (run !== -1) break;
  }
  const head = command[0];
  const commandId = emptyChunk?.nextCommandId ?? head?.commandId;
  const through = command.at(-1)?.partitionSequence ?? (emptyChunk ? covered : to);
  if (commandId === undefined) {
    if (through === covered) return { continue: false };
    const moved = await store.record(authorization, scope, line, cursor, through, carry, []);
    return { continue: moved === "recorded" && through < to };
  }
  const kernelEvents = command
    .filter((event) => event.payload !== undefined && KERNEL_EVENT_TYPES.has(event.type))
    .map((source) => ({
      source,
      event: plainValue(
        decodeCanonicalNode((source.payload as { kernelEvent: never }).kernelEvent),
      ) as WorldEvent & { readonly eventId: string },
    }));
  // What a visitor's act changed, in order. The world events it caused, such as a death or an exchange,
  // follow in the same command, and what the act did to the world's games follows them all.
  const visitorChanges = command.filter(
    (event) => event.payload !== undefined && changesWorld(event.type),
  );
  // A rule may watch who holds a thing or whether it burns, so an act that may have changed either is
  // evaluated where one does.
  const handled = visitorChanges.some(
    ({ type }) => type === VISITOR_MOBILITY || type === VISITOR_SENSE,
  );
  const physical = command.findIndex(({ type }) => KERNEL_EVENT_TYPES.has(type));
  const replayVisitors = (state: WorldState, events: readonly PhysicalReplayEvent[]) =>
    events
      .filter((event) => event.payload !== undefined && changesWorld(event.type))
      .reduce(replayVisitorEvent, state);
  const visiting = physical < 0;
  const afterVisitor = (state: WorldState) =>
    replayVisitors(state, visiting ? command : command.slice(0, physical));
  const afterCommand = (state: WorldState): WorldState =>
    replayVisitors(
      replayWorldEvents(afterVisitor(state), kernelEvents.map(({ event }) => event) as never),
      visiting ? [] : command.slice(physical),
    );
  // Rules read the acts of visitors only as what a character perceived of them, or by what became of a thing.
  const passOver = async (
    kept: Pick<RulePassState, "packHash" | "state" | "perception"> | undefined = reached(
      covered,
      owner.reached?.state?.packHash,
    ),
  ) => {
    const moved = await store.record(authorization, scope, line, cursor, through, carry, []);
    if (moved === "recorded" && kept) reach({ ...kept, state: afterCommand(kept.state) });
    return { continue: moved === "recorded" && through < to };
  };
  const evaluable = answers || (handled && packRules.some(watchesThing));
  if (visiting && visitorChanges.length > 0 && (held !== undefined || !evaluable))
    return passOver();
  if (held !== undefined && commandId !== held.nextCommandId) {
    if (command.some((event) => KERNEL_EVENT_TYPES.has(event.type)))
      throw new Error("a held rule group must be resumed by its continuation");
    return passOver();
  }

  const cutoffPartitionSequence = head?.partitionSequence ?? held?.cutoffPartitionSequence;
  const journalPosition = head === undefined ? held?.journalPosition : undefined;
  const ruleCutoff =
    held?.ruleCutoffPartitionSequence ??
    held?.cutoffPartitionSequence ??
    cutoffPartitionSequence ??
    covered;
  const inherited =
    hasAuthoredRules && branch
      ? await store.authoredRulesAtCut(
          authorization,
          { ...scope, timelineId: branch.parentCut.timelineId },
          branch.parentCut.heads,
        )
      : [];
  const authored = hasAuthoredRules
    ? await store.authoredRulesBefore(authorization, scope, journalPosition, ruleCutoff)
    : [];
  const effective = new Map(
    [...inherited, ...authored].map((change) => [change.ruleId, change.rule]),
  );
  const rules = [
    ...packRules.filter((rule) => !effective.has(rule.id)),
    ...Array.from(effective.values()).flatMap((rule) => (rule ? [rule] : [])),
  ];
  const watched = handled && rules.some(watchesThing);
  const packHash = installed?.contentHash ?? branch?.packHash;
  const policies =
    rules.some(answersPerception) && reached(covered, packHash)?.perception === undefined
      ? await installedOf("policies")
      : undefined;
  const perception = rules.some(answersPerception)
    ? (reached(covered, packHash)?.perception ?? (policies && installedPerceptionPolicy(policies)))
    : undefined;
  if (
    packHash === undefined ||
    rules.length === 0 ||
    (kernelEvents.length === 0 && held === undefined && perception === undefined && !watched)
  )
    return passOver();

  // The state at the cursor: where the owner's last pass left it, or else replayed.
  const atCursor =
    reached(covered, packHash) ??
    (branch
      ? await branch.replay(covered, packHash)
      : await replayToSequence(authorization, scope, covered, packHash, {
          events,
          snapshots: new PostgreSqlSnapshotStore(client),
          artifacts,
          birth: new PostgreSqlWorldProvisioningStore(client),
          decodeResource,
        }));
  // The world's own events of a visitor's act follow what the visitor did.
  const before = visiting ? atCursor.state : afterVisitor(atCursor.state);
  const after = afterCommand(atCursor.state);
  const perceived =
    perception === undefined
      ? []
      : perceivedEvents(atCursor.state, command, perception, visiting ? undefined : after);
  if (visiting && held === undefined && perceived.length === 0 && !watched)
    return passOver({ packHash, state: atCursor.state, ...(perception && { perception }) });
  const ruleEvents: readonly SourcedRuleEvent[] = [
    ...kernelEvents.map(({ source, event }) => ({
      ...event,
      payload: { ...event.payload },
      triggerCommandId: source.commandId!,
      journalEventId: source.eventId,
    })),
    ...perceived,
  ];
  // A visitor's act leaves the world's own clock alone, so nothing fires at its time but a perception, or a
  // threshold on who holds a thing or whether it burns.
  const acted = visiting && held === undefined;
  const evaluated = acted
    ? rules.filter((rule) => answersPerception(rule) || (watched && watchesThing(rule)))
    : rules;
  // Scheduled work can inherit depth at the time a rule made it due. Later groups in the same
  // advance have only the command's own causal depth.
  const from = before.simulationTime;
  const toTime: bigint = acted
    ? perceived.reduce<bigint>(
        (at, { simulationTime }) => (simulationTime > at ? simulationTime : at),
        from,
      )
    : after.simulationTime;
  const cause = head?.ruleFiringId;
  const carried =
    carry.depth === undefined
      ? undefined
      : (plainValue(decodeCanonicalNode(carry.depth as never)) as CarriedRuleDepth);
  const atCarriedTime = carried?.at === from;
  const receipt: Awaited<ReturnType<typeof store.receipt>> =
    held === undefined
      ? await store.receipt(
          authorization,
          tenantId,
          commandId,
          atCarriedTime && cause === undefined,
        )
      : nextReceipt;
  const firingDepth =
    cause === undefined ? undefined : await store.depth(authorization, tenantId, cause);
  const depth = held?.depth ?? firingDepth ?? 0;
  const carriedDepth =
    atCarriedTime && (depth > 0 || held !== undefined || receipt?.type === "world.advance")
      ? carried.depth
      : 0;
  const startDepth = depth === 0 ? carriedDepth : depth;
  const deepest = Math.max(depth, toTime === from ? carriedDepth : 0);
  const receiptValue = receipt?.result as { readonly complete?: boolean } | undefined;
  const holdEnd = receiptValue?.complete === false;
  const byKernelId = new Map(
    [...((held?.group.events ?? []) as readonly SourcedRuleEvent[]), ...ruleEvents].map((event) => [
      event.eventId,
      event,
    ]),
  );
  const catalog = worldRegistryIdentity().commands.map(([type, version]) => ({ type, version }));
  const declared = new Map(rules.map((rule) => [`${rule.id}@${rule.version}`, rule]));
  const localControls = hostEnabled
    ? await store.controlsAt(
        authorization,
        scope,
        rules.map((rule) => rule.id),
        journalPosition,
        cutoffPartitionSequence ?? covered,
      )
    : [];
  const changed = new Set(localControls.map((setting) => setting.ruleId));
  const controls = [
    ...(branch?.controls ?? []).filter((setting) => !changed.has(setting.ruleId)),
    ...localControls,
  ];
  const evaluatedIds = new Set(evaluated.map(({ id }) => id));
  const disabledRuleIds = controls.flatMap(({ ruleId, enabled }) =>
    enabled || ruleId === null || !evaluatedIds.has(ruleId) ? [] : [ruleId],
  );
  let suppression: RuleSuppression | undefined;
  if (!hostEnabled) suppression = { reason: "host-disabled" };
  else if (controls.some(({ ruleId, enabled }) => ruleId === null && !enabled))
    suppression = { reason: "disabled" };
  else if (disabledRuleIds.length > 0)
    suppression = { reason: "disabled", ruleIds: disabledRuleIds };
  let cooldowns: unknown =
    carry.cooldowns === undefined ? [] : plainValue(decodeCanonicalNode(carry.cooldowns as never));
  let continuation: unknown;
  let heldGroup: RuleHeldGroup | undefined;
  const firings: RuleFiringDraft[] = [];
  const emitting: RuleFiringCommand[] = [];
  for (let call = 0; ; call += 1) {
    if (call === RULE_PASS_CALLS) throw new Error("rule evaluation did not converge");
    const evaluationInput = {
      rules: evaluated,
      catalog,
      transition: {
        from,
        to: toTime,
        // What the visitor did to a thing is still to be seen, also beside the world's own events.
        before: watched && !visiting ? thingsAsIn(before, atCursor.state) : before,
        after,
        events: ruleEvents,
      },
      cooldowns: cooldowns as never,
      depth,
      startDepth,
      holdEnd,
      ...(suppression === undefined ? {} : { suppression }),
      ...(held === undefined ? {} : { heldGroup: held.group }),
      ...(continuation === undefined ? {} : { continuation }),
    };
    const outcome = evaluateRules(evaluationInput, { captureEvidence: true });
    // The pack's rules were validated at install; a refusal here is a defect, so the pass fails.
    if (!outcome.ok)
      throw new Error(`rule evaluation refused at ${outcome.error.path}: ${outcome.error.code}`);
    const result = outcome.result;
    let next = 0;
    for (const entry of result.trace) {
      const rule = declared.get(`${entry.ruleId}@${entry.ruleVersion}`);
      if (rule === undefined) throw new Error("a trace entry names no installed rule");
      const emitted = entry.outcome === "emitted";
      const reason = SUPPRESSED.get(entry.outcome);
      // Acts of visitors can share one world time, so what became of a thing is keyed by its act too.
      const triggerKey =
        handled && watchesThing(rule) ? `${entry.triggerKey}/${commandId}` : entry.triggerKey;
      if (!emitted && reason === undefined) continue;
      rule.intents.forEach((intentDeclared, index) => {
        const intent = emitted ? result.intents[next++] : undefined;
        if (emitted && intent === undefined) throw new Error("an emitting firing lost an intent");
        const intentKey = intent?.intentKey ?? `${entry.firingKey}/${index}`;
        const firingId = decodeRuleFiringId(
          ruleFiringId({
            worldId,
            timelineId: line,
            ruleId: entry.ruleId,
            ruleVersion: entry.ruleVersion,
            triggerKey,
            intentKey,
          }),
        );
        const payload = intent === undefined ? undefined : ruleCommandPayload(intent);
        const triggerEvent =
          rule.trigger.kind === "event" || rule.trigger.kind === "perception"
            ? byKernelId.get(entry.triggerKey)
            : undefined;
        const perceivedCause =
          rule.trigger.kind === "perception" && triggerEvent !== undefined
            ? causeOf({
                characterId: triggerEvent.payload.characterId,
                eventId: triggerEvent.journalEventId,
              })
            : undefined;
        const triggerCommandId = triggerEvent?.triggerCommandId ?? commandId;
        firings.push({
          firingId,
          ruleId: entry.ruleId,
          ruleVersion: entry.ruleVersion,
          triggerCommandId,
          simulationTime: entry.firedAt,
          depth: (entry.firedAt === from ? startDepth : depth) + 1,
          trigger: {
            kind: rule.trigger.kind,
            key: triggerKey,
            firedAt: `${entry.firedAt}`,
            ...(perceivedCause && { perceived: { ...perceivedCause } }),
          },
          evidence: {
            firingKey: entry.firingKey,
            outcome: entry.outcome,
            eventIds: triggerEvent === undefined ? [] : [triggerEvent.journalEventId],
            // JSON text preserves DSL strings with escapes PostgreSQL JSONB cannot represent.
            evaluation: JSON.stringify(firingEvaluation(entry)),
          },
          intent: {
            intentKey,
            commandType: intentDeclared.commandType,
            commandVersion: intentDeclared.commandVersion,
            ...(payload === undefined ? {} : { command: encodeCanonicalNode(payload) }),
          },
          commandId: payload === undefined ? null : ruleCommandId(firingId),
          disposition: payload === undefined ? "suppressed" : "pending",
          reason: reason ?? null,
        });
        if (payload !== undefined)
          emitting.push({
            firingId,
            triggerCommandId,
            commandType: intentDeclared.commandType,
            payload,
            ...(perceivedCause && { perceived: perceivedCause }),
          });
      });
    }
    cooldowns = result.cooldowns;
    if (result.complete) {
      heldGroup = result.heldGroup;
      break;
    }
    continuation = result.continuation;
  }
  const recorded = await store.record(
    authorization,
    scope,
    line,
    cursor,
    through,
    {
      cooldowns: encodeCanonicalNode(cooldowns),
      // A visitor's act runs no work of the world's, so what a rule made due keeps its depth.
      ...(deepest === 0
        ? acted && carry.depth !== undefined
          ? { depth: carry.depth }
          : {}
        : {
            depth: encodeCanonicalNode({ at: toTime, depth: deepest }),
          }),
      ...(heldGroup === undefined
        ? {}
        : {
            held: encodeCanonicalNode({
              group: heldGroup,
              nextCommandId: nextContinuationCommandId(commandId),
              depth,
              ...(cutoffPartitionSequence === undefined ? {} : { cutoffPartitionSequence }),
              ruleCutoffPartitionSequence: ruleCutoff,
              ...(journalPosition === undefined ? {} : { journalPosition }),
            }),
          }),
    },
    firings,
  );
  if (recorded === "moved") return { continue: false };
  reach({ packHash, state: after, ...(perception && { perception }) });
  for (const firing of emitting) {
    const over = await run(firing);
    if (over) return over;
  }
  return { continue: through < to || heldGroup !== undefined };
}

function firingValue(value: RuleValue): RuleFiringValue {
  if (typeof value === "bigint") return { type: "integer", value: value.toString() };
  if (typeof value === "string") return { type: "string", value };
  return { type: "boolean", value };
}

function firingEvaluation(entry: RuleTraceEntry): RuleFiringEvaluation {
  const decision = entry.decision;
  if (decision === undefined) throw new Error("a firing is missing its original evaluation");
  const { bindings, condition, budget } = decision;
  return {
    bindings: bindings?.map(({ name, value }) => ({ name, value: firingValue(value) })) ?? null,
    condition: condition?.map(({ path, value }) => ({ path, value: firingValue(value) })) ?? null,
    budget: {
      ...budget,
      cooldownMs: budget.cooldownMs.toString(),
      lastFiredAt: budget.lastFiredAt?.toString() ?? null,
    },
  };
}
