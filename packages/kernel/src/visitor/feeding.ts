import type { ObjectId } from "@clockgrove/contracts";
import {
  deriveComfort,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { worldContinuousAt } from "../world/continuous.js";

type FedType = "needs.changed" | "wellbeing.integrated" | "needs.relieved" | "comfort.changed";

/** What feeding someone did to them, as the world's own events tell it. */
export type FedEvent = {
  readonly [Type in FedType]: {
    readonly type: Type;
    readonly payload: Extract<WorldEvent, { type: Type }>["payload"];
  };
}[FedType];

/** The eater's needs brought to now, then the food's relief, as an arrival at food records it. */
// package-export
export function mealRelief(
  state: WorldState,
  behavior: WorldBehaviorPolicy,
  eater: WorldEntity,
  foodId: ObjectId,
  feeds: number,
  need: "hunger" | "thirst" = "hunger",
): FedEvent[] | undefined {
  if (!eater.needs) return [];
  const { objectId } = eater;
  const at = state.simulationTime;
  const now = worldContinuousAt(state, behavior, at, new Set([objectId]));
  const needs = now.needs[0]!.needs;
  const level = need === "hunger" ? needs.hunger : now.wellbeing[0]?.thirst;
  if (!level) return undefined;
  const value = Math.max(0, level - feeds);
  const events: FedEvent[] = [{ type: "needs.changed", payload: { objectId, ...needs } }];
  const entry = state.wellbeing?.entries.find((each) => each.objectId === objectId);
  const well = now.wellbeing[0];
  if (well) events.push({ type: "wellbeing.integrated", payload: { ...well, integratedAt: at } });
  events.push({
    type: "needs.relieved",
    payload: {
      objectId,
      need,
      sourceObjectId: foodId,
      quantity: 1,
      value,
      planId: `fed:${foodId}`,
    },
  });
  if (well && entry && behavior.environment && behavior.wellbeing) {
    const { comfort, causes } = deriveComfort(behavior.environment, behavior.wellbeing, {
      hunger: need === "hunger" ? value : needs.hunger,
      thirst: need === "thirst" ? value : well.thirst,
      wetness: needs.wetness,
    });
    if (comfort !== entry.comfort)
      events.push({ type: "comfort.changed", payload: { objectId, comfort, causes } });
  }
  return events;
}
