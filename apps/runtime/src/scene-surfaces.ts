import type {
  LivingSpatialFrame,
  ObjectId,
  SceneSurfaceHost,
  SceneSurfaces,
  SceneSurfaceZone,
} from "@clockgrove/contracts";
import {
  type RegionShape,
  surfaceBands,
  surfaceRainHold,
  surfaceValueAt,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";

/** A region's two-axis bounds in its frame, as decimal strings. */
function regionBounds(shape: RegionShape): { min: string[]; max: string[] } {
  const points: readonly (readonly bigint[])[] =
    shape.kind === "circle"
      ? [
          [shape.center[0] - shape.radius, shape.center[1] - shape.radius],
          [shape.center[0] + shape.radius, shape.center[1] + shape.radius],
        ]
      : shape.kind === "polygon"
        ? shape.vertices
        : [shape.min, shape.max];
  const axis = (i: number, pick: (a: bigint, b: bigint) => bigint) =>
    String(points.map((point) => point[i] as bigint).reduce(pick));
  const lower = (a: bigint, b: bigint) => (a < b ? a : b);
  const upper = (a: bigint, b: bigint) => (a > b ? a : b);
  return { min: [axis(0, lower), axis(1, lower)], max: [axis(0, upper), axis(1, upper)] };
}

/**
 * The world's surfaces as facts the projected scene carries (issues 267, 648): each declared zone
 * whose host is in the scene, its channels settled at the scene's time under the rain the world
 * holds with the bands they are in, its mark capacity and its recent marks. How they look is the
 * client's to derive. A pure function of state and policy, so a replayed state projects the same;
 * undefined when the policy declares no surfaces or the world has none.
 */
export function sceneSurfaces(
  policy: WorldBehaviorPolicy | undefined,
  state: Pick<
    WorldState,
    "simulationTime" | "surfaces" | "spatialRegions" | "weather" | "environment"
  >,
  frames: readonly LivingSpatialFrame[],
  projected: ReadonlySet<ObjectId>,
): SceneSurfaces | undefined {
  const declared = policy?.surfaces;
  if (declared === undefined || state.surfaces === undefined) return undefined;
  const shown = new Set(frames.map((frame) => `${frame.frameId}@${frame.version}`));
  const channels = new Map(declared.channels.map((channel) => [channel.id, channel]));
  const zoneStates = new Map(state.surfaces.zones.map((zone) => [zone.zoneId, zone]));
  const hold = surfaceRainHold(state, policy?.environment);
  const at = state.simulationTime;
  const zones: SceneSurfaceZone[] = [];
  for (const zone of declared.zones) {
    const zoneState = zoneStates.get(zone.id);
    if (zoneState === undefined) continue;
    let host: SceneSurfaceHost;
    if (zone.host.kind === "object") {
      if (!projected.has(zone.host.objectId)) continue;
      host = { kind: "object", objectId: zone.host.objectId };
    } else {
      const { regionId } = zone.host;
      const region = state.spatialRegions?.find((item) => item.regionId === regionId);
      if (region === undefined || !shown.has(`${region.frameId}@${region.frameVersion}`)) continue;
      host = {
        kind: "region",
        regionId,
        frameId: region.frameId,
        frameVersion: region.frameVersion,
        ...regionBounds(region.shape),
      };
    }
    const settled = zoneState.channels.flatMap((entry) => {
      const channel = channels.get(entry.channel);
      if (channel === undefined) return [];
      const { value } = surfaceValueAt(channel, entry, at, policy?.environment, hold);
      return [
        { channel: channel.id, value, max: channel.max, bands: surfaceBands(channel, value) },
      ];
    });
    zones.push({
      zoneId: zone.id,
      host,
      channels: settled,
      markCapacity: zone.markCapacity,
      // A marker the scene does not project is never named there (who left the mark is the why
      // walk's answer, under its own authority).
      marks: zoneState.marks.map(({ actorId, at: markedAt, intensity, point }) => ({
        actorId: projected.has(actorId) ? actorId : null,
        at: markedAt,
        intensity,
        point: { u: point.u, v: point.v },
      })),
    });
  }
  return {
    ...(hold === undefined
      ? {}
      : { hold: { rainIntensity: hold.rainIntensity, until: hold.until } }),
    zones,
  };
}
