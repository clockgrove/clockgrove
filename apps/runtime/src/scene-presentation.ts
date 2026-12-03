import {
  decodePackPresentation,
  type LivingSpatialFrame,
  type ObjectId,
  type PackPresentation,
  type SceneAudio,
  type ScenePresentationBinding,
  type SceneSoundCue,
  type SceneSurfaceHost,
  type SceneSurfaces,
  type SceneSurfaceZone,
} from "@clockgrove/contracts";
import {
  presentationSchema,
  type RegionShape,
  surfaceBands,
  surfaceRainHold,
  surfaceValueAt,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
export interface ScenePresentationInput {
  readonly presentation: PackPresentation;
  readonly drawable: readonly string[];
  readonly activity: {
    readonly families: readonly string[];
    readonly moving: string;
    readonly shelter: string;
    readonly arrived: string;
    readonly seeking: string;
  };
}

export function decodeScenePresentations(
  source: string | undefined,
): readonly ScenePresentationInput[] {
  if (source === undefined) return [];
  const values: unknown = JSON.parse(source);
  if (!Array.isArray(values)) throw new Error("world presentations must be an array");
  return values.map((value) => {
    const presentation = decodePackPresentation(value.presentation);
    for (const binding of presentation.bindings)
      presentationSchema.parse({
        assetId: binding.assetId,
        animationFamily: binding.animationFamily,
        accessibilityLabel: binding.accessibilityLabel,
      });
    const { drawable, activity } = value;
    if (
      !Array.isArray(drawable) ||
      !drawable.every((item) => typeof item === "string") ||
      !activity ||
      !Array.isArray(activity.families) ||
      !activity.families.every((item: unknown) => typeof item === "string") ||
      ![activity.moving, activity.shelter, activity.arrived, activity.seeking].every(
        (item) => typeof item === "string",
      )
    )
      throw new Error("invalid world presentation activity or drawable families");
    return { presentation, drawable, activity };
  });
}

/** Whether `entity` stands on `target`'s pose: where a seek's movement ends on arrival. */
function atTarget(entity: WorldEntity, target: WorldEntity | undefined): boolean {
  if (target === undefined) return false;
  const [here, there] = [entity.pose, target.pose];
  return (
    here.frameId === there.frameId &&
    here.frameVersion === there.frameVersion &&
    here.coordinates.length === there.coordinates.length &&
    here.coordinates.every((value, axis) => value === there.coordinates[axis])
  );
}

/**
 * The family of an actor's current activity, from its committed state: moving walks, a shelter
 * routine shelters, a food or water routine eats once the actor stands at its target and otherwise
 * forages (sniffs).
 */
function activityFamily(
  entity: WorldEntity,
  byId: ReadonlyMap<ObjectId, WorldEntity>,
  activity: ScenePresentationInput["activity"],
): string | undefined {
  if (entity.movement?.status === "active") return activity.moving;
  const action = entity.selectedAction;
  if (action === undefined || action.kind === "stay") return undefined;
  if (action.kind === "seek-shelter") return activity.shelter;
  const target = action.targetObjectId === undefined ? undefined : byId.get(action.targetObjectId);
  return atTarget(entity, target) ? activity.arrived : activity.seeking;
}

/** The installed pack's bindings for the projected entities, each actor in its activity's family. */
export function scenePresentationBindings(
  pack: { readonly packId?: string },
  entities: readonly WorldEntity[],
  projected: ReadonlySet<ObjectId>,
  inputs: readonly ScenePresentationInput[] = [],
): ScenePresentationBinding[] {
  const input = inputs.find((item) => item.presentation.pack.id === pack.packId);
  const presentation = input?.presentation;
  if (presentation === undefined) return [];
  const byId = new Map(entities.map((entity) => [entity.objectId, entity]));
  return presentation.bindings
    .filter((binding) => projected.has(binding.objectId))
    .map((binding) => {
      const entity = byId.get(binding.objectId);
      const family =
        entity === undefined || !input?.activity.families.includes(binding.animationFamily)
          ? undefined
          : activityFamily(entity, byId, input.activity);
      const animationFamily =
        family !== undefined && input?.drawable.includes(`${binding.assetId}/${family}`)
          ? family
          : binding.animationFamily;
      // The material a family draws is the client's to choose from its own presentation data.
      const { material: _material, ...base } = binding;
      return { ...base, animationFamily };
    });
}

/**
 * The installed pack's sound cues for the projected scene, from committed state only: a `move`
 * event cues every projected actor with a movement from its start (until it ended), an `arrive`
 * event every actor whose movement completed and who stands at its selected action's target. Cues
 * follow binding order, then entity order. Undefined when the presentation binds no audio.
 */
export function sceneAudio(
  pack: { readonly packId?: string },
  entities: readonly WorldEntity[],
  projected: ReadonlySet<ObjectId>,
  inputs: readonly ScenePresentationInput[] = [],
): SceneAudio | undefined {
  const audio = inputs.find((item) => item.presentation.pack.id === pack.packId)?.presentation
    .audio;
  if (audio === undefined) return undefined;
  const byId = new Map(entities.map((entity) => [entity.objectId, entity]));
  const cues: SceneSoundCue[] = [];
  for (const binding of audio.events) {
    const sound =
      binding.assetId === undefined
        ? { variantSet: binding.variantSet as string }
        : { assetId: binding.assetId };
    for (const entity of entities) {
      const { movement, selectedAction: action } = entity;
      if (movement === undefined || !projected.has(entity.objectId)) continue;
      if (binding.actions !== undefined && !(action && binding.actions.includes(action.kind)))
        continue;
      const base = { objectId: entity.objectId, event: binding.event, ...sound };
      if (binding.on === "move") {
        cues.push({
          ...base,
          priority: binding.priority,
          since: movement.segment.startTime,
          ...(binding.everyMs === undefined ? {} : { everyMs: binding.everyMs }),
          ...(movement.endedAt === undefined ? {} : { until: movement.endedAt }),
        });
      } else if (
        movement.status === "completed" &&
        movement.endedAt !== undefined &&
        action?.targetObjectId !== undefined &&
        atTarget(entity, byId.get(action.targetObjectId))
      ) {
        cues.push({ ...base, priority: binding.priority, since: movement.endedAt });
      }
    }
  }
  return { ...(audio.soundtrack === undefined ? {} : { soundtrack: audio.soundtrack }), cues };
}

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
