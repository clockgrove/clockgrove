import type { ContainmentPayload, WorldState } from "@clockgrove/domain";
import { isAsh } from "../visitor/ash.js";
import { active } from "./things.js";

export function transferReferencePath(
  state: WorldState,
  payload: ContainmentPayload<"resource.transfer">,
): string | undefined {
  for (const key of ["fromObjectId", "toObjectId"] as const) {
    const entity = state.entities.find((entry) => entry.objectId === payload[key]);
    if (entity === undefined || isAsh(state, entity.objectId) || !active(entity))
      return `payload.${key}`;
  }
  return undefined;
}
export function transferAvailablePath(
  state: WorldState,
  payload: ContainmentPayload<"resource.transfer">,
): string | undefined {
  const source = state.entities.find((entry) => entry.objectId === payload.fromObjectId)!;
  if (source.resource?.kind !== payload.kind) return "payload.kind";
  if (source.resource.quantity < payload.quantity) return "payload.quantity";
  if (payload.fromObjectId === payload.toObjectId) return "payload.toObjectId";
  const target = state.entities.find((entry) => entry.objectId === payload.toObjectId)!;
  if (target.resource?.kind !== payload.kind) return "payload.kind";
  if (target.resource.quantity > Number.MAX_SAFE_INTEGER - payload.quantity)
    return "payload.quantity";
  return undefined;
}
export function transferBatchPath(
  state: WorldState,
  payload: ContainmentPayload<"resource.transfer">,
): string | undefined {
  return state.ecology?.perishables.some((entry) => entry.objectId === payload.toObjectId) ===
    true &&
    (state.entities.find((entry) => entry.objectId === payload.toObjectId)?.resource?.quantity ??
      0) > 0
    ? "payload.toObjectId"
    : undefined;
}
