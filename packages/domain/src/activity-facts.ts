// package-export: *

import type { ActivityCondition } from "./activity-condition.js";
import { physicalWorldState, type WorldEntity, type WorldState } from "./world.js";

/** Absent facts and mismatched types never satisfy a condition, including inequality. */
export function meetsActivityCondition(
  state: WorldState,
  actor: WorldEntity,
  target: WorldEntity | undefined,
  { source, path, op, value }: ActivityCondition,
): boolean {
  let actual: unknown =
    source === "world"
      ? physicalWorldState(state)
      : source === "actor"
        ? actor
        : source === "target"
          ? target
          : state.entities.find((item) => item.objectId === source.objectId);
  for (const key of path) {
    if (!actual || typeof actual !== "object" || !Object.hasOwn(actual, key)) return false;
    actual = (actual as Record<string, unknown>)[key];
  }
  const expected =
    typeof actual === "bigint" && typeof value === "string" && /^(?:0|-?[1-9][0-9]*)$/u.test(value)
      ? BigInt(value)
      : value;
  if (
    typeof actual !== typeof expected ||
    (typeof actual !== "number" &&
      typeof actual !== "string" &&
      typeof actual !== "boolean" &&
      typeof actual !== "bigint")
  )
    return false;
  switch (op) {
    case "eq":
      return actual === expected;
    case "ne":
      return actual !== expected;
    case "gt":
      return actual > expected;
    case "lt":
      return actual < expected;
    case "gte":
      return actual >= expected;
    case "lte":
      return actual <= expected;
  }
}
