import type { WorldEntity, WorldState } from "@clockgrove/domain";
import { visibleInjury } from "./damage-matter.js";
import { describeUseCondition } from "./effects.js";
import type { CarryingMap } from "./loads.js";
import { ASH_DESCRIPTION, visitorItemById } from "./things.js";

/** Ash replaces the original thing. Otherwise damage and fire can both be apparent. */
export function visitorCondition(
  policy: CarryingMap,
  state: WorldState,
  thing: WorldEntity,
  lampLit = false,
) {
  const reading = state.elements?.things[thing.objectId];
  if (reading?.ash)
    return {
      ash: ASH_DESCRIPTION,
      lit: false,
      burning: false,
      condition: undefined,
      injury: undefined,
    };
  const fire = reading?.heat === "burning" && !policy.secretElements?.has(thing.objectId);
  const lit = lampLit || !!thing.burning;
  return {
    ...visibleInjury(policy, thing),
    lit: lit || fire,
    burning:
      fire ||
      (lit &&
        (visitorItemById(policy, thing.objectId)?.light?.flame ?? thing.light?.flame ?? true)),
  };
}

export function describeCondition(
  description: string,
  { ash, injury, condition }: ReturnType<typeof visitorCondition>,
) {
  return ash ?? description + (injury ? ` It is ${injury}.` : "") + describeUseCondition(condition);
}
