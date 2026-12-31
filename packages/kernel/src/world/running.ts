import {
  decodeAttributionEnvelope,
  decodeOpaqueId,
  type EventId,
  type ObjectId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import {
  type ContainmentPayload,
  type CrossingRecord,
  classifyRainChange,
  createWorldState,
  currentInside,
  type DecisionTrace,
  deliveryDue,
  deriveComfort,
  deriveEnvironmentState,
  discomfortThreshold,
  dueSurfaceCrossings,
  exchangesBrokenOff,
  expectedCrossings,
  findEntity,
  helpingResidents,
  isBeliefAct,
  isCharacter,
  isRegionCrossing,
  lifecycleForKind,
  lostWith,
  type MovementRecord,
  movementCompletionTime,
  type NamedRandomState,
  nextProcessTime,
  openExchanges,
  planSurfaceCrossing,
  planSurfaceNotices,
  planSurfaceRainSettlement,
  planSurfaceTraffic,
  plantStageIndex,
  positionAt,
  reduceSurfaceTraffic,
  regionsContaining,
  removableLifecycleDead,
  type SurfaceRainHold,
  type SurfaceRainSettlement,
  sameCoordinates,
  shelterMatches,
  surfaceRainHold,
  taskBodies,
  taskDone,
  type WorldEntity,
  type WorldEvent,
  type WorldNeeds,
  type WorldState,
  waitingToReturn,
  wetThreshold,
  withContents,
  workResident,
  worldEventVersion,
} from "@clockgrove/domain";
import { canonicalSerialize } from "../canonical.js";
import { createDeterministicIdSource } from "../deterministic-id.js";
import { invalid, RefusalSignal, refusal } from "../execute/refusal.js";
import type { HandlerOutput } from "../execute/registry.js";
import { lifecycleScheduleId, lifecycleSuccessorId } from "../lifecycle/ids.js";
import {
  CONCEPTION_DECISION_KIND,
  type ConceptionDecision,
  type LifecyclePlan,
  nextLifecycleTime,
  planLifecycleAt,
} from "../lifecycle/plan.js";
import type { ContinuousSystem } from "../scheduler/catch-up.js";
import {
  cancelSchedule,
  createScheduleQueue,
  type ScheduledItem,
  type ScheduleQueue,
  upsertSchedule,
} from "../scheduler.js";
import { impossibleSelections } from "../selection.js";
import {
  type DwellPayload,
  dwellChanges,
  dwellHolds,
  isDwellItem,
  remainedPayload,
  spentDwells,
} from "../spatial/dwell.js";
import { crossingEvent, movementIdFor } from "../spatial/movement.js";
import { createQuadtreeSpatialIndex } from "../spatial/quadtree.js";
import { createGrowthSystem } from "../systems/ecology/index.js";
import {
  createEnvironmentRun,
  type EnvironmentGroup,
  type EnvironmentRun,
} from "../systems/environment/index.js";
import {
  actorPosition,
  type CapturedUtilityDecision,
  createMovementSystem,
  PLANNING_REQUEST_KIND,
  type PlanningRequest,
  planFor,
  reachedInPlace,
  UTILITY_SCORER,
  UTILITY_SCORER_VERSION,
} from "../systems/utility/index.js";
import {
  type RoutineSelection,
  selectUtility,
  type UtilityAnswer,
  type UtilityDecisionResolution,
  utilityAnswerAt,
} from "../systems/utility/live.js";
import { isProtectiveFamilyRefuge, rainProtectionOf } from "../systems/utility/score.js";
import type { WorkCommand } from "../systems/utility/work.js";
import { createWellbeingSystem } from "../systems/wellbeing/index.js";
import type { DecisionDraft, ScheduledKernelInput } from "../transition.js";
import { withAmounts } from "../visitor/amounts.js";
import { isAsh, usableResource } from "../visitor/ash.js";
import { visitorsOf } from "../visitor/bodies.js";
import { heldByCharacter } from "../visitor/characters.js";
import { wayBetween } from "../visitor/families.list.js";
import { destinationHeld, passageHeld } from "../visitor/fastenings.js";
import { settleHarm } from "../visitor/harm.js";
import { residentTracks } from "../visitor/resident-tracks.js";
import { beliefActAt } from "./belief-acts.js";
import { FIRST_DUE_CHECK, PASSED_TIME_CHECK, PASSED_TIME_VERSION } from "./checks.js";
import { claimLapse } from "./claims.js";
import { runContainmentCommand } from "./containment.js";
import {
  ecologyHolders,
  ecologyRunOptions,
  ecologyWaters,
  integrateNeeds,
  integrateNeedsWith,
  integratePhysical,
  plantAt,
  waterAt,
  wellbeingAt,
} from "./continuous.js";
import { structuralExposure } from "./element-damage.js";
import { advanceElements, elementScene, worldElementRules } from "./elements.js";
import { handlerTypes, spentBy } from "./events.js";
import { executing, needRoom, thingsInWorld } from "./executing.js";
import { tradesEnding } from "./held-trades.js";
import { idleInputs, roundDeadline } from "./idle.js";
import type {
  ContainmentKernelInput,
  WorldContext,
  WorldContinuation,
  WorldHandlerExtra,
  WorldKernelInput,
  WorldRunSpec,
  WorldScheduledPayload,
  WorldScheduleMutation,
} from "./input.js";
import { MAX_TIME } from "./limits.js";
import { executeWorldKernel } from "./nested.js";
import { hearsWord, nextOrder, orderStep, orderWords, orderWork } from "./orders.js";
import { withheldFromCharacter } from "./ownership.js";
import { withoutDealEvidence } from "./prices.js";
import { commandRefusal, processCommandId, processWorldIdentity } from "./processes.js";
import { afterSearch, characterWalk, nextPursuit, searchMove } from "./pursuit.js";
import { type ExposureChange, residentDangers } from "./resident-danger.js";
import { residentDelivery } from "./resident-deliveries.js";
import { nextRound, roundStep } from "./resident-rounds.js";
import { residentBallots } from "./resident-votes.js";
import { withoutHoldings } from "./results.js";
import { chooseRoutine, sameAction } from "./routine.js";
import { decisionSchedule, decisionsOf, dispatchWorldDecision } from "./schedules.js";
import { coverChanges, leavesStart, shelterAt, startLocation, walkLocationAt } from "./shelter.js";
import { surfaceChecked } from "./surfaces.js";
import { active, livingActorsOf } from "./things.js";
import { advanceWaters } from "./waters.js";
import { MAX_WORK_EVENTS } from "./work.js";

/** What whoever talks with a character is told when it leaves to do what it promised. */
const PROMISED_REASON = "I promised to go.";
/** The same, when it goes on with an order or with word of one. */
const ERRAND_REASON = "I am on an errand, and must go on.";

export function runWorld(
  context: WorldContext,
  spec: WorldRunSpec,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { input } = context;
  const startState = context.state;
  let helpers: ReadonlySet<string> = helpingResidents(startState);
  const attending: ReadonlySet<string> | undefined = input.attending;
  function busy(id: string): boolean {
    if (helpers.has(id)) return true;
    if (!attending?.has(id)) return false;
    // Fear is known at command start, but either resident can leave or die during catch-up.
    const { entities } = current();
    const respondent = findEntity(entities, id);
    if (!isCharacter(respondent) || !respondent.answeredCall) return false;
    const caller = findEntity(entities, respondent.answeredCall.callerId);
    return isCharacter(caller) && caller.spaceId === respondent.spaceId;
  }
  const startRevision = startState.revision;
  const pack = input.pack.pack;
  const policy = pack.policy;
  let manifest: typeof pack | undefined;
  const salePerception = input.salePerception ?? input.search?.perception;
  const shopView =
    (input.search || salePerception) && policy.utility?.work
      ? {
          ...(input.search && { map: input.search.map }),
          ...(salePerception && { perception: salePerception }),
        }
      : undefined;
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
  const dangerDue = residentDangers(input.search?.map.playerNeeds?.dangers);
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
    needRoom(shelter.spaceId);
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
    if (executing.surfaceStates !== undefined && surfaceChecked(event.type)) {
      const before = current();
      executing.surfaceStates.set(before.revision, before);
    }
    const before = current();
    context.emit(event);
    const after = current();
    // A departure or death can free other bearers before the next deadline in this run.
    if (
      before.lifts !== after.lifts ||
      before.waySupport !== after.waySupport ||
      before.holdsFor !== after.holdsFor
    )
      helpers = helpingResidents(after);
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
    const spentIds = spentBy(event);
    if (spentIds.length > 0) {
      for (const id of spentIds) {
        const spent = objectsOf(before, id);
        // What a used-up amount held takes its place, so all of it must be on the place.
        if (
          spent?.made &&
          objectsOf(after, spent.objectId) === undefined &&
          executing.place?.elsewhere.names(spent.objectId)
        )
          needRoom(spent.spaceId);
      }
      for (const { id } of spentDwells(schedules, before, after)) {
        schedules = cancelSchedule(schedules, id);
        scheduleMutations.push(Object.freeze({ kind: "cancel", scheduleId: id }));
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
  function fireDeliveries(at: SimTimeMs): boolean {
    for (const delivery of current().deliveries ?? []) {
      if (delivery.nextAt !== at) continue;
      if (context.eventCount() >= payload.maxEvents) return false;
      emit(event("delivery.due", at, deliveryDue(delivery)));
    }
    return true;
  }
  function firePromises(at: SimTimeMs): boolean {
    for (const promise of current().promises ?? []) {
      if (promise.deadline > at) continue;
      const { task } = promise;
      const { entities } = current();
      const bodies = taskBodies(promise, entities);
      const moving = withContents(entities, bodies);
      // A promised act is done at its time; one its promisor can no longer do is broken off, as is
      // one that would take along what nobody judged, or a mover whose own command is what passes this time.
      const goes =
        task !== undefined &&
        (mover === undefined || !moving.has(mover)) &&
        !(
          input.passages &&
          destinationHeld(
            input.passages,
            current(),
            entities.find((e) => e.objectId === promise.promisorId)?.spaceId,
            task.spaceId,
          )
        ) &&
        taskDone(current(), promise) !== undefined;
      const leaving = goes
        ? livingActorsOf(current()).filter(({ objectId }) => moving.has(objectId))
        : [];
      const reason = PROMISED_REASON;
      const brokenOff = goes
        ? exchangesBrokenOff(
            current(),
            moving,
            { objectId: promise.promisorId, reason },
            promise.deadline,
          )
        : [];
      const size = leaving.reduce(
        (sum, actor) => sum + integrationEvents(actor, at),
        1 + brokenOff.length,
      );
      if (context.eventCount() + size > payload.maxEvents) {
        if (context.eventCount() === 0) invalid("payload.maxEvents");
        return false;
      }
      if (!goes) {
        emit(event("social.promise-expired", promise.deadline, promise));
        continue;
      }
      // What the old place did to them is settled before they leave it.
      for (const actor of leaving) integrateActor(actor, at);
      for (const { type, payload } of brokenOff) emit(event(type, promise.deadline, payload));
      const kept = event("social.promise-kept", promise.deadline, promise);
      const actor = objectsOf(current(), promise.promisorId);
      // A way held shut since the request leaves the choice to the destination walk.
      const exit = task?.exit;
      const blocked =
        exit &&
        actor &&
        input.passages &&
        passageHeld(input.passages, current(), actor.spaceId, exit);
      emit(
        task && input.ground
          ? {
              ...kept,
              ...residentTracks(input.ground, current(), actor, task.spaceId, task.carried, {
                exit: blocked ? undefined : exit,
              }),
            }
          : kept,
      );
      shelterChanged = true;
    }
    return true;
  }
  /** Reserve the whole crossing and its observation before adopting either. */
  function fireSearches(at: SimTimeMs): boolean {
    for (let due = nextPursuit(current(), at, busy); due; due = nextPursuit(current(), at, busy)) {
      const now = { ...current(), simulationTime: at };
      const moves = searchMove(context, now, schedules, due, mover);
      if (context.eventCount() + (moves?.length ?? 0) + 1 > payload.maxEvents) {
        if (!context.eventCount()) invalid("payload.maxEvents");
        return false;
      }
      for (const move of moves ?? []) emit(move);
      const result = afterSearch(
        { ...current(), simulationTime: at },
        due,
        input.search?.map,
        !moves,
        input.search?.perception,
      );
      emit(event(result.type, at, result.payload));
      if (moves?.length) shelterChanged = true;
    }
    return true;
  }
  function workWalk(state: WorldState, actor: WorldEntity, destination: string, at: SimTimeMs) {
    const installed = input.search?.map;
    if (!installed || actor.objectId === mover) return;
    const now = { ...state, simulationTime: at };
    const map = { ...installed, ...withAmounts(installed, policy.amounts, now) };
    const held = heldByCharacter(visitorsOf(now).held(), actor.objectId);
    const leg = wayBetween(map, now, actor, held, actor.spaceId, destination)?.[0];
    if (!leg) return;
    const walk = characterWalk(
      context,
      now,
      schedules,
      actor,
      map,
      leg.spaceId,
      leg.exit.name,
      "On an errand.",
    );
    if (walk?.events.length) return { walk, delay: leg.takesMs };
    return;
  }
  const blockedRounds = new Map<ObjectId, { at: bigint; revision: bigint }>();
  const roundDue = (through: bigint) =>
    nextRound(
      current(),
      input.search?.map,
      through,
      busy,
      blockedRounds,
      input.continuation ? startState.simulationTime - 1n : startState.simulationTime,
    );
  function fireRounds(at: SimTimeMs): boolean {
    const map = input.search?.map;
    for (let due = roundDue(at); due; due = roundDue(at)) {
      const step = due;
      const plan = () =>
        roundStep(context, { ...current(), simulationTime: at }, map, step, schedules, mover);
      let { moves, actions, blocked, mutations } = plan();
      // Close each victim's elapsed interval before contact. A continuation
      // must have room for both the integration and the entire round step.
      const injured = new Set<ObjectId>();
      for (const action of actions)
        if ("damage" in action.payload)
          for (const { target } of action.payload.damage?.harm?.changes ?? [])
            if ("objectId" in target) injured.add(target.objectId);
      const victims = injured.size ? current().entities.filter((e) => injured.has(e.objectId)) : [];
      const integrations = victims.reduce((n, actor) => n + integrationEvents(actor, at), 0);
      if (context.eventCount() + integrations + moves.length + actions.length > payload.maxEvents) {
        if (!context.eventCount()) invalid("payload.maxEvents");
        return false;
      }
      if (integrations) {
        for (const actor of victims) integrateActor(actor, at);
        ({ moves, actions, blocked, mutations } = plan());
      }
      for (const move of moves) emit({ ...move, onRound: true });
      for (const action of actions) {
        const planned = event(action.type, at, action.payload);
        emit({
          ...planned,
          onRound: true,
          attribution: { ...planned.attribution, effectiveActorId: due.actorId },
        });
      }
      if (blocked) blockedRounds.set(step.actorId, { at, revision: current().revision });
      else blockedRounds.delete(step.actorId);
      for (const change of mutations ?? []) {
        if (change.kind === "cancel") {
          schedules = cancelSchedule(schedules, change.scheduleId);
          scheduleMutations.push(change);
        }
      }
      if (injured.size || moves.length || actions.length > 1) shelterChanged = true;
    }
    return true;
  }
  function fireOrders(at: SimTimeMs): boolean {
    for (let due = nextOrder(current(), at); due !== undefined; due = nextOrder(current(), at)) {
      const now = { ...current(), simulationTime: at };
      const next = orderStep(now, due, input.orderFacts, policy, mover, input.passages);
      const { type, payload: step } = next;
      const words = orderWords(due, next);
      const leaving =
        type === "order.moved"
          ? livingActorsOf(current()).filter(({ objectId }) =>
              (step as { moved: readonly ObjectId[] }).moved.includes(objectId),
            )
          : [];
      const brokenOff =
        type === "order.moved"
          ? exchangesBrokenOff(
              current(),
              new Set((step as { moved: readonly ObjectId[] }).moved),
              { objectId: step.objectId, reason: ERRAND_REASON },
              at,
            )
          : [];
      // An arrival is heard at once by a giver who waits there, and words are said, in the same step.
      const size = leaving.reduce(
        (sum, actor) => sum + integrationEvents(actor, at),
        2 + brokenOff.length,
      );
      if (context.eventCount() + size > payload.maxEvents) {
        if (context.eventCount() === 0) invalid("payload.maxEvents");
        return false;
      }
      for (const actor of leaving) integrateActor(actor, at);
      for (const { type, payload } of brokenOff) emit(event(type, at, payload));
      if (words) emit(event(words.type, at, words.payload));
      if (next.type === "order.moved" && input.ground) {
        const { objectId, spaceId, moved } = next.payload;
        emit(
          event("order.moved", at, {
            ...next.payload,
            ...residentTracks(input.ground, now, objectsOf(now, objectId), spaceId, moved),
          }),
        );
      } else emit(event(type, at, step));
      for (const work of orderWork(now, next, input.orderFacts))
        emit(event(work.type, at, work.payload));
      shelterChanged = true;
      const { orderId, objectId, spaceId } = step;
      const order = current().orders?.find((one) => one.orderId === orderId);
      if (type === "order.arrived" && order && hearsWord(order, input.orderFacts))
        emit(event("order.reported", at, { orderId, objectId, spaceId }));
    }
    return true;
  }
  function fireProposals(at: SimTimeMs, reconsider: boolean): boolean {
    if (
      !reconsider &&
      !current().commons?.proposals.some((proposal) => BigInt(proposal.closesAt) <= at)
    )
      return true;
    if (context.eventCount() >= payload.maxEvents) return false;
    emit(event("time.advanced", at, {}));
    return true;
  }
  /** Ends the claims nobody tended in time; a crop that restarts is settled first. */
  function fireClaims(at: SimTimeMs): boolean {
    for (const claim of current().claims ?? []) {
      if (claim.deadline > at) continue;
      if (context.eventCount() + 2 > payload.maxEvents) {
        if (context.eventCount() === 0) invalid("payload.maxEvents");
        return false;
      }
      const lapsed = claimLapse(current(), policy, claim);
      if (lapsed.place === "plot" && lapsed.standing === "restarts")
        integratePlant(lapsed.objectId, at);
      emit(event("claim.lapsed", at, lapsed));
    }
    return true;
  }
  /** The state whose open offers were last found to have their goods. */
  let keptTrades: WorldState | undefined;
  /** Whether an open offer ends now: a side of it can no longer be delivered, or its time is up. */
  function tradesEnd(): boolean {
    const { trades, entities, plots } = current();
    if (
      !trades?.length ||
      (keptTrades?.trades === trades &&
        keptTrades.entities === entities &&
        keptTrades.plots === plots)
    )
      return false;
    if (tradesEnding(policy, current()).length > 0) return true;
    keptTrades = current();
    return false;
  }
  /** Ends the offers whose time is up by `at`, and those whose goods are lost. */
  function fireTrades(at: SimTimeMs): boolean {
    for (const lapsed of tradesEnding(policy, current(), at)) {
      if (context.eventCount() + 1 > payload.maxEvents) {
        if (context.eventCount() === 0) invalid("payload.maxEvents");
        return false;
      }
      emit(event("trade.lapsed", at, lapsed));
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
      executing.processVerdicts?.set(commandId, {
        scope: processWorldIdentity(trial),
        revision: trial.revision,
        at,
        payload: canonicalSerialize(process.command.payload),
        refusal: nested.ok ? undefined : nested.error,
        done: nested.ok ? nested.result.events[0] : undefined,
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
      // An offer it left without its goods ends at the next step, within the budget.
      if (nested.ok)
        for (const inner of nested.result.events) if (inner.type !== "trade.lapsed") emit(inner);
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
    if (needs !== undefined && canonicalSerialize(needs) !== canonicalSerialize(actor.actor))
      emit(event("needs.changed", through, { objectId: actor.objectId, ...needs }));
  }
  /**
   * Wellbeing (RW-0108a) is integrated wherever needs are: one wellbeing system per resident,
   * the same arithmetic the engine integrates, journaled as `wellbeing.integrated`.
   */
  const wellbeingPolicy = policy.wellbeing;
  const perActor = wellbeingPolicy === undefined ? 1 : 2;
  const wellbeingSystems = new Map<string, ContinuousSystem>();
  function wellbeingSystemFor(objectId: ObjectId): ContinuousSystem | undefined {
    if (wellbeingPolicy === undefined) return undefined;
    let system = wellbeingSystems.get(objectId);
    if (system === undefined) {
      system = createWellbeingSystem({
        objectId,
        environment: policy.environment,
        wellbeing: wellbeingPolicy,
        meters: currentActorOf(objectId).actor!.meters,
        decisionIntervalMs: policy.decisionIntervalMs,
        integrate: (needs, protection, rain, through) =>
          integrateNeedsWith(needs, protection, rain, through, policy),
      });
      wellbeingSystems.set(objectId, system);
    }
    return system;
  }
  /** An actor's health integrated through `through`; no events. */
  function wellbeingThrough(actor: WorldEntity, through: SimTimeMs) {
    if (!actor.actor) return undefined;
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
      needs !== undefined && canonicalSerialize(needs) !== canonicalSerialize(actor.actor) ? 1 : 0;
    const entry = current().wellbeing?.entries.find(
      (candidate) => candidate.objectId === actor.objectId,
    );
    return needsEvent + (entry !== undefined && entry.integratedAt !== through ? 1 : 0);
  }
  /**
   * Plants (RW-0107b) are integrated wherever the residents are. Their growth system calls the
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
            integratePhysical(needs, protection, rain, through, policy),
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
  function relieved(needs: WorldNeeds, kind: string, quantity: number) {
    const relieve: { need: string; value: number }[] = [];
    const meters = needs.meters.map((m) => {
      if (m.relief !== kind || !m.reliefPerUnit) return m;
      const value = Math.max(0, m.value - quantity * m.reliefPerUnit);
      relieve.push({ need: m.name, value });
      return { ...m, value };
    });
    return { relieve, derived: deriveComfort({ ...needs, meters }) };
  }
  interface ArrivalPlan {
    readonly consume?: {
      readonly holder: string;
      readonly kind: "food" | "water";
      readonly quantity: number;
    };
    readonly relieve?: readonly { readonly need: string; readonly value: number }[];
    readonly location?: string | null;
    readonly comfort?: Derived;
    /** The act on a belief the actor came to do (`beliefActAt`): one event, whatever comes of it. */
    readonly acts?: true;
  }
  const arrivalEventCount = (plan: ArrivalPlan): number =>
    (plan.location === undefined ? 0 : 1) +
    (plan.acts === undefined ? 0 : 1) +
    (plan.consume === undefined ? 0 : 1 + (plan.relieve?.length ?? 0)) +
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
    selection = actor.selectedAction,
    allocation?: number,
  ): ArrivalPlan {
    const target = targetId === undefined ? undefined : objectsOf(state, targetId);
    const entry = state.wellbeing?.entries.find(
      (candidate) => candidate.objectId === actor.objectId,
    );
    const needs = actor.actor;

    if (
      utilityPolicy === undefined ||
      target === undefined ||
      !active(target) ||
      needs === undefined ||
      entry === undefined ||
      wellbeingPolicy === undefined
    )
      return {};
    const was = actor.locationId ?? null;
    const location =
      selection?.habit &&
      target.shelter !== undefined &&
      isProtectiveFamilyRefuge(policy, actor, target, target.pose.coordinates)
        ? target.objectId
        : moved
          ? shelterAt(state, actor, target.pose.coordinates, target.objectId)
          : shelterMatches(actor, target)
            ? target.objectId
            : was;
    const located = location === was ? {} : { location };
    if (isBeliefAct(selection?.kind)) return { ...located, acts: true };
    const resource = usableResource(state, target);
    if (
      selection?.kind !== "confront" &&
      !selection?.habit &&
      selection?.workAct === undefined &&
      resource !== undefined &&
      (resource.kind === "food" || resource.kind === "water")
    ) {
      const available = held.get(target.objectId) ?? resource.quantity;
      const quantity = Math.min(utilityPolicy.biteQuantity, available, allocation ?? available);
      if (quantity <= 0) return located;
      // It may have become another's while the actor walked to it.
      if (withheldFromCharacter(state, policy, target.objectId, actor.objectId)) return located;
      const relief = relieved(needs, resource.kind, quantity);
      if (!relief.relieve.length) return located;
      const { derived, relieve } = relief;
      return {
        ...located,
        consume: { holder: target.objectId, kind: resource.kind, quantity },
        relieve,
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
    const needs = integrateNeeds(state, actor, through, policy) ?? actor.actor;
    const extra = wellbeingThrough(actor, through);
    return {
      ...state,
      entities: state.entities.map((entity) =>
        entity.objectId === objectId ? { ...entity, actor: needs } : entity,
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
   * arrival and crossings): a resident under a utility policy.
   */
  const follows = (actor: WorldEntity): boolean =>
    utilityPolicy !== undefined && actor.actor !== undefined;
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
  /** Routine decisions wait for the next decision interval during agreed help. */
  function exchangeUntil(objectId: string, at: SimTimeMs): SimTimeMs | undefined {
    if (busy(objectId) || waitingToReturn(current(), objectId))
      return (at + policy.decisionIntervalMs) as SimTimeMs;
    let until: SimTimeMs | undefined;
    for (const exchange of openExchanges(current(), at))
      if (exchange.actorId === objectId && (until === undefined || exchange.until > until))
        until = exchange.until;
    return until;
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
      if (exchangeUntil(objectId, at) !== undefined) continue;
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
    if (plan.acts)
      emit(
        event(
          "belief.acted",
          at,
          beliefActAt(
            current(),
            currentActorOf(objectId as ObjectId),
            planId,
            input.outOfReach,
            policy,
          ),
        ),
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
      for (const relief of plan.relieve)
        emit(
          event("needs.relieved", at, {
            objectId: objectId as ObjectId,
            need: relief.need,
            sourceObjectId: plan.consume.holder as ObjectId,
            quantity: plan.consume.quantity,
            value: relief.value,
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
    selected: NonNullable<WorldEntity["selectedAction"]>,
    target: WorldEntity | undefined,
    priorAction: WorldEntity["selectedAction"],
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
    // An act on a belief is done once where it is done: done again on the same belief revision, it
    // could only come out the same way.
    if (
      isBeliefAct(selected.kind) &&
      prior === undefined &&
      sameAction(selected, priorAction) &&
      sameCoordinates(position, target.pose.coordinates)
    )
      return { steps, links };
    if (
      reachedInPlace(
        actor,
        selected.kind,
        target,
        position,
        selected.habit === true && isProtectiveFamilyRefuge(policy, actor, target, position),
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
        selected,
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
    const map = input.search?.map;
    const people =
      (command.type === "trade.accept" || command.type === "shop.pay") && map
        ? {
            policy: { ...map, ...withAmounts(map, policy.amounts, state) },
            possessions: visitorsOf(state).held(),
          }
        : undefined;
    const work = {
      ...(people && { people }),
      ...(command.type === "shop.pay" && { buyingWork: true as const }),
    };
    if (commandRefusal(policy, state, command.type, command.payload, caused, work) !== undefined)
      return false;
    runContainmentCommand(
      {
        ...context,
        state,
        input: {
          ...input,
          ...work,
          attribution: caused,
          schedules: [],
        } as unknown as WorldKernelInput,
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
            entity.actor !== undefined &&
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
    const locations = new Map(begin.entities.map((actor) => [actor.objectId, actor]));
    const entries = new Map(begin.wellbeing?.entries.map((entry) => [entry.objectId, entry]));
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
                : {
                    deathHealth: (objectId: string) => {
                      const entity = locations.get(objectId as ObjectId);
                      return (
                        entity && lifecycleForKind(lifecyclePolicy, entity.archetypeId)?.deathHealth
                      );
                    },
                  }),
            },
          }),
      actors:
        environment === undefined && wellbeingPolicy === undefined
          ? []
          : livingActorsOf(begin).map((actor) => {
              const protection = rainProtectionOf(begin, actor, locations);
              const needs = integrateNeedsWith(
                actor.actor!,
                protection,
                begin.weather.rainIntensity,
                position,
                policy,
              );
              const extra = wellbeingAt(
                begin,
                actor,
                position,
                wellbeingSystemFor(actor.objectId),
                entries.get(actor.objectId),
                protection,
              );
              return {
                objectId: actor.objectId,
                needs,
                protection,
                ...(extra === undefined ? {} : { wellbeing: extra }),
              };
            }),
      position,
      rainIntensity: begin.weather.rainIntensity,
      nextWeatherBoundary: record?.nextWeatherBoundary ?? (MAX_TIME as SimTimeMs),
      integrate: (needs, protection, rain, through) =>
        integrateNeedsWith(needs, protection, rain, through, policy),
      ...(ecologyPolicy === undefined
        ? {}
        : { ecology: ecologyRunOptions(begin, ecologyPolicy, policy) }),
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
  function emitGroup(
    group: EnvironmentGroup,
    lifeTime: bigint | undefined,
    exposure: readonly ExposureChange[],
  ): boolean {
    const at = group.time;
    // The fatal instant belongs to this same atomic group, including lifecycle deaths.
    const fatal = exposure.filter((change) => change.danger?.next === null);
    if (fatal.length && wellbeingPolicy) {
      const health = new Map(group.health.map((h) => [h.objectId, h.direction]));
      const deaths = new Set(group.deaths);
      for (const { objectId } of fatal) {
        const entry = current().wellbeing!.entries.find((e) => e.objectId === objectId)!;
        if (entry.health >= wellbeingPolicy.criticalHealth) health.set(objectId, "entered");
        else health.delete(objectId);
        if (kindOfActor(objectId)) deaths.add(objectId);
      }
      group = {
        ...group,
        health: [...health.keys()]
          .sort()
          .map((objectId) => ({ objectId, direction: health.get(objectId)! })),
        deaths: [...deaths].sort(),
      };
    }
    const derived = environment && deriveEnvironmentState(environment, at);
    // Lifecycle (RW-0109): everything due at exactly this time, planned before anything is emitted.
    const lifecycleNow = current().lifecycle;
    const plan: LifecyclePlan | undefined =
      lifecyclePolicy === undefined ||
      lifecycleNow === undefined ||
      (lifeTime !== at && group.deaths.length === 0)
        ? undefined
        : planLifecycleAt(
            lifecyclePolicy,
            lifecycleNow,
            archetypesNow(),
            at,
            new Set(group.deaths),
            lifecycleRandom,
            {
              entities: thingsInWorld(current()),
              removable: () => removableLifecycleDead(current(), executing.place?.elsewhere).length,
            },
            input.exploreOutcome,
          );
    const dying = new Set<string>(plan?.dying ?? []);
    const involved = new Set<string>([
      ...exposure.map((change) => change.objectId),
      ...group.needs.map((entry) => entry.objectId),
      ...group.comforts.map((entry) => entry.objectId),
      ...group.health.map((entry) => entry.objectId),
      ...dying,
    ]);
    // Only a change of rain ends the interval over which lazy needs can be projected.
    const intensity = environment?.weatherSegments?.[derived!.segmentIndex]?.rainIntensity ?? 0;
    const settleActors =
      group.weather && (!payload.lazy || current().weather.rainIntensity !== intensity);
    const pending =
      !settleActors && involved.size === 0
        ? 0
        : livingActorsOf(current())
            .filter((actor) => settleActors || involved.has(actor.objectId))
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
        settleActors ? livingActorsOf(before).map((entity) => entity.objectId) : [...involved],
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
      exposure.length +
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
          phase: derived!.phase,
          lightBand: derived!.lightBand,
          nextPhaseBoundary: derived!.nextPhaseBoundary,
        }),
      );
    if (group.weather) {
      if (settleActors) for (const actor of livingActorsOf(current())) integrateActor(actor, at);
      integratePlants(at, false);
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
          segmentIndex: derived!.segmentIndex,
          rainIntensity: intensity,
          temperatureBand: derived!.temperatureBand,
          nextWeatherBoundary: derived!.nextWeatherBoundary,
          rainChange: classifyRainChange(current().weather.rainIntensity, intensity),
          ...rainSettlement(at, hold() !== undefined),
        }),
      );
    }
    for (const crossing of group.crossings) {
      const actor = current().entities.find((entity) => entity.objectId === crossing.objectId);
      const wetness =
        actor === undefined
          ? undefined
          : integrateNeeds(current(), actor, at, policy)?.meters.find((m) => m.rain)?.value;
      const level =
        crossing.threshold === "wet"
          ? wetThreshold(environment!)
          : discomfortThreshold(environment!);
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
        if (entry === undefined || actor?.actor === undefined)
          throw new RangeError("wellbeing crossing for an unknown actor");
        return { entry, needs: actor.actor };
      };
      for (const change of exposure) {
        const { entry } = entryOf(change.objectId);
        const fatal = change.danger?.next === null;
        emit(
          event("wellbeing.integrated", at, {
            ...change,
            integratedAt: at,
            health: fatal ? 0 : entry.health,
            healthRemainder: fatal ? 0n : entry.healthRemainder,
          }),
        );
        // Discard predicted health crossings after an injury.
        if (fatal) shelterChanged = true;
      }
      for (const crossing of group.needs) {
        const { needs } = entryOf(crossing.objectId);
        const { value, urgent = Infinity } = needs.meters.find((m) => m.name === crossing.need)!;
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
        const derived = deriveComfort(needs);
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
          // What the dead held is put down, so all of it must be on the place.
          if (executing.place?.elsewhere.names(action.objectId))
            needRoom(currentActorOf(action.objectId as ObjectId).spaceId);
          const lost = lostWith(objectsOf(current(), action.objectId)!);
          emit(
            event("lifecycle.died", at, {
              objectId: action.objectId,
              cause: action.cause,
              health: entry.health,
              ...(lost && { lost }),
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
    let drained: EnvironmentRun | undefined;
    let checkedDelivery: bigint | undefined;
    const canPropose = input.voting?.map.commons?.voters?.some((v) => v.proposeAt !== undefined);
    while (true) {
      if (input.voting) {
        const ballots = residentBallots(current(), input.voting);
        if (ballots.length) {
          if (context.eventCount() >= payload.maxEvents) {
            complete = false;
            break;
          }
          emit(event("time.advanced", current().simulationTime, { ballots }));
        }
      }
      if (tradesEnd() && !fireTrades(current().simulationTime)) {
        complete = false;
        break;
      }
      if (current().deliveries && checkedDelivery !== current().revision) {
        checkedDelivery = current().revision;
        const gift = residentDelivery(current(), policy, input.search?.map, busy);
        if (gift) {
          if (context.eventCount() >= payload.maxEvents) {
            complete = false;
            break;
          }
          const planned = event("delivery.given", current().simulationTime, gift);
          emit({
            ...planned,
            attribution: { ...planned.attribution, effectiveActorId: gift.actorId },
          });
          engine = run = buildRun();
          continue;
        }
      }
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
      let deadlineTime: SimTimeMs | undefined;
      // Decisions stay recorded after expiry. Only future expiries need a clock step.
      if (canPropose)
        for (const { until } of current().commons?.decided ?? []) {
          const at = BigInt(until) as SimTimeMs;
          if (
            at > current().simulationTime &&
            at <= target &&
            (deadlineTime === undefined || at < deadlineTime)
          )
            deadlineTime = at;
        }
      const reconsiderAt = deadlineTime;
      for (const { deadline } of [
        ...(current().promises ?? []),
        ...(current().claims ?? []),
        ...(current().trades ?? []),
        ...(current().commons?.proposals.map(({ closesAt }) => ({
          deadline: BigInt(closesAt) as SimTimeMs,
        })) ?? []),
      ])
        if (deadline <= target && (deadlineTime === undefined || deadline < deadlineTime))
          deadlineTime = deadline;
      for (const { nextAt } of current().deliveries ?? [])
        if (nextAt <= target && (deadlineTime === undefined || nextAt < deadlineTime))
          deadlineTime = nextAt;
      let orderTime = nextOrder(current(), target)?.nextAt;
      const roundTime =
        idleInputs.get(input)?.named.length === 0 ? undefined : roundDue(target)?.at;
      if (roundTime !== undefined && (orderTime === undefined || roundTime < orderTime))
        orderTime = roundTime;
      const searchTime = nextPursuit(current(), target, busy)?.nextAt;
      if (searchTime != null && (orderTime === undefined || searchTime < orderTime))
        orderTime = searchTime < current().simulationTime ? current().simulationTime : searchTime;
      const surfaceDue =
        policy.surfaces === undefined || current().surfaces === undefined
          ? null
          : dueSurfaceCrossings(policy.surfaces, current().surfaces!, policy.environment, hold());
      const surfaceTime =
        surfaceDue !== null && surfaceDue.time <= target ? surfaceDue.time : undefined;
      // Surface crossings run after the instant's physical causes and before its processes.
      const surfaceOrProcess =
        surfaceTime !== undefined && (processTime === undefined || surfaceTime <= processTime)
          ? surfaceTime
          : processTime;
      const materials = current().elements;
      const elementTime =
        materials && ((materials.integratedAt + materials.intervalMs) as SimTimeMs);
      const physicalHeldTime =
        elementTime !== undefined &&
        elementTime <= target &&
        (surfaceOrProcess === undefined || elementTime < surfaceOrProcess)
          ? elementTime
          : surfaceOrProcess;
      // At one instant deadlines pass first, then orders go on, and then what is physical runs.
      const goingTime =
        deadlineTime !== undefined && (orderTime === undefined || deadlineTime <= orderTime)
          ? deadlineTime
          : orderTime;
      const ordinaryTime =
        goingTime !== undefined && (physicalHeldTime === undefined || goingTime < physicalHeldTime)
          ? goingTime
          : physicalHeldTime;
      const danger = dangerDue?.(current(), target);
      const heldTime =
        danger && (ordinaryTime === undefined || danger.time < ordinaryTime)
          ? danger.time
          : ordinaryTime;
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
      const queue = processQueue();
      const first = queue[0];
      // After a full drain the systems already stand at this instant. For
      // simultaneous decisions the world owns the sorted tail, so dispatch
      // only the head instead of hashing a continuation we never consume.
      let drain =
        drained === engine &&
        first?.dueAt === cursor &&
        cursor <= limit &&
        !queue.some((item) => item.supersedes !== undefined)
          ? { time: cursor, groups: [], dispatched: dispatchWorldDecision(first), commit() {} }
          : engine.drain(queue, limit, Math.max(1, payload.maxEvents - context.eventCount()));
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
        if (!emitGroup(group, lifeTime, danger?.time === group.time ? danger.changes : [])) {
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
        // An arrival, an offer that lost its goods, or an entry whose dwell falls due within this
        // drain, restarts the drain here.
        if (
          arrivedActors.length > 0 ||
          tradesEnd() ||
          (armedDue !== undefined && armedDue <= drain.time)
        ) {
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
      drained = engine;
      if (drain.time > cursor) cursor = drain.time;
      const item =
        drain.dispatched === undefined
          ? undefined
          : schedules.find((candidate) => candidate.id === drain.dispatched?.scheduleId);
      if (item === undefined) {
        if (goingTime !== undefined && drain.time === goingTime) {
          const held = current().claims;
          const fired =
            goingTime === deadlineTime
              ? fireDeliveries(goingTime) &&
                fireProposals(goingTime, goingTime === reconsiderAt) &&
                firePromises(goingTime) &&
                fireClaims(goingTime) &&
                fireTrades(goingTime)
              : fireOrders(goingTime) && fireSearches(goingTime) && fireRounds(goingTime);
          if (current().claims !== held) {
            // A crop may have restarted: its growth, and what others chose of its food, changed.
            redecideImpossible(goingTime);
            engine = run = buildRun();
          }
          if (!fired) {
            complete = false;
            break;
          }
          if (shelterChanged) {
            redecideImpossible(goingTime);
            engine = run = buildRun();
            shelterChanged = false;
          }
          continue;
        }
        // Weather and arrivals at this time have settled. Stop before decisions can move fuel.
        if (materials && elementTime !== undefined && drain.time === elementTime) {
          if (context.eventCount() >= payload.maxEvents) {
            complete = false;
            break;
          }
          const planExposure = (state: WorldState) => {
            const wet = advanceWaters(state, materials);
            const at = { ...state, simulationTime: elementTime, elements: wet };
            const map = input.search?.map;
            const criticalHealth = policy.wellbeing?.criticalHealth;
            const water =
              map?.playerNeeds?.harmSteps?.deepWater &&
              criticalHealth !== undefined &&
              wet.waters?.some(
                (body, i) => body.level >= body.deepAt && materials.waters![i]!.level < body.deepAt,
              )
                ? settleHarm(
                    at,
                    map,
                    { kind: "deepWater", before: state },
                    ("water-" + state.revision) as EventId,
                    criticalHealth,
                  )
                : undefined;
            const waterHarm =
              water?.ok && water.changes.length
                ? { changes: water.changes, criticalHealth: criticalHealth! }
                : undefined;
            const exposed = water?.ok ? water.state : at;
            const exposure = structuralExposure(
              exposed,
              policy,
              elementScene(exposed, policy),
              map,
            );
            const step = advanceElements(
              worldElementRules(wet),
              wet,
              exposure.scene,
              exposed,
              policy,
              materials.integratedAt,
            );
            if (!step?.ok) invalid("state.elements");
            const records = exposure.finish?.(step.elements) ?? [];
            const refusal = water && !water.ok ? water.reason : exposure.refusal?.();
            return { wet, waterHarm, exposure, step, records, refusal };
          };
          let plan = planExposure(current());
          // Close intervals before losing shelter or taking either kind of injury.
          const victims = new Set<ObjectId>();
          for (const contact of [plan.waterHarm, ...plan.records.map((r) => r.damage?.harm)])
            for (const { target } of contact?.changes ?? [])
              if ("objectId" in target) victims.add(target.objectId);
          const sheltered = plan.records.length ? (plan.exposure.uncovered?.() ?? []) : [];
          for (const actor of sheltered) victims.add(actor.objectId);
          const uncovered =
            victims.size > sheltered.length
              ? current().entities.filter((e) => victims.has(e.objectId))
              : sheltered;
          const plants = new Set(uncovered.length ? pendingPlants(elementTime) : []);
          const integrations = uncovered.reduce(
            (count, actor) =>
              count + integrationEvents(actor, elementTime) + Number(plants.has(actor.objectId)),
            0,
          );
          // A continuation may stop before this exposure, never between ash and its falls.
          if (context.eventCount() + integrations + 1 + plan.records.length > payload.maxEvents) {
            if (!context.eventCount()) invalid("payload.maxEvents");
            complete = false;
            break;
          }
          for (const actor of uncovered) {
            integrateActor(actor, elementTime);
            if (plants.has(actor.objectId)) integratePlant(actor.objectId, elementTime);
          }
          if (integrations && (plan.waterHarm || plan.records.some((r) => r.damage?.harm)))
            plan = planExposure(current());
          const { wet, step, exposure, records, waterHarm } = plan;
          emit({
            ...event("elements.changed", elementTime, {
              ...step.elements,
              ...(plan.refusal && { refusal: plan.refusal }),
              ...(step.exposures && { exposures: step.exposures }),
              changes: exposure.changes?.(step.changes) ?? step.changes,
              ...(wet.waters && { levels: wet.waters.map((b) => b.level) }),
            }),
            ...(waterHarm && { waterHarm }),
          });
          for (const record of records) emit(event("structure.damaged", elementTime, record));
          if (records.length) {
            redecideImpossible(elementTime);
            engine = run = buildRun();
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
      // A conversation, shared lift or holding agreement defers the next choice.
      const waitingUntil = exchangeUntil(dueActor.objectId, item.dueAt);
      if (waitingUntil !== undefined) {
        const usual = item.dueAt + policy.decisionIntervalMs;
        reschedule(item, (waitingUntil < usual ? waitingUntil : usual) as SimTimeMs);
        dispatched += 1;
        if (spec.scheduled !== undefined) {
          finished = true;
          break;
        }
        continue;
      }
      const resident = workResident(policy, dueActor.objectId) !== undefined;
      needRoom(dueActor.spaceId, !resident);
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
      let passage: ReturnType<typeof workWalk>;
      const rest = viewActor.actor!.meters.some((m) => m.relief === "rest" && m.value > 0)
        ? relieved(viewActor.actor!, "rest", 1)
        : undefined;
      const changedComfort =
        wellbeingPolicy && rest && deriveComfort(viewActor.actor!).comfort !== rest.derived.comfort;
      let resting = false;
      if (utilityPolicy === undefined) {
        const trial = chooseRoutine(view, viewActor, item.dueAt, policy);
        resting = !!rest && trial.selectedAction.kind === "rest";
        if (!resting && sameAction(trial.selectedAction, viewActor.selectedAction))
          unchanged = trial;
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
          input.exploreOutcome,
          input.keepsSpot?.(viewActor),
          shopView,
        );
        selection = trial;
        if (trial.work?.destination)
          passage = workWalk(view, viewActor, trial.work.destination, item.dueAt);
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
        resting = !!rest && trial.trace.selectedAction.kind === "rest";
        if (
          !resting &&
          !trial.workSites &&
          (trial.work?.inPlace !== true || (trial.work.destination && !passage)) &&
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
          (passage?.walk.events.length ??
            (trial.work?.command && trial.work.inPlace ? MAX_WORK_EVENTS : 0)) +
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
      if (resting && rest) decisionSize += rest.relieve.length + (changedComfort ? 1 : 0);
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
          input.exploreOutcome,
          input.keepsSpot?.(currentActor),
          shopView,
        );
        selection = scoring;
        routineRandom = scoring.randomState;
        nextDecisionDelay = scoring.nextDecisionDelay ?? policy.decisionIntervalMs;
        emit(
          event("routine.selected", item.dueAt, {
            objectId: actor.objectId,
            action: scoring.trace.selectedAction,
            ...(scoring.workSites && { workSites: scoring.workSites }),
            ...(scoring.work &&
              (scoring.work.errand || currentActor.errand) && {
                errand: scoring.work.errand ?? null,
              }),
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
        if (passage && scoring.work?.destination) {
          for (const move of passage.walk.events) emit(move);
          for (const change of passage.walk.scheduleMutations)
            if (change.kind === "cancel") {
              schedules = cancelSchedule(schedules, change.scheduleId);
              scheduleMutations.push(change);
            }
          if (passage.delay > nextDecisionDelay) nextDecisionDelay = passage.delay;
          shelterChanged = true;
        }
        const worked =
          scoring.work?.inPlace === true &&
          scoring.work.command &&
          performWork(actor.objectId, scoring.work.command, commandId);
        decision = Object.freeze({
          ...scoring.trace,
          outcomeLinks: Object.freeze([
            ...plan.links,
            ...(worked ? [`work:${scoring.work!.command!.type}:${commandId}`] : []),
          ]),
        });
        if (shelterChanged || worked) {
          engine = run = buildRun();
          shelterChanged = false;
        } else refreshRun(engine, [actor.objectId]);
      }
      if (resting && rest) {
        const objectId = actor.objectId;
        for (const relief of rest.relieve)
          emit(
            event("needs.relieved", item.dueAt, {
              objectId,
              ...relief,
              sourceObjectId: objectId,
              quantity: 1,
              planId: item.id,
            }),
          );
        if (changedComfort)
          emit(event("comfort.changed", item.dueAt, { objectId, ...rest.derived }));
        refreshRun(engine, [objectId]);
      }
      if (selection?.live) utilityDecisions.push(selection.live);
      if (input.retainUtilityInputs && utilityPolicy !== undefined) {
        manifest ??= withoutDealEvidence(pack);
        utilityInputs.push({
          schemaVersion: 1,
          evaluator: { name: UTILITY_SCORER, version: UTILITY_SCORER_VERSION },
          manifest,
          state: withoutHoldings(scoringState),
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
          ...(shopView && resident && { shopView }),
          ...(input.keepsSpot?.(actor) && { keepsSpot: true as const }),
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
    if (actor.actor === undefined || !active(actor) || utilityPolicy === undefined)
      invalid("input.attribution.effectiveActorId");
    if (busy(actor.objectId) || waitingToReturn(current(), actor.objectId))
      throw new RefusalSignal(refusal("precondition-failed", "input.attribution.effectiveActorId"));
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
        isAsh(current(), target.objectId) ||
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
     * integrated first under the shelter it was in (a resident's needs and wellbeing, a plant's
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
      else if (actor.actor !== undefined) refreshRun(run, [actor.objectId]);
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
        context.eventCount() +
          perActor * (idleInputs.get(input)?.count ?? livingActorsOf(current()).length) +
          plantTotal +
          1 >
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
  // Only a completed live leg has a committed engine position. Other timed systems
  // may affect residents independently, so keep their ordinary place and barriers.
  function residentDeadline() {
    if (
      !complete ||
      !executing.place ||
      idleInputs.has(input) ||
      !run?.residentDeadline ||
      !payload.lazy ||
      spec.type !== "world.advance" ||
      declared.ecology ||
      declared.surfaces ||
      declared.elements ||
      dangerDue ||
      declared.processes?.length ||
      declared.orders?.length ||
      declared.deliveries?.length ||
      declared.promises?.length ||
      declared.trades?.length ||
      declared.claims?.length ||
      declared.commons?.proposals.length ||
      schedules.some((item) => isDwellItem(item) || !Object.isFrozen(item.payload))
    )
      return;
    const learned = input.learnedCognition;
    if (
      learned &&
      (!Object.isFrozen(learned) ||
        Object.keys(learned).some((key) => !["source", "schemaVersion", "entries"].includes(key)) ||
        !Object.isFrozen(learned.entries) ||
        !learned.entries.every((entry) => Object.isFrozen(entry)))
    )
      return;
    let at = schedules[0]?.dueAt ?? (MAX_TIME as SimTimeMs);
    // The next caller may release a busy resident. An unstarted round can also
    // belong to a character outside this place (one without a decision queue).
    const cursors = new Set<string>();
    for (const cursor of declared.residentRounds ?? []) {
      cursors.add(cursor.actorId);
      const nextAt = roundDeadline(cursor);
      if (nextAt !== null && nextAt < at) at = nextAt;
    }
    for (const round of input.search?.map.residentRounds ?? []) {
      if (cursors.has(round.actorId)) continue;
      const first = BigInt(round.intervalMs);
      if (first < at) at = first as SimTimeMs;
    }
    for (const { nextAt } of declared.pursuits ?? [])
      if (nextAt !== null && nextAt < at) at = nextAt;
    const steady =
      !environment ||
      !environment.weatherSegments ||
      environment.weatherSegments.every(
        (segment) => (segment.rainIntensity ?? 0) === declared.weather.rainIntensity,
      );
    if (!steady && declared.environment && declared.environment.nextWeatherBoundary < at)
      at = declared.environment.nextWeatherBoundary;
    if (lifecyclePolicy && declared.lifecycle) {
      const life = nextLifecycleTime(
        lifecyclePolicy,
        declared.lifecycle,
        archetypesNow(),
        declared.simulationTime,
      );
      if (life !== undefined && life < at) at = life as SimTimeMs;
    }
    return { at: run.residentDeadline(at, steady), reserve: perActor * schedules.length + 1 };
  }
  const deadline = residentDeadline();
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
  // Only a continuation names it, and only a stopped call has one.
  const inputIdentity = complete ? "" : spec.inputIdentity(keptRandom);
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
      ...(deadline ? { deadline } : {}),
      schedules,
      complete,
      stage,
      inputIdentity,
      ...(utilityDecisions.length ? { utilityDecisions: Object.freeze(utilityDecisions) } : {}),
      ...(utilityInputs.length ? { utilityInputs: Object.freeze(utilityInputs) } : {}),
    }),
  });
}
