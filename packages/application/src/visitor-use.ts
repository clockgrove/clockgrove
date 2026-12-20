import { createWorldState, type WorldState } from "@clockgrove/domain";
import { replayVisitorUse, type VisitorUseTransition } from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "./partition-state.js";

export type VisitorUsePayload = Omit<VisitorUseTransition, "personaId"> & {
  readonly confirmed?: true;
  readonly revision: string;
  readonly simulationTime: string;
};

export function replayRecordedUse(state: WorldState, payload: unknown): WorldState {
  const use = payload as VisitorUsePayload;
  if (
    use.revision !== (state.revision + 1n).toString() ||
    BigInt(use.simulationTime) < state.simulationTime
  )
    throw new PartitionStateIntegrityError("revision-mismatch");
  return createWorldState({
    ...replayVisitorUse(state, use),
    revision: state.revision + 1n,
    simulationTime: BigInt(use.simulationTime) as WorldState["simulationTime"],
  });
}
