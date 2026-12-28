import { parseStallFact, type WorldState } from "@clockgrove/domain";
import { applyStallFact, payForService } from "@clockgrove/kernel";
import { PartitionStateIntegrityError } from "../partition-state.js";
import type { VisitorAct } from "./act.js";
import { handsMap } from "./mobility.js";

export function completedService(
  act: VisitorAct,
  state: WorldState,
  kind: "mend" | "plot-water",
  targetId: string,
) {
  return payForService(
    act.behavior.policy,
    handsMap(act.installed),
    { ...act.current, state },
    act,
    kind,
    targetId,
  );
}

export function replayWage(state: WorldState, payload: unknown, worker: string | undefined) {
  if (!payload || typeof payload !== "object" || !("wage" in payload)) return state;
  const wage = parseStallFact(payload.wage);
  if (wage?.action !== "shop-service" || wage.personaId !== worker)
    throw new PartitionStateIntegrityError("malformed-document");
  return applyStallFact(state, wage);
}
