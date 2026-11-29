import {
  decodePackPresentation,
  decodeSceneMaterialDelivery,
  defaultSceneLighting,
  type LivingPose,
  type LivingSpatialFrame,
  type ObjectId,
  type PackPresentation,
  type SceneAudio,
  type SceneEffect,
  type SceneLighting,
  type SceneMaterialDelivery,
  type ScenePresentationBinding,
  type SceneSoundCue,
  type SceneSurfaceHost,
  type SceneSurfaces,
  type SceneSurfaceZone,
  type SurfaceDecalRefusal,
  surfaceDecalRefusal,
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
  readonly materials?: Readonly<Record<string, SceneMaterialDelivery>>;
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
    return {
      presentation,
      drawable,
      activity,
      ...(value.materials === undefined
        ? {}
        : {
            materials: Object.fromEntries(
              Object.entries(value.materials).map(([key, material]) => [
                key,
                decodeSceneMaterialDelivery(material),
              ]),
            ),
          }),
    };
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
      const material =
        input?.materials?.[`${binding.assetId}/${animationFamily}`] ??
        (animationFamily === binding.animationFamily ? binding.material : undefined);
      const { material: _defaultMaterial, ...base } = binding;
      return { ...base, animationFamily, ...(material === undefined ? {} : { material }) };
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

/** Floor of (a + b) / 2: the arithmetic shift floors, where bigint division truncates toward zero. */
function midpoint(a: bigint, b: bigint): bigint {
  return (a + b) >> 1n;
}

/**
 * The installed pack's placed effects for the projected scene: a puddle at the midpoint of every
 * anchor-graph edge in a projected frame, and a lantern or window at its object's pose.
 */
export function sceneEffects(
  pack: { readonly packId?: string },
  state: Pick<WorldState, "entities" | "anchorGraphs">,
  frames: readonly LivingSpatialFrame[],
  projected: ReadonlySet<ObjectId>,
  inputs: readonly ScenePresentationInput[] = [],
): SceneEffect[] {
  const input = inputs.find((item) => item.presentation.pack.id === pack.packId);
  const presentation = input?.presentation;
  if (presentation === undefined) return [];
  const shown = new Set(frames.map((frame) => `${frame.frameId}@${frame.version}`));
  const byId = new Map(state.entities.map((entity) => [entity.objectId, entity]));
  const effects: SceneEffect[] = [];
  for (const effect of presentation.effects) {
    const { assetId, animationFamily } = effect;
    if (effect.role === "puddle") {
      for (const graph of state.anchorGraphs ?? []) {
        if (!shown.has(`${graph.frameId}@${graph.frameVersion}`)) continue;
        const anchors = new Map(graph.anchors.map((anchor) => [anchor.anchorId, anchor]));
        for (const edge of graph.edges) {
          const from = anchors.get(edge.from);
          const to = anchors.get(edge.to);
          if (from === undefined || to === undefined) continue;
          const pose: LivingPose = {
            frameId: graph.frameId,
            frameVersion: graph.frameVersion,
            coordinates: from.coordinates.map((value, axis) =>
              String(midpoint(value, to.coordinates[axis] as bigint)),
            ),
          };
          effects.push({ role: "puddle", assetId, animationFamily, pose });
        }
      }
    } else if (effect.role === "lantern" || effect.role === "window") {
      if (effect.objectId === null || !projected.has(effect.objectId)) continue;
      const entity = byId.get(effect.objectId);
      if (entity === undefined) continue;
      const pose: LivingPose = {
        frameId: entity.pose.frameId,
        frameVersion: entity.pose.frameVersion,
        coordinates: entity.pose.coordinates.map(String),
      };
      effects.push({ role: effect.role, assetId, animationFamily, pose });
    }
  }
  return effects;
}

/**
 * A presentation whose decal budget cannot hold every mark the installed pack's zones keep (issue
 * 267): the scene is refused with the stable code rather than projecting marks a renderer would
 * have to drop.
 */
export class SurfaceDecalBudgetRefusedError extends Error {
  readonly code = "SURFACE_DECAL_BUDGET_EXCEEDED";
  constructor(readonly refusal: SurfaceDecalRefusal) {
    super(
      `${refusal.code}: surfaces.decals.${refusal.tier} holds ${refusal.budget} of ${refusal.required} marks`,
    );
    this.name = "SurfaceDecalBudgetRefusedError";
  }
}

/** Whether the installed pack's presentation binds surfaces, so a reader loads the policy for them. */
export function presentsSurfaces(
  pack: { readonly packId?: string },
  inputs: readonly ScenePresentationInput[] = [],
): boolean {
  return inputs.some(
    (item) => item.presentation.pack.id === pack.packId && item.presentation.surfaces,
  );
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
 * The installed pack's surfaces as the projected scene shows them (issue 267): each labelled zone
 * whose host is in the scene, its channels settled at the scene's time under the rain the world
 * holds, the treatments of its current bands, its recent marks and the text path's sentence. A
 * pure function of state, policy and presentation, so a replayed state draws the same; undefined
 * when the presentation binds no surface or the world has none.
 */
export function sceneSurfaces(
  pack: { readonly packId?: string },
  policy: WorldBehaviorPolicy | undefined,
  state: Pick<
    WorldState,
    "simulationTime" | "surfaces" | "spatialRegions" | "weather" | "environment"
  >,
  frames: readonly LivingSpatialFrame[],
  projected: ReadonlySet<ObjectId>,
  labelOf: (objectId: ObjectId) => string,
  inputs: readonly ScenePresentationInput[] = [],
): SceneSurfaces | undefined {
  const presented = inputs.find((item) => item.presentation.pack.id === pack.packId)?.presentation
    .surfaces;
  const declared = policy?.surfaces;
  if (presented === undefined || declared === undefined) return undefined;
  // The runtime's presentation is a separate copy of the pack's, so its decal budget is checked
  // here, where the runtime binds it to the installed policy, as pack conformance checks its own.
  const refusal = surfaceDecalRefusal(
    presented,
    declared.zones.map((zone) => ({
      zoneId: zone.id,
      channels: zone.channels.map((entry) => entry.channel),
      markCapacity: zone.markCapacity,
    })),
  );
  if (refusal !== undefined) throw new SurfaceDecalBudgetRefusedError(refusal);
  if (state.surfaces === undefined) return undefined;
  const shown = new Set(frames.map((frame) => `${frame.frameId}@${frame.version}`));
  const labels = new Map(presented.zones.map((zone) => [zone.zoneId, zone.label]));
  const channels = new Map(declared.channels.map((channel) => [channel.id, channel]));
  const zoneStates = new Map(state.surfaces.zones.map((zone) => [zone.zoneId, zone]));
  const hold = surfaceRainHold(state, policy?.environment);
  const at = state.simulationTime;
  const zones: SceneSurfaceZone[] = [];
  for (const zone of declared.zones) {
    const label = labels.get(zone.id);
    const zoneState = zoneStates.get(zone.id);
    if (label === undefined || zoneState === undefined) continue;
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
    // Treatments in channel order, then in the channel's band declaration order.
    const treatments = settled.flatMap(({ channel, bands }) =>
      bands.flatMap((band) => {
        const treatment = presented.treatments.find(
          (item) => item.channel === channel && item.band === band,
        );
        return treatment === undefined ? [] : [treatment];
      }),
    );
    // A marker the scene does not project is never named there: its marks carry no actor and the
    // sentence names no one (who left them is the why walk's answer, under its own authority).
    const last = zoneState.marks.at(-1);
    const marker = last !== undefined && projected.has(last.actorId) ? last.actorId : undefined;
    const phrases = treatments.map((treatment) => treatment.phrase).join(", ");
    const sentence =
      treatments.length === 0
        ? null
        : marker === undefined
          ? `${label} ${phrases}.`
          : `${label} ${phrases}; most recently by ${labelOf(marker)}.`;
    zones.push({
      zoneId: zone.id,
      label,
      host,
      channels: settled,
      treatments: treatments.map(({ channel, band, tiers }) => ({ channel, band, tiers })),
      marks: zoneState.marks.map(({ actorId, at: markedAt, intensity, point }) => ({
        actorId: projected.has(actorId) ? actorId : null,
        at: markedAt,
        intensity,
        point: { u: point.u, v: point.v },
      })),
      sentence,
    });
  }
  return { decals: presented.decals, zones };
}

/** Compatibility export: the default presentation rig is shared with offline compositions. */
export const sceneLighting = defaultSceneLighting;

/** Material worlds opt into explicit lighting; legacy flat worlds retain their wire shape. */
export function materialSceneLighting(
  pack: { readonly packId?: string },
  inputs: readonly ScenePresentationInput[],
  simulationTime: bigint,
  weather: { readonly rainIntensity: number },
  effects: readonly SceneEffect[],
): SceneLighting | undefined {
  const input = inputs.find((item) => item.presentation.pack.id === pack.packId);
  return input &&
    (input.materials !== undefined ||
      input.presentation.bindings.some((binding) => binding.material !== undefined))
    ? sceneLighting(simulationTime, weather, effects)
    : undefined;
}
