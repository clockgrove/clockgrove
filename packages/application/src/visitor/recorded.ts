import { createWorldState, type WorldState } from "@clockgrove/domain";
import { PartitionStateIntegrityError } from "../partition-state.js";
import type { PerceiveRecorded, RecordedVisitorEvent } from "./family.js";

/**
 * Perceives at the recorded event's time, as live did, without advancing physical state.
 */
export function atRecordedTime(
  event: RecordedVisitorEvent,
  perceive: PerceiveRecorded,
): PerceiveRecorded {
  if (event.simulationTime === undefined)
    throw new PartitionStateIntegrityError("malformed-document");
  const simulationTime = BigInt(event.simulationTime) as WorldState["simulationTime"];
  return (state, policy, options) => {
    if (simulationTime < state.simulationTime)
      throw new PartitionStateIntegrityError("revision-mismatch");
    return perceive(createWorldState({ ...state, simulationTime }), policy, options);
  };
}
