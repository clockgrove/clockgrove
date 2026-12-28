import type { DeterministicIdSource, ObjectId, ScheduleId, SimTimeMs } from "@clockgrove/contracts";
import {
  createWorldState,
  validateWorldBehaviorPack,
  type WorldBehaviorPack,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { createDeterministicIdSource } from "../deterministic-id.js";
import {
  CATCH_UP_ENGINE_VERSION,
  type CatchUpRegistry,
  catchUpSchedules,
} from "../scheduler/catch-up.js";
import { createScheduleQueue, type ScheduledItem, type ScheduleQueue } from "../scheduler.js";
import { isDwellItem, validateDwellItem } from "../spatial/dwell.js";
import { createDecisionRegistry } from "../systems/environment/run.js";
import type { ScheduledKernelInput } from "../transition.js";
import type { WorldScheduledPayload } from "./input.js";
import { livingActorsOf } from "./things.js";

/** Initializes explicit, owned scheduling state; callers retain it alongside the physical projection. */
export function createWorldSchedules(
  state: WorldState,
  pack: WorldBehaviorPack,
  ids: DeterministicIdSource,
): ScheduleQueue<WorldScheduledPayload> {
  const canonical = createWorldState(state);
  validateWorldBehaviorPack(pack);
  return createScheduleQueue(
    livingActorsOf(canonical).map((entity, index) => {
      const source = createDeterministicIdSource({ ...ids.seed, eventIndex: index });
      return decisionSchedule(
        canonical,
        entity.objectId,
        source.next("ScheduleId"),
        canonical.simulationTime,
      );
    }),
  );
}

/** Full-input validation that precedes the registry-driven checks; refusals are `invalid-input`. */
let decisionRegistry: CatchUpRegistry | undefined;

/**
 * The scheduled input the catch-up engine dispatches for one `world.decision` item: the exact
 * `ScheduledKernelInput` (and engine command id) a caller must present to `executeWorldKernel`.
 */
export function dispatchWorldDecision(
  item: ScheduledItem<WorldScheduledPayload>,
): ScheduledKernelInput<"world.decision", WorldScheduledPayload> {
  decisionRegistry ??= createDecisionRegistry([]);
  const outcome = catchUpSchedules(decisionRegistry, {
    engineVersion: CATCH_UP_ENGINE_VERSION,
    queue: [item],
    start: item.dueAt,
    target: item.dueAt,
    budget: 1,
    cursor: null,
    systems: [],
    results: [],
  });
  const dispatched = outcome.ok ? outcome.result.dispatched[0] : undefined;
  if (dispatched === undefined) throw new RangeError("the decision item cannot be dispatched");
  return dispatched as ScheduledKernelInput<"world.decision", WorldScheduledPayload>;
}

export function decisionSchedule(
  state: WorldState,
  objectId: ObjectId,
  id: ScheduleId,
  dueAt: SimTimeMs,
): ScheduledItem<WorldScheduledPayload> {
  return Object.freeze({
    id,
    tenantId: state.tenantId,
    worldId: state.worldId,
    timelineId: state.timelineId,
    ownerPartitionId: state.partitionId,
    dueAt,
    priority: 10,
    tieBreakKey: objectId,
    kind: "world.decision",
    payloadVersion: 1,
    payload: Object.freeze({ schemaVersion: 1, objectId }),
    idempotencyKey: `${id}:${dueAt}`,
    catchUpClass: "exact",
  });
}
/** The queue's items for the actors of one place, as that place's own. */
export function schedulesOfPlace(
  schedules: ScheduleQueue<WorldScheduledPayload>,
  state: WorldState,
): ScheduleQueue<WorldScheduledPayload> {
  const here = new Set<string>(state.entities.map(({ objectId }) => objectId));
  return createScheduleQueue(
    schedules
      .filter(({ payload }) => here.has(payload.objectId))
      .map((item) => ({ ...item, ownerPartitionId: state.partitionId })),
  );
}

/** The `world.decision` items of a queue, in queue order: everything but remain-in-region dwells. */
export function decisionsOf<T>(schedules: ScheduleQueue<T>): ScheduleQueue<T> {
  return schedules.filter((item) => !isDwellItem(item));
}
export function validateDecisionQueue(
  state: WorldState,
  schedules: ScheduleQueue<WorldScheduledPayload>,
  actors: readonly WorldEntity[] | Set<string>,
  allowHeldDecisions = false,
): void {
  // On a place, `state` holds every actor and every thing a scheduled item names (`commonSeeds`),
  // so the whole queue is checked against the whole world's actors.
  const decisions = decisionsOf(schedules);
  const actorIds = actors instanceof Set ? actors : new Set(actors.map((actor) => actor.objectId));
  if (
    decisions.length !== actorIds.size ||
    new Set(decisions.map((item) => item.payload.objectId)).size !== actorIds.size
  )
    throw new RangeError("each actor needs exactly one owned decision schedule");
  for (const item of schedules) {
    if (
      isDwellItem(item) &&
      item.tenantId === state.tenantId &&
      item.worldId === state.worldId &&
      item.timelineId === state.timelineId &&
      item.ownerPartitionId === state.partitionId
    ) {
      validateDwellItem(state, item);
      continue;
    }
    if (
      item.tenantId !== state.tenantId ||
      item.worldId !== state.worldId ||
      item.timelineId !== state.timelineId ||
      item.ownerPartitionId !== state.partitionId ||
      item.kind !== "world.decision" ||
      item.payloadVersion !== 1 ||
      item.payload.schemaVersion !== 1 ||
      item.catchUpClass !== "exact" ||
      (!allowHeldDecisions && item.dueAt < state.simulationTime) ||
      !actorIds.has(item.payload.objectId)
    )
      throw new RangeError("unsupported or foreign scheduled input");
  }
}
