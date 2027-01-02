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
  type RuleCooldownEntry,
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
import { decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import { WORLD_KERNEL_EVENT_TYPES } from "./event-registry.js";
import type { PhysicalReplayEvent } from "./partition-replay.js";
import { plainValue } from "./partition-state.js";
import { visitorActsDone } from "./visitor/deeds.js";
import { VISITOR_MOBILITY, VISITOR_SENSE } from "./visitor/events.js";
import { decodeVisitorSound, VISITOR_SOUND } from "./visitor/families.list.js";
import { changesWorld, replayVisitorEvent } from "./visitor/registered.js";
import {
  type PerceivedCause,
  type RuleFiringCommand,
  ruleCommandId,
} from "./world-command/trusted.js";
import { perceivePage, physicalSources } from "./world-perception.js";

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

export interface DeclaredRule {
  readonly id: string;
  readonly version: number;
  readonly trigger: { readonly kind: string; readonly quantity?: string };
  readonly intents: readonly { readonly commandType: string; readonly commandVersion: number }[];
}

/** Whether a rule watches who holds a thing or whether it burns: what only a visitor's act changes. */
export const watchesThing = ({ trigger }: DeclaredRule) =>
  trigger.kind === "threshold" && trigger.quantity?.startsWith("thing.") === true;

/** `state` with each thing held and burning as it was in `earlier`, before a visitor's act. */
function thingsAsIn(state: WorldState, earlier: WorldState): WorldState {
  const were = new Map(earlier.entities.map((thing) => [thing.objectId, thing]));
  return {
    ...state,
    entities: state.entities.map((entity) => {
      const { heldBy: _held, burning: _lit, light: _light, ...thing } = entity;
      const { heldBy, burning, light } = were.get(entity.objectId) ?? entity;
      return {
        ...thing,
        ...(heldBy && { heldBy }),
        ...(burning && { burning }),
        ...(light && { light }),
      };
    }),
  };
}

type SourcedRuleEvent = RuleTransitionEvent & {
  readonly eventId: string;
  readonly triggerCommandId: CommandId;
  readonly journalEventId: string;
};

export function perceivedRuleCause({
  characterId,
  eventId,
}: Readonly<Record<string, unknown>>): PerceivedCause {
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
  // Remembering one's own reply is not a new cue to answer it again.
  return perceivedRuleEvents(drafts, about, acts)
    .filter(
      ({ payload, sourceEventId }) =>
        payload.eventType !== "VisitorSpeech" ||
        (sources.get(sourceEventId)?.payload as { speakerActorId?: string })?.speakerActorId !==
          payload.characterId,
    )
    .map((event) => {
      const source = sources.get(event.sourceEventId)!;
      // A visitor acts at its own earned time, which the world's clock may trail.
      const at = BigInt(source.simulationTime ?? event.simulationTime);
      return {
        ...event,
        simulationTime:
          after !== undefined && at > after.simulationTime ? after.simulationTime : at,
        triggerCommandId: source.commandId!,
        journalEventId: source.eventId,
      };
    });
}

/** Fold the committed physical journal in the same order as partition replay. */
export function ruleChanges(command: readonly PhysicalReplayEvent[]) {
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

  return { kernelEvents, visitorChanges, handled, visiting, afterVisitor, afterCommand, command };
}

export function ruleTransition(
  changes: ReturnType<typeof ruleChanges>,
  state: WorldState,
  rules: readonly DeclaredRule[],
  perception: WorldPerceptionPolicy | undefined,
  held: RuleHeldGroup | undefined,
) {
  const { kernelEvents, handled, visiting, afterVisitor, afterCommand, command } = changes;
  const watched = handled && rules.some(watchesThing);
  const answersPerception = ({ trigger }: DeclaredRule) => trigger.kind === "perception";
  // The world's own events of a visitor's act follow what the visitor did.
  const before = visiting ? state : afterVisitor(state);
  const after = afterCommand(state);
  const perceived =
    perception === undefined
      ? []
      : perceivedEvents(state, command, perception, visiting ? undefined : after);
  if (visiting && held === undefined && perceived.length === 0 && !watched) return;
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

  return {
    before: watched && !visiting ? thingsAsIn(before, state) : before,
    after,
    from,
    toTime,
    acted,
    evaluated,
    handled,
    ruleEvents,
    held,
  };
}

export class RulePassLimitError extends Error {}

/** Evaluate one transition without performing I/O. The owner records evidence before dispatch. */
export function evaluateRuleTransition(
  transition: NonNullable<ReturnType<typeof ruleTransition>>,
  input: {
    line: string;
    commandId: CommandId;
    cooldowns: readonly RuleCooldownEntry[];
    depth: number;
    carried: { readonly at: bigint; readonly depth: number } | undefined;
    advance: boolean;
    /** Offline callers can stop before materializing a cascade beyond their remaining budget. */
    remainingCommands?: number;
    holdEnd: boolean;
    suppression: RuleSuppression | undefined;
  },
) {
  const { before, after, from, toTime, evaluated, handled, ruleEvents, held } = transition;
  const { line, commandId, depth, carried, holdEnd, suppression } = input;
  const carriedDepth =
    carried?.at === from && (depth > 0 || held !== undefined || input.advance) ? carried.depth : 0;
  const startDepth = depth === 0 ? carriedDepth : depth;
  const deepest = Math.max(depth, toTime === from ? carriedDepth : 0);
  const { worldId } = before;
  let cooldowns = input.cooldowns;
  const byKernelId = new Map(
    [...((held?.events ?? []) as readonly SourcedRuleEvent[]), ...ruleEvents].map((event) => [
      event.eventId,
      event,
    ]),
  );
  const catalog = worldRegistryIdentity().commands.map(([type, version]) => ({ type, version }));
  const declared = new Map(evaluated.map((rule) => [`${rule.id}@${rule.version}`, rule]));
  let continuation: unknown;
  let heldGroup: RuleHeldGroup | undefined;

  const firings = [];
  const emitting: RuleFiringCommand[] = [];
  for (let call = 0; ; call += 1) {
    if (call === RULE_PASS_CALLS) throw new RulePassLimitError("rule evaluation did not converge");
    const evaluationInput = {
      rules: evaluated,
      catalog,
      transition: {
        from,
        to: toTime,
        // What the visitor did to a thing is still to be seen, also beside the world's own events.
        before,
        after,
        events: ruleEvents,
      },
      cooldowns,
      depth,
      startDepth,
      holdEnd,
      ...(suppression === undefined ? {} : { suppression }),
      ...(held === undefined ? {} : { heldGroup: held }),
      ...(continuation === undefined ? {} : { continuation }),
    };
    const outcome = evaluateRules(evaluationInput, { captureEvidence: true });
    // The pack's rules were validated at install; a refusal here is a defect, so the pass fails.
    if (!outcome.ok)
      throw new Error(`rule evaluation refused at ${outcome.error.path}: ${outcome.error.code}`);
    const result = outcome.result;
    if (
      input.remainingCommands !== undefined &&
      emitting.length + result.intents.length > input.remainingCommands
    )
      throw new RulePassLimitError("rule cascade limit: " + result.intents[0]?.ruleId);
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
      for (const [index, intentDeclared] of rule.intents.entries()) {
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
            ? perceivedRuleCause({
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
        } as const);
        if (payload !== undefined)
          emitting.push({
            firingId,
            triggerCommandId,
            commandType: intentDeclared.commandType,
            payload,
            ...(perceivedCause && { perceived: perceivedCause }),
          });
      }
    }
    cooldowns = result.cooldowns;
    if (result.complete) {
      heldGroup = result.heldGroup;
      break;
    }
    continuation = result.continuation;
  }

  return { firings, emitting, heldGroup, cooldowns, deepest };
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
