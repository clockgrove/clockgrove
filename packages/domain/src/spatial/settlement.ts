// package-export: *

import type { AttributionEnvelope } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { type ContainmentPayload, settlementSchema } from "../commands/containment-commands.js";
import { findEntity, withEntities } from "../entity-list.js";
import { fixedPoint, type SemanticPose } from "../spatial.js";
import type { WorldEntity, WorldState } from "../world.js";
import { separated, walkingOrigin } from "./origin.js";
import { portalSides } from "./portal.js";
import { sameCoordinates } from "./reduce.js";
import { regionContains } from "./region.js";

type Settlement = Omit<ContainmentPayload<"object.move_within_space">, "schemaVersion">;
export interface SettlementEventData {
  readonly type: "object.settled";
  readonly payload: Settlement;
}

/** Check the same placement and participant identity at command time and replay. */
export function planSettlement(
  state: WorldState,
  { objectId, pose }: Settlement,
  attribution: AttributionEnvelope,
): { ok: true; entity: WorldEntity } | { ok: false; path: string } {
  const { principalId, personaId, effectiveActorId } = attribution;
  if (!principalId || effectiveActorId !== (personaId ?? principalId))
    return { ok: false, path: "attribution.effectiveActorId" };
  const entity = findEntity(state.entities, objectId);
  if (
    !entity?.physics?.movable ||
    (entity.lifecycle && entity.lifecycle.status !== "active") ||
    entity.movement?.status === "active" ||
    entity.containment?.containerId !== undefined ||
    state.entities.some(
      (other) => other.locationId === objectId || other.containment?.containerId === objectId,
    )
  )
    return { ok: false, path: "payload.objectId" };
  if (
    pose.frameId !== entity.pose.frameId ||
    pose.frameVersion !== entity.pose.frameVersion ||
    pose.coordinates.length !== entity.pose.coordinates.length
  )
    return { ok: false, path: "payload.pose" };
  const [x, y, z] = pose.coordinates;
  const axis = (value: string) => fixedPoint(BigInt(value));
  const coordinates: SemanticPose["coordinates"] =
    z === undefined ? [axis(x), axis(y)] : [axis(x), axis(y), axis(z)];
  const regions = state.spatialRegions?.filter(
    (region) => region.frameId === pose.frameId && region.frameVersion === pose.frameVersion,
  );
  if (regions?.length && !regions.some((region) => regionContains(region, coordinates)))
    return { ok: false, path: "payload.pose" };
  if (sameCoordinates(entity.pose.coordinates, coordinates)) return { ok: true, entity };
  for (const graph of state.anchorGraphs ?? []) {
    if (
      graph.frameId !== pose.frameId ||
      graph.frameVersion !== pose.frameVersion ||
      graph.anchors[0]?.coordinates.length !== coordinates.length
    )
      continue;
    const sides = portalSides(state, graph);
    if (!sides) continue;
    const from = walkingOrigin(
      graph,
      sides,
      entity.pose.coordinates,
      entity.movement,
      state.simulationTime,
    );
    if (separated(sides, from, sides.attach(coordinates)))
      return { ok: false, path: "payload.pose" };
  }
  const { movement, settledDwells, ...object } = entity;
  const entries = new Map(settledDwells?.map((entry) => [entry.regionId, entry]));
  if (movement) {
    for (const regionId of movement.initialInside)
      entries.set(regionId, { regionId, time: movement.segment.startTime, inherited: true });
    for (const crossing of movement.emitted)
      if (crossing.kind === "entered")
        entries.set(crossing.regionId, {
          regionId: crossing.regionId,
          time: crossing.time,
          inherited: false,
        });
  }
  const retained = [];
  for (const region of regions ?? []) {
    const entry = entries.get(region.regionId);
    if (
      entry &&
      region.dwell &&
      entry.time + region.dwell.durationMs >= state.simulationTime &&
      regionContains(region, entity.pose.coordinates) &&
      regionContains(region, coordinates)
    )
      retained.push(entry);
  }
  return {
    ok: true,
    entity: {
      ...object,
      pose: { ...entity.pose, coordinates },
      ...(retained.length ? { settledDwells: retained } : {}),
    },
  };
}

export function reduceSettlement(
  state: WorldState,
  event: SettlementEventData & { readonly attribution: AttributionEnvelope },
): readonly WorldEntity[] {
  const payload = settlementSchema.safeParse(event.payload);
  if (!payload.success) throw new DomainValidationError("event.payload", "invalid settlement");
  const plan = planSettlement(state, payload.data, event.attribution);
  if (!plan.ok) throw new DomainValidationError(`event.${plan.path}`, "invalid settlement");
  return withEntities(state.entities, [[plan.entity.objectId, plan.entity]]);
}
