import {
  type BrowserScope,
  decodeBrowserScope,
  decodeSceneProjection,
  decodeVisibleSpace,
  type InteractionAction,
  type InteractionMode,
  type InteractionSummary,
  type LivingScene,
  type LivingSpatialFrame,
  type ObjectId,
  SCENE_CLIENT_VERSION,
  SCENE_PROJECTION_VERSION,
  type SceneActivity,
  type SceneProjection,
  type SceneRoute,
  type SceneSurfaceHost,
  type SceneSurfaces,
  type SceneSurfaceZone,
  type VisibleSpace,
} from "@clockgrove/contracts";
import {
  livingPhysics,
  type RegionShape,
  surfaceBands,
  surfaceRainHold,
  surfaceValueAt,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";

export interface InMemorySceneObserver {
  readonly projection: (projection: SceneProjection) => void;
  readonly ended: (reason?: "completed" | "failed") => void;
}

/** One trusted local player's public scene; no credentials or multiplayer privacy authority. */
export interface InMemorySceneSource {
  observe(scope: BrowserScope, observer: InMemorySceneObserver): () => void;
}

function livingSceneOf(
  scope: BrowserScope,
  state: WorldState,
  policy: WorldBehaviorPolicy | undefined,
): LivingScene {
  const dayLength = policy?.environment?.dayLengthMs;
  const entities = state.entities.filter((entity) => entity.spaceId === scope.spaceId);
  // Include only referenced frames and their ancestors. Iteration is bounded by this snapshot.
  const needed = new Set(entities.map((entity) => entity.pose.frameId));
  const framesById = new Map(state.spatialFrames.map((frame) => [frame.frameId, frame]));
  for (const id of needed) {
    const parent = framesById.get(id)?.parentFrameId;
    if (parent !== undefined) needed.add(parent);
  }
  const frames: LivingSpatialFrame[] = state.spatialFrames
    .filter((frame) => needed.has(frame.frameId))
    .map((frame) => ({
      frameId: frame.frameId,
      version: frame.version,
      dimensions: frame.dimensions,
      unit: { name: frame.unit.name, fractionalDigits: frame.unit.fractionalDigits },
      axes: {
        axes: frame.axes.axes.map((axis) => ({
          name: axis.name,
          positiveDirection: axis.positiveDirection,
        })),
      },
      origin: frame.origin.map(String),
      gravity: { kind: "constant-vector", vector: frame.gravity.vector.map(String) },
      ...(frame.parentFrameId === undefined ? {} : { parentFrameId: frame.parentFrameId }),
      ...(frame.parentTransform === undefined
        ? {}
        : {
            parentTransform: {
              version: frame.parentTransform.version,
              translation: frame.parentTransform.translation.map(String),
              basis: frame.parentTransform.basis.map((row) => row.map(String)),
            },
          }),
    }));
  return {
    version: 1,
    privacyClass: "public_scene",
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
    spaceId: scope.spaceId,
    revision: state.revision.toString(),
    simulationTime: state.simulationTime.toString(),
    weather: {
      rainIntensity: state.weather.rainIntensity,
      ...(state.environment && dayLength !== undefined
        ? {
            environment: {
              phase: state.environment.phase,
              lightBand: state.environment.lightBand,
              temperatureBand: state.environment.temperatureBand,
              dayLengthMs: dayLength.toString(),
              timeOfDayMs: (state.simulationTime % dayLength).toString(),
            },
          }
        : {}),
    },
    frames,
    entities: entities.map((entity) => ({
      objectId: entity.objectId,
      archetypeId: entity.archetypeId,
      pose: {
        frameId: entity.pose.frameId,
        frameVersion: entity.pose.frameVersion,
        coordinates: entity.pose.coordinates.map(String),
      },
      ...(entity.physics === undefined ? {} : { physics: livingPhysics(entity.physics) }),
      presentation: { kind: "placeholder", label: entity.objectId },
    })),
  };
}

function sceneHierarchyOf(spaceId: string, state: WorldState): readonly VisibleSpace[] {
  const parentOf = new Map<string, string | undefined>(
    state.spatialFrames.map((frame) => [frame.frameId, frame.parentFrameId]),
  );
  const rootOf = (frameId: string): string => {
    let current = frameId;
    for (let depth = 0; depth <= parentOf.size; depth += 1) {
      const parent = parentOf.get(current);
      if (parent === undefined) return current;
      current = parent;
    }
    return current;
  };
  const roots = new Set(
    state.entities
      .filter((entity) => entity.spaceId === spaceId)
      .map((e) => rootOf(e.pose.frameId)),
  );
  const frames = new Set(
    state.spatialFrames.map((f) => f.frameId).filter((f) => roots.has(rootOf(f))),
  );
  const regions = (state.spatialRegions ?? [])
    .filter((region) => frames.has(region.frameId) && region.regionId !== spaceId)
    .sort((a, b) => (a.regionId < b.regionId ? -1 : a.regionId > b.regionId ? 1 : 0));
  const listed = new Set(regions.map((region) => region.regionId));
  return [
    { spaceId, label: spaceId },
    ...regions.map((region) => ({
      spaceId: region.regionId,
      label: region.regionId,
      parentSpaceId:
        region.parent !== undefined && listed.has(region.parent.regionId)
          ? region.parent.regionId
          : spaceId,
    })),
  ].map((space) => decodeVisibleSpace(space));
}
interface InteractionAuthority {
  readonly talk: boolean;
  readonly influence: boolean;
}

function interactionsOf(
  state: WorldState,
  projected: ReadonlySet<string>,
  authority: InteractionAuthority,
): InteractionSummary[] {
  const enabled = (kind: InteractionAction["kind"]): InteractionAction => ({
    kind,
    availability: "enabled",
  });
  const plants = new Set(state.ecology?.plants.map((plant) => plant.objectId) ?? []);
  return state.entities
    .filter((entity) => projected.has(entity.objectId))
    .map((entity) => {
      const actor = entity.actor !== undefined;
      const actions: InteractionAction[] = [enabled("inspect"), enabled("history")];
      if (actor || entity.conversationMode === "canonical") actions.push(enabled("why"));
      if (
        authority.talk &&
        entity.lifecycle?.status !== "dead" &&
        (entity.conversationMode === "cognitive" || entity.conversationMode === "interpreted")
      )
        actions.push(enabled("talk"));
      if (entity.resource !== undefined)
        actions.push(
          authority.influence
            ? enabled("influence")
            : { kind: "influence", availability: "disabled", reason: "command_grant_required" },
        );
      const reactive = actor || entity.resource !== undefined || plants.has(entity.objectId);
      const mode: InteractionMode =
        entity.conversationMode ?? (reactive ? "reactive" : "inspectable");
      return {
        entityId: entity.objectId,
        mode,
        actions,
      };
    })
    .sort((left, right) =>
      left.entityId < right.entityId ? -1 : left.entityId > right.entityId ? 1 : 0,
    );
}

function sceneRoutes(
  state: Pick<WorldState, "anchorGraphs">,
  frames: readonly LivingSpatialFrame[],
): SceneRoute[] {
  const shown = new Set(frames.map((frame) => `${frame.frameId}@${frame.version}`));
  return (state.anchorGraphs ?? []).flatMap((graph) => {
    if (!shown.has(`${graph.frameId}@${graph.frameVersion}`)) return [];
    const anchors = new Map(graph.anchors.map((anchor) => [anchor.anchorId, anchor]));
    return graph.edges.flatMap((edge) => {
      const from = anchors.get(edge.from);
      const to = anchors.get(edge.to);
      return from === undefined || to === undefined
        ? []
        : [
            {
              frameId: graph.frameId,
              frameVersion: graph.frameVersion,
              from: from.coordinates.map(String),
              to: to.coordinates.map(String),
            },
          ];
    });
  });
}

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

function sceneActivities(
  entities: readonly WorldEntity[],
  projected: ReadonlySet<ObjectId>,
): SceneActivity[] {
  const byId = new Map(entities.map((entity) => [entity.objectId, entity]));
  return entities.flatMap((entity) => {
    const action = entity.selectedAction;
    if (action === undefined || !projected.has(entity.objectId)) return [];
    if (
      action.words !== undefined &&
      (entity.movement?.status === "active" ||
        (action.targetObjectId !== undefined && !projected.has(action.targetObjectId)))
    )
      return [];
    const target =
      action.targetObjectId === undefined ? undefined : byId.get(action.targetObjectId);
    return [
      {
        objectId: entity.objectId,
        action: action.kind,
        ...(action.words !== undefined && { words: action.words }),
        ...(atTarget(entity, target) ? { atTarget: true as const } : {}),
      },
    ];
  });
}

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

function sceneSurfaces(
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

/** Mirrors the runtime's public scene fields using only deterministic state and pack policy. */
export function inMemorySceneProjection(
  scopeInput: BrowserScope,
  state: WorldState,
  pack: { readonly id: string; readonly version: string },
  policy: WorldBehaviorPolicy | undefined,
): SceneProjection {
  const scope = decodeBrowserScope(scopeInput);
  if (
    scope.tenantId !== state.tenantId ||
    scope.worldId !== state.worldId ||
    scope.timelineId !== state.timelineId
  )
    throw new Error("scene scope is not hosted by this world");
  const scene = livingSceneOf(scope, state, policy);
  const projected = new Set(scene.entities.map((entity) => entity.objectId));
  const movements = state.entities.flatMap(({ objectId, movement }) =>
    movement === undefined || !projected.has(objectId)
      ? []
      : [
          {
            objectId,
            status: movement.status,
            startedAt: movement.segment.startTime,
            waypoints: movement.segment.waypoints.map((point) => point.map(String)),
            unitsPerSecond: movement.segment.speed.unitsPerSecond.toString(),
            destination: movement.segment.waypoints.at(-1)!.map(String),
            ...(movement.endedAt === undefined ? {} : { endedAt: movement.endedAt }),
          },
        ],
  );
  const routes = sceneRoutes(state, scene.frames);
  const activities = sceneActivities(state.entities, projected);
  const surfaces = sceneSurfaces(policy, state, scene.frames, projected);
  return decodeSceneProjection({
    ...scope,
    privacyClass: "public_scene",
    compatibility: {
      projectionVersion: SCENE_PROJECTION_VERSION,
      clientVersion: SCENE_CLIENT_VERSION,
    },
    revision: state.revision,
    simulationTime: state.simulationTime,
    weather: scene.weather,
    hierarchy: sceneHierarchyOf(scope.spaceId, state),
    frames: scene.frames,
    entities: scene.entities,
    interactions: interactionsOf(state, projected, { talk: false, influence: true }),
    // Local history has no durable feed or authorization audience; these identify only this view.
    feedCursor: state.revision.toString(),
    audienceHash: `local:${scope.tenantId}:${scope.worldId}:${scope.timelineId}:${scope.spaceId}`,
    pack,
    ...(routes.length === 0 ? {} : { routes }),
    ...(movements.length === 0 ? {} : { movements }),
    ...(activities.length === 0 ? {} : { activities }),
    ...(surfaces === undefined ? {} : { surfaces }),
  });
}
