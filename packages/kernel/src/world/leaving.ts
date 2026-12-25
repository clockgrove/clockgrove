import type { ObjectId } from "@clockgrove/contracts";
import {
  type CharacterEventData,
  exchangesBrokenOff,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { RefusalSignal, refusal } from "../execute/refusal.js";
import { cancelSchedule } from "../scheduler.js";
import { dwellChanges } from "../spatial/dwell.js";
import { neededUntilNow } from "./continuous.js";
import type { WorldContext, WorldKernelResult } from "./input.js";
import { executeWorldKernel } from "./nested.js";
import { physicalEmitter } from "./results.js";

export const refuse = (path: string, check?: string): never => {
  throw new RefusalSignal(refusal("precondition-failed", path, check));
};

export const findThing = (state: WorldState, id: string): WorldEntity | undefined =>
  state.entities.find((entity) => entity.objectId === id);

/** The queue as it stands within an act, and how it came to. */
export interface QueueChanges {
  schedules: WorldKernelResult["schedules"];
  readonly scheduleMutations: WorldKernelResult["scheduleMutations"][number][];
}

/** Whether `moving` can go as one: nobody shelters in what leaves, or leaves from inside what stays. */
export function goesAsOne(state: WorldState, moving: ReadonlySet<string>): boolean {
  return !state.entities.some(({ objectId: id, locationId, containment }) =>
    moving.has(id)
      ? containment?.containerId !== undefined && !moving.has(containment.containerId)
      : locationId !== undefined && moving.has(locationId),
  );
}

/**
 * Ends what `moving` have open where they stand, before they leave it: walks, theirs and those of
 * whoever is walking to something that goes; what the room did to them; and their talks.
 */
export function settleLeaving(
  context: WorldContext,
  moving: ReadonlySet<string>,
  goer: { readonly objectId: ObjectId; readonly reason: string },
): QueueChanges {
  const { state, command, input } = context;
  const changes: QueueChanges = { schedules: input.schedules, scheduleMutations: [] };
  const walkers = state.entities.filter(
    (entity) =>
      entity.movement?.status === "active" &&
      (moving.has(entity.objectId) || moving.has(entity.selectedAction?.targetObjectId ?? "")),
  );
  for (const walker of walkers) {
    const working = context.workingState();
    const stopped = executeWorldKernel({
      ...input,
      partition: { ...input.partition, revision: working.revision, state: working },
      schedules: changes.schedules,
      input: {
        kind: "command",
        command: {
          ...command,
          expected: { partitionRevision: working.revision },
          type: "movement.interrupt",
          payload: { schemaVersion: 1, objectId: walker.objectId, at: state.simulationTime },
        },
      },
    });
    if (!stopped.ok) throw new RefusalSignal(stopped.error);
    for (const event of stopped.result.events) context.emit(event);
    changes.schedules = stopped.result.schedules;
    changes.scheduleMutations.push(...stopped.result.scheduleMutations);
  }
  for (const settled of neededUntilNow(context.workingState(), input.pack.pack.policy, moving))
    physicalEmitter(context)(settled);
  const emit = physicalEmitter(context) as (event: CharacterEventData) => void;
  exchangesBrokenOff(state, moving, goer).forEach(emit);
  return changes;
}

/** Time `moving` spent in the regions of the room they left counts no further. */
export function endDwells(
  context: WorldContext,
  changes: QueueChanges,
  moving: ReadonlySet<string>,
  type: "character.arrived" | "object.retired",
): void {
  const { simulationTime } = context.state;
  for (const id of moving as ReadonlySet<ObjectId>)
    for (const change of dwellChanges(changes.schedules, context.workingState(), {
      type,
      payload: { objectId: id },
      simulationTime,
    })) {
      changes.scheduleMutations.push(change);
      changes.schedules = cancelSchedule(changes.schedules, change.scheduleId);
    }
}
