import { exactRecord, fail, literal, text } from "../spatial/parse.js";
import { parseSpatialRegion, type SpatialRegion } from "../spatial/region.js";
import type { WorldState } from "../world.js";

export type AuthoredSpaceChange =
  | Readonly<{ action: "create" | "update"; region: SpatialRegion }>
  | Readonly<{ action: "remove"; regionId: string }>;

export function decodeAuthoredSpace(
  action: AuthoredSpaceChange["action"],
  payload: unknown,
): AuthoredSpaceChange {
  const keys = ["schemaVersion", "opId", "target", "action", "id"];
  if (action === "create") keys.push("symbol");
  if (action !== "remove") keys.push("region");
  const p = exactRecord(payload, "payload", keys);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.action, "payload.action", action);
  literal(p.target, "payload.target", "space");
  text(p.opId, "payload.opId");
  if (action === "create" && p.symbol !== null) text(p.symbol, "payload.symbol");
  const id =
    action === "create"
      ? text(p.id, "payload.id")
      : text(exactRecord(p.id, "payload.id", ["id"]).id, "payload.id.id");
  if (action === "remove") return { action, regionId: id };
  const region = parseSpatialRegion(p.region, "payload.region");
  if (region.regionId !== id) return fail("payload.region.regionId", "must match the space ID");
  return { action, region };
}

export function applyAuthoredSpace(state: WorldState, change: AuthoredSpaceChange) {
  const regions = state.spatialRegions ?? [];
  const id = change.action === "remove" ? change.regionId : change.region.regionId;
  const occupied = state.entities.some(({ spaceId }) => spaceId === id);
  const exists = occupied || regions.some(({ regionId }) => regionId === id);
  if (change.action === "create" && exists) return fail("payload.id", "space already exists");
  if (change.action !== "create" && !exists) return fail("payload.id", "space does not exist");
  if (change.action === "remove" && occupied) return fail("payload.id", "space is still occupied");
  const others = regions.filter(({ regionId }) => regionId !== id);
  return change.action === "remove" ? others : [...others, change.region];
}

export function decodeAuthoredRain(payload: unknown): number {
  const p = exactRecord(payload, "payload", [
    "schemaVersion",
    "opId",
    "action",
    "kind",
    "field",
    "value",
  ]);
  literal(p.schemaVersion, "payload.schemaVersion", 1);
  literal(p.action, "payload.action", "seed");
  literal(p.kind, "payload.kind", "environment");
  literal(p.field, "payload.field", "weather.rainIntensity");
  text(p.opId, "payload.opId");
  if (
    typeof p.value !== "number" ||
    !Number.isSafeInteger(p.value) ||
    p.value < 0 ||
    p.value > 10_000
  )
    return fail("payload.value", "rain intensity must be in basis points");
  return p.value;
}
