import type { WorldEntity, WorldState } from "@clockgrove/domain";
import { visibleInjury } from "./damage-matter.js";
import { describeUseCondition } from "./effects.js";
import type { CarryingMap } from "./loads.js";
import { ASH_DESCRIPTION } from "./things.js";

/** Ash replaces the original thing. Otherwise damage and fire can both be apparent. */
export function visitorCondition(
  policy: CarryingMap,
  state: WorldState,
  thing: WorldEntity,
  lit = thing.burning,
) {
  const reading = state.elements?.things[thing.objectId];
  if (reading?.ash) return { ash: ASH_DESCRIPTION, burning: false };
  return {
    ...visibleInjury(policy, thing),
    burning: !!lit || (reading?.heat === "burning" && !policy.secretElements?.has(thing.objectId)),
  };
}

export function describeCondition(
  description: string,
  { ash, injury, condition }: ReturnType<typeof visitorCondition>,
) {
  return ash ?? description + (injury ? ` It is ${injury}.` : "") + describeUseCondition(condition);
}
