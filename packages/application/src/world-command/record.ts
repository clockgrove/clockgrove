import {
  type AttributionEnvelope,
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type RuleFiringId,
  type SimTimeMs,
  type SpaceId,
} from "@clockgrove/contracts";
import type {
  AssignedStart,
  HoldingFact,
  SealedFact,
  VisitorActivityFact,
  WorldEntity,
  WorldState,
} from "@clockgrove/domain";
import { createWorldState, personOf } from "@clockgrove/domain";
import {
  type SoundHearing,
  type ThingLookup,
  thingsOf,
  versionOf,
  type WorldSemanticEvent,
  type WorldVersion,
} from "@clockgrove/kernel";
import { encodeCanonicalNode } from "../canonical-node.js";
import { JOURNAL_EVENT_REGISTRY } from "../event-registry.js";
import type {
  JournalDispatchIntent,
  JournalEventDraft,
  JournalExecuteRequest,
} from "../journal.js";
import {
  computePayloadHash,
  sealKernelPayload,
  verifyJournalRequest,
} from "../journal-verification.js";
import { leftState, scheduleChanges } from "../partition-state.js";
import type { TimelineClockPolicy } from "../timeline-clock.js";
import { refused } from "../visitor/act.js";
import { followed } from "../visitor/causing.js";
import type { DamageNotice } from "../visitor/damage.js";
import {
  VISITOR_COMMONS,
  VISITOR_HOLDING,
  VISITOR_MOBILITY,
  VISITOR_SPEECH,
  VISITOR_USE,
} from "../visitor/events.js";
import type { Movement, PutDown } from "../visitor/mobility.js";
import { type PursuitAct, pursuitEvents } from "../visitor/pursuit.js";
import { recordsFacts, recordVisitorFacts } from "../visitor/registered.js";
import { settleVisitorSenses } from "../visitor/senses.js";
import { encodeWorldContinuation } from "../world-continuation.js";
import {
  isEmptyGraphBatch,
  projectsToGraph,
  projectWorldEvents,
  type WorldGraphBatch,
  worldGraphEntitiesOf,
} from "../world-graph.js";
import {
  KERNEL_EVENT_PRIVACY_CLASS,
  type LockedPartitionState,
  type WorldCommandAppend,
} from "./types.js";

/** A locked partition's state as far as its own fields go (revision, time, ids), never its things. */
export function headOf(locked: LockedPartitionState): WorldState {
  return locked.live?.head ?? locked.document.state;
}

export function controlEventId(request: JournalExecuteRequest, index = 0) {
  return decodeOpaqueId(`${request.command.commandId}:event:${index}`, "EventId");
}

export type Settlement = Parameters<typeof settleVisitorSenses>[0];

/** What an appended control event carries besides its own payload. */
export interface ControlRecord {
  /** Confirmed care already applied to the state used to construct the departure cargo. */
  readonly beforeDeparture?: object;
  readonly activity?: (
    state: WorldState,
    events: readonly JournalEventDraft[],
  ) => readonly VisitorActivityFact[];
  readonly wages?: (
    state: WorldState,
    events: readonly JournalEventDraft[],
  ) => ReturnType<typeof import("@clockgrove/kernel").payForService>;
  readonly pursuit?: PursuitAct;
  readonly clockPolicy?: TimelineClockPolicy;
  /** Where the visitor stands after the act; nowhere once they left the world. */
  readonly visitorSpaceId?: SpaceId | undefined;
  readonly simulationTime?: SimTimeMs;
  /** What moved with the act, as its own event. */
  readonly movement?: Movement;
  readonly promisedSpeech?: import("@clockgrove/kernel").VisitorSpeech;
  readonly notices?: readonly DamageNotice[];
  readonly sound?: import("@clockgrove/kernel").HeardVisitorSound & {
    kind: "noise";
    forcing: true;
    doorTarget: string;
    spaceId: SpaceId;
    carries: number;
    lengthMs: number;
  };
  /** What the visitor put down first, one event for each; `changed` holds the state it left. */
  readonly putDown?: PutDown;
  /** What came into or left someone's hands by the act, one event for each after its own. */
  readonly hands?: PutDown;
  /** After settlement only the acting visitor's own hearings may teach a lesson. */
  readonly onHearing?: (
    state: WorldState,
    heard: readonly SoundHearing[],
  ) => readonly WorldSemanticEvent[];
  /** The senses the act is settled with: what its visitor finds, and who hears a change. */
  readonly settlement?: Omit<Settlement, "firstEventIndex">;
  /** What became of a piece held unseen, or what a player sealed, as a private event after all the others. */
  readonly holding?: HoldingFact | AssignedStart | SealedFact;
  /** World events the act caused, such as a death. */
  readonly lifecycle?: readonly WorldSemanticEvent[];
  /** The world's events that follow from the state it left, such as the end of an offer it undid. */
  readonly following?: (after: WorldState) => readonly WorldSemanticEvent[];
  /** The state the act left, when more than `movement` changed the world. */
  readonly changed?: WorldState;
  /** The event of another place that this one records. */
  readonly causationId?: JournalEventDraft["causationId"];
  /** Whether the world's other places are to record this too. */
  readonly announced?: boolean;
  readonly randomState?: string;
  /** The schedules the act left, when it ended some. */
  readonly remaining?: LockedPartitionState["document"]["schedules"];
  readonly returning?: boolean;
  /** What the caller's own answer says besides the receipt's usual fields. */
  readonly receipt?: Readonly<Record<string, unknown>>;
}

/** Appends one event of `type` that no kernel command made, with everything `record` says of it. */
export function appendControl(
  request: JournalExecuteRequest,
  locked: LockedPartitionState,
  type: string,
  payload: object | null,
  record: ControlRecord = {},
  offset = 0,
): WorldCommandAppend {
  const { clockPolicy, visitorSpaceId, movement, putDown, hands, settlement, changed, remaining } =
    record;
  const {
    agreement: _agreement,
    reports: _reports,
    skip: _private,
    shared: _busy,
    ...visibleClock
  } = clockPolicy ?? {};
  const { simulationTime = headOf(locked).simulationTime } = record;
  let lifecycle = record.lifecycle ?? [];
  const route = request.route;
  if (route === undefined) throw new TypeError("control command route required");
  const envelope = {
    ...route,
    simulationTime,
    correlationId: request.command.context.correlationId,
    attribution: {
      ...request.command.attribution,
      authorityDecisionId: request.authorityDecision.authorityDecisionId,
    },
    ...(request.command.attribution.principalId === undefined
      ? {}
      : { principalId: request.command.attribution.principalId }),
    policyVersions: clockPolicy === undefined ? {} : { clock: clockPolicy.version.toString() },
    ...(record.causationId && { causationId: record.causationId }),
  };
  const events: JournalEventDraft[] = [];
  const nextEventId = () =>
    decodeOpaqueId(`${request.command.commandId}:event:${offset + events.length}`, "EventId");
  const journalMobility = (payload: Movement["payload"]) =>
    events.push({
      ...envelope,
      schemaVersion: 2,
      eventId: nextEventId(),
      type: VISITOR_MOBILITY,
      policyVersions: Object.fromEntries(
        payload.versions.map((v) => [v.policyId, v.policyVersion]),
      ),
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payloadHash: computePayloadHash(payload),
      payload,
    });
  putDown?.payloads.forEach(journalMobility);
  const journalAct = (type: string, payload: object) =>
    events.push({
      ...envelope,
      schemaVersion: 2,
      eventId: nextEventId(),
      type,
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payloadHash: computePayloadHash(payload),
      payload,
    });
  const appliedCare = record.beforeDeparture && nextEventId();
  if (record.beforeDeparture) journalAct("visitor.care", record.beforeDeparture);
  if (payload !== null) journalAct(type, payload);
  if (record.sound) journalAct("visitor.sound", record.sound);
  if (movement) journalMobility(movement.payload);
  if (record.promisedSpeech) journalAct(VISITOR_SPEECH, record.promisedSpeech);
  hands?.payloads.forEach(journalMobility);
  const jointPersonas = new Set<string>();
  for (const event of lifecycle) {
    events.push(draftOf(request, event.attribution, event, offset + events.length, lifecycle));
    if (
      event.type === "lift.raised" ||
      event.type === "lift.carried" ||
      event.type === "lift.set-down"
    )
      for (const bearer of event.payload.bearers)
        if (bearer.kind === "persona") jointPersonas.add(bearer.personaId);
  }
  // Once settling starts, even empty envelopes would count unseen falls and impacts.
  // Observers learn of them through the journal's sight and sound projections.
  const privateResponses: string[] = [];
  for (const notice of record.notices ?? []) {
    const eventId = nextEventId();
    if (notice.change.to === "fallen" || privateResponses.length) privateResponses.push(eventId);
    const payload = {
      notice,
      targetId: notice.change.objectId,
      spaceId: notice.change.spaceId,
      use: notice.change.how,
    };
    events.push({
      ...envelope,
      schemaVersion: 2,
      eventId,
      type: VISITOR_USE,
      causationId: decodeOpaqueId(notice.change.cause, "CausationId"),
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payloadHash: computePayloadHash(payload),
      payload,
    });
  }
  // Replay must restore the body before a move. Allocate the marker last so the act
  // keeps its original event ids, including the cause cited by later order steps.
  if (record.returning) {
    const payload = { returned: true };
    events.unshift({
      ...envelope,
      schemaVersion: 2,
      eventId: nextEventId(),
      type: "visitor.standing",
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payloadHash: computePayloadHash(payload),
      payload,
    });
  }
  // The events say what became of the visitor and what they changed, live as in a replay. What the act
  // used up was let go and is gone from the state it made, so nothing holds it there.
  const recorded = (state: WorldState) => {
    const letGo = putDown?.payloads.map(({ objectIds }) => objectIds[0]!) ?? [];
    const things = new Set(letGo.length > 0 ? state.entities.map(({ objectId }) => objectId) : []);
    // What was let go is recorded first, one event for each.
    const firstDrop = record.returning ? 1 : 0;
    return events
      .filter(
        (event, index) =>
          event.eventId !== appliedCare &&
          (index < firstDrop ||
            index >= letGo.length + firstDrop ||
            things.has(letGo[index - firstDrop]!)),
      )
      .reduce(recordVisitorFacts, state);
  };
  const reconcile = (state: WorldState, after = state) => {
    const following = record.following?.(after) ?? [];
    for (const event of following)
      events.push(draftOf(request, event.attribution, event, offset + events.length, following));
    return following.length ? followed(state, following) : state;
  };
  const changedState = changed ?? movement?.next;
  const made = changedState && reconcile(changedState, recorded(changedState));
  // The public receipt must not reveal who went after the visitor, or how many others heard the act.
  const eventCount = events.length;
  const hunt = record.pursuit;
  const basis = made ?? hunt?.state;
  let next = basis && recorded(basis);
  const pursue = () => {
    if (!hunt || !next || !events.length) return;
    const reactions = pursuitEvents(hunt, next, events);
    for (const event of reactions)
      events.push(draftOf(request, event.attribution, event, offset + events.length, reactions));
    if (reactions.length) next = followed(next, reactions);
  };
  // A reaction to the act reads its public events, which come before all private ones.
  if (eventCount > 0) pursue();
  const open = events.length;
  const sensory =
    settlement && settleVisitorSenses({ ...settlement, firstEventIndex: offset + open });
  if (sensory) {
    if (!sensory.ok) return refused(sensory);
    for (const draft of sensory.events) events.push({ ...envelope, ...draft });
  }
  if (record.holding)
    events.push(holdingEvent(request, events, simulationTime, record.holding, offset));
  if (next) next = events.slice(open).reduce(recordVisitorFacts, next);
  if (eventCount === 0) pursue();
  const learned: string[] = [];
  if (settlement && sensory?.ownHearings.length && record.onHearing) {
    const state = next ?? recorded(settlement.current.state);
    const lessons = record.onHearing(state, sensory.ownHearings);
    if (lessons.length) {
      for (const event of lessons) {
        events.push(draftOf(request, event.attribution, event, offset + events.length, lessons));
        if (event.type === "person.learned") learned.push(event.payload.knowHow);
      }
      lifecycle = [...lifecycle, ...lessons];
      next = followed(state, lessons);
    }
  }
  if (record.wages && events.length) {
    const paid = record.wages(next ?? recorded(locked.document.state), events);
    if (!paid.ok) return { ...refused(paid), visitorDenial: "policy-denied" };
    if ("wage" in paid) {
      next = createWorldState({ ...paid.state, revision: paid.state.revision + 1n });
      events.push(
        followingEvent(
          request,
          events,
          VISITOR_COMMONS,
          {
            fact: paid.wage,
            revision: String(next.revision),
            simulationTime: String(next.simulationTime),
          },
          { simulationTime: next.simulationTime, offset },
        ),
      );
      // The wage can spend goods the payer still has on offer.
      next = reconcile(next);
    }
  }
  if (record.activity && events.length) {
    for (const fact of record.activity(next ?? recorded(locked.document.state), events)) {
      const event = holdingEvent(request, events, simulationTime, fact, offset);
      events.push(event);
      if (next) next = recordVisitorFacts(next, event);
    }
  }
  // What the world does of itself after an act is close the life of whoever died by it, and only
  // `lifecycle` holds a death. An offer that merely lapses (`following`) asks for no reaction.
  const dispatches =
    lifecycle.length || record.announced ? worldReactionDispatches(request, events) : undefined;
  verifyJournalRequest({ ...request, events }, JOURNAL_EVENT_REGISTRY);
  const mobility = (movement ?? hands ?? putDown)?.evidence;
  const live = next
    ? locked.live?.move(next, remaining, record.randomState)
    : events.some(({ type }) => recordsFacts(type))
      ? locked.live?.record(recorded)
      : locked.live?.unchanged();
  const after = live
    ? undefined
    : next
      ? {
          ...locked.document,
          state: next,
          ...(record.randomState && { randomState: record.randomState }),
          ...(remaining && { schedules: remaining }),
        }
      : { ...locked.document, state: recorded(locked.document.state) };
  const state = live?.state ?? leftState(locked, after!);
  return {
    outcome: "committed",
    ...(privateResponses.length && { privateResponses }),
    ...(settlement &&
      sensory &&
      (sensory.stopped.length || sensory.recognized.length) && {
        gameEvidence: [
          ...sensory.stopped.map((sound) => ({
            ...personOf(settlement),
            is: "sound-stopped" as const,
            sound,
          })),
          ...sensory.recognized.map((thing) => ({
            ...personOf(settlement),
            is: "sensed" as const,
            thing,
          })),
        ],
      }),
    ...(jointPersonas.size && { jointPersonas: [...jointPersonas] }),
    events,
    ...(clockPolicy === undefined ? {} : { clockPolicy }),
    state,
    ...(after && { after }),
    ...(live && { rowChanges: live.rowChanges }),
    ...(dispatches && { dispatches }),
    ...(lifecycle.length && {
      startingThings: thingsBefore(
        lifecycle,
        thingsOf(locked.live?.found ?? versionOf(locked.document.state)),
      ),
    }),
    schedules:
      lifecycle.length || remaining
        ? scheduleChanges(locked.schedules, state.schedules)
        : { done: [], put: [] },
    continuation:
      locked.continuation === undefined
        ? null
        : encodeWorldContinuation(locked.continuation.record),
    stableResult: {
      status: "committed",
      revision: state.revision.toString(),
      simulationTime: simulationTime.toString(),
      complete: locked.continuation === undefined,
      eventCount: eventCount - privateResponses.length,
      // The sender may sound a changed light. Its private sense event stays off the wire.
      ...(sensory?.events.some(
        ({ payload }) => "kind" in payload && payload.kind === "light-changed",
      ) && { lightChanged: true }),
      ...(sensory?.lightOutcome && { elementOutcomes: [sensory.lightOutcome] }),
      ...(sensory?.found.length ? { found: sensory.found } : {}),
      ...(sensory?.changes.length ? { soundChanges: sensory.changes } : {}),
      ...(visitorSpaceId === undefined ? {} : { visitorSpaceId }),
      ...record.receipt,
      ...(learned.length && {
        learned: [
          ...(Array.isArray(record.receipt?.learned) ? record.receipt.learned : []),
          ...learned,
        ],
      }),
      ...(movement ? { inventory: movement.inventory } : {}),
      stateHash: state.stateHash,
      ...(clockPolicy === undefined ? {} : { clockPolicy: encodeCanonicalNode(visibleClock) }),
    },
    ...(mobility && { mobility }),
    projectionDelta:
      next && locked.revision.toString() !== state.revision.toString()
        ? { fromRevision: locked.revision.toString(), toRevision: state.revision.toString() }
        : null,
  };
}

/** One more event of `request`'s command after `before`, on its route and under its decision. */
export function followingEvent(
  { command, route, authorityDecision }: JournalExecuteRequest,
  before: readonly JournalEventDraft[],
  type: string,
  payload: object,
  {
    simulationTime,
    offset = 0,
    policyVersions = {},
    privacyClass = KERNEL_EVENT_PRIVACY_CLASS,
  }: { offset?: number } & Pick<JournalEventDraft, "simulationTime"> &
    Partial<Pick<JournalEventDraft, "policyVersions" | "privacyClass">>,
): JournalEventDraft {
  if (route === undefined) throw new TypeError("a world command always has a route");
  const { principalId } = command.attribution;
  const ruleFiringId = before[0]?.ruleFiringId;
  return {
    ...route,
    schemaVersion: 2,
    eventId: decodeOpaqueId(`${command.commandId}:event:${offset + before.length}`, "EventId"),
    type,
    simulationTime,
    correlationId: command.context.correlationId,
    attribution: {
      ...command.attribution,
      authorityDecisionId: authorityDecision.authorityDecisionId,
    },
    ...(principalId !== undefined && { principalId }),
    ...(ruleFiringId && { ruleFiringId }),
    policyVersions,
    privacyClass,
    payloadHash: computePayloadHash(payload),
    payload,
  };
}

/** The private event that says what became of a piece, or of a whole hand of them. */
export const holdingEvent = (
  request: JournalExecuteRequest,
  before: readonly JournalEventDraft[],
  simulationTime: SimTimeMs,
  fact: HoldingFact | AssignedStart | SealedFact | VisitorActivityFact,
  offset = 0,
) =>
  followingEvent(request, before, VISITOR_HOLDING, fact, {
    offset,
    simulationTime,
    privacyClass: "operator_evidence",
  });

/** The thing a kernel event is about: whoever moved, acted or changed. */
export function eventSubject({ type, payload }: WorldSemanticEvent): ObjectId | undefined {
  if (type === "surface.interacted") return payload.actorId;
  // A portal crossing names both the mover and the portal. The mover owns the step.
  if ("objectId" in payload) return decodeOpaqueId(payload.objectId, "ObjectId");
  if ("fromObjectId" in payload) return payload.fromObjectId;
  if ("portalId" in payload) return payload.portalId;
  if ("object" in payload) return payload.object.objectId;
  return undefined;
}

export function thingsBefore(
  events: readonly WorldSemanticEvent[],
  thing: ThingLookup,
): ReadonlyMap<string, WorldEntity> {
  const things = new Map<string, WorldEntity>();
  for (const event of events) {
    const id = eventSubject(event);
    const found = id === undefined ? undefined : thing(id);
    if (found !== undefined) things.set(found.objectId, found);
  }
  return things;
}

/**
 * The graph a command's committed events project, keyed by their journal IDs. The entities (node
 * kinds and spaces) are read from the state the kernel stepped from, as a rebuild reads them from the
 * birth state and the events before.
 */
export function graphOf(
  drafts: readonly JournalEventDraft[],
  events: readonly WorldSemanticEvent[],
  before: Pick<WorldVersion, "item">,
): { readonly graph?: WorldGraphBatch } {
  if (!drafts.some(({ type }) => projectsToGraph(type))) return {};
  const graph = projectWorldEvents(
    drafts.map((draft, index) => ({
      eventId: draft.eventId,
      type: draft.type,
      simulationTime: BigInt(draft.simulationTime),
      payload: events[index]?.payload,
    })),
    worldGraphEntitiesOf(before),
  );
  return isEmptyGraphBatch(graph) ? {} : { graph };
}

/**
 * The outbox intent of a committed world command: one `world-reactions` dispatch for the whole
 * command (the semantic action), anchored on its first public event, with an ID derived from the
 * journal command ID like its event IDs. A command without public events dispatches nothing. Anyone
 * may learn what a dispatch says, so it names and counts only the public events, never what a visitor
 * privately sensed.
 */
export function worldReactionDispatches(
  request: JournalExecuteRequest,
  events: readonly JournalEventDraft[],
): readonly JournalDispatchIntent[] {
  const open = events.filter(({ privacyClass }) => privacyClass === KERNEL_EVENT_PRIVACY_CLASS);
  const first = open[0];
  if (first === undefined) return [];
  return [
    {
      dispatchId: `${request.command.commandId}:dispatch:world-reactions`,
      eventId: first.eventId,
      channel: "world-reactions",
      privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
      payload: { eventId: first.eventId, eventCount: open.length },
    },
  ];
}

/** What the resident shows through the effect. The decision record stays private. */
export type ResidentResponse = "choice" | "trust" | "doubt" | "rule";

/**
 * One kernel event as a journal draft on the command's route. The complete kernel event is the
 * payload (typed-node encoded, so bigints survive storage); its journal event ID derives from the
 * journal command ID and the event's position in the result.
 */
export function draftOf(
  request: JournalExecuteRequest,
  attribution: AttributionEnvelope,
  event: WorldSemanticEvent,
  index: number,
  batch: readonly WorldSemanticEvent[],
  firing?: { readonly id: RuleFiringId; readonly perceivedEventId: EventId | undefined },
  /** The event of another place the whole command answers. */
  answered?: EventId,
  response?: ResidentResponse,
): JournalEventDraft {
  const { command, route } = request;
  if (route === undefined) throw new TypeError("a world command always has a route");
  const { payload, hash } = sealKernelPayload(event, {
    ...(response &&
      (event.type === "character.called" ||
        event.type === "character.left" ||
        event.type === "character.arrived" ||
        event.type === "exchange.ended") && { response }),
    ...(event.type === "lifecycle.died" ? { lifecycleActorId: event.payload.objectId } : {}),
    ...(event.type === "rule.authored" ? { ruleId: event.payload.ruleId } : {}),
  });
  let causationId: JournalEventDraft["causationId"] =
    (firing?.perceivedEventId ?? answered) &&
    decodeOpaqueId((firing?.perceivedEventId ?? answered)!, "CausationId");
  if (
    event.type === "pursuit.tracked" ||
    event.type === "pursuit.found" ||
    event.type === "pursuit.lost"
  ) {
    causationId = decodeOpaqueId(event.payload.cause, "CausationId");
  } else if (event.type === "social.demonstrated") {
    const physicalIndex = batch.findIndex(
      (source) =>
        source.type === "resource.consumed" &&
        source.eventId === event.payload.consumptionKernelEventId,
    );
    if (physicalIndex < 0 || physicalIndex >= index)
      throw new TypeError("demonstration must follow its consumption");
    causationId = decodeOpaqueId(`${command.commandId}:event:${physicalIndex}`, "CausationId");
  } else if (
    event.type === "social.promise-kept" ||
    event.type === "social.promise-broken" ||
    event.type === "social.promise-expired"
  ) {
    causationId = decodeOpaqueId(`${event.payload.promiseId}:event:0`, "CausationId");
  } else if (event.type.startsWith("order.") && event.type !== "order.given") {
    // Each step of an order follows from its giving, whoever's command the world took it in.
    const { orderId } = event.payload as { readonly orderId: string };
    causationId = decodeOpaqueId(`${orderId}:event:0`, "CausationId");
  } else if (event.type === "social.lead-followed" || event.type === "social.refused") {
    causationId = decodeOpaqueId(`${event.payload.invitationId}:event:0`, "CausationId");
  } else if (event.type === "place.arrived" || event.type === "place.refused") {
    causationId = decodeOpaqueId(event.payload.departureEventId, "CausationId");
  } else if (event.type === "place.returned") {
    causationId = decodeOpaqueId(event.payload.refusalEventId, "CausationId");
  } else if (
    event.type === "movement.started" &&
    (batch[0]?.type === "social.lead-offered" || batch[0]?.type === "social.lead-followed")
  ) {
    causationId = decodeOpaqueId(`${command.commandId}:event:0`, "CausationId");
  }
  return {
    schemaVersion: 2,
    eventId: controlEventId(request, index),
    type: event.type,
    ...route,
    simulationTime: event.simulationTime,
    correlationId: command.context.correlationId,
    ...(causationId === undefined ? {} : { causationId }),
    attribution,
    ...(command.attribution.principalId === undefined
      ? {}
      : { principalId: command.attribution.principalId }),
    ...(firing && { ruleFiringId: firing.id }),
    policyVersions: event.policyVersions,
    privacyClass: KERNEL_EVENT_PRIVACY_CLASS,
    payloadHash: hash,
    payload,
  };
}
