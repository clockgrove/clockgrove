import {
  type BrowserScope,
  decodeSceneProjection,
  type LivingScene,
  type ScenePatch,
  type SceneProjection,
  type SceneSurfaceZone,
} from "@clockgrove/contracts";

/**
 * A zone's sentence once its most recent marker may have left: the runtime ends a sentence naming
 * that marker with "; most recently by <label>." (its presentation binding's label, else its scene
 * label), and a client whose patch removed the marker drops that clause, as the next
 * `set_surfaces` would.
 */
function unnamedSentence(
  zone: SceneSurfaceZone,
  entities: ReadonlyMap<string, unknown>,
  before: SceneProjection,
): string | null {
  const marker = zone.marks.at(-1)?.actorId ?? null;
  if (zone.sentence === null || marker === null || entities.has(marker)) return zone.sentence;
  const labels = [
    before.presentationBindings.find((binding) => binding.objectId === marker)?.accessibilityLabel,
    before.entities.find((entity) => entity.objectId === marker)?.presentation.label,
    marker,
  ];
  for (const label of labels) {
    const clause = `; most recently by ${label}.`;
    if (label !== undefined && zone.sentence.endsWith(clause)) {
      return `${zone.sentence.slice(0, -clause.length)}.`;
    }
  }
  return zone.sentence;
}

/** Apply an already decoded contiguous patch, then validate the complete projected state. */
export function applyScenePatch(scene: SceneProjection, patch: ScenePatch): SceneProjection {
  const entities = new Map(scene.entities.map((entity) => [entity.objectId, entity]));
  const frames = new Map(scene.frames.map((frame) => [frame.frameId, frame]));
  const hierarchy = new Map(scene.hierarchy.map((space) => [space.spaceId, space]));
  const bindings = new Map(
    scene.presentationBindings.map((binding) => [binding.objectId, binding]),
  );
  const interactions = new Map(
    scene.interactions.map((interaction) => [interaction.entityId, interaction]),
  );
  let simulationTime = scene.simulationTime;
  let weather = scene.weather;
  let feedCursor = scene.feedCursor;
  let compatibility = scene.compatibility;
  let privateCognition = scene.privateCognition;
  let effects = scene.effects;
  let lighting = scene.lighting;
  let movements = scene.movements;
  let surfaces = scene.surfaces;
  let audio = scene.audio;
  for (const operation of patch.operations) {
    switch (operation.op) {
      case "upsert_entity":
        entities.set(operation.entity.objectId, operation.entity);
        break;
      case "remove_entity":
        entities.delete(operation.objectId);
        break;
      case "upsert_frame":
        frames.set(operation.frame.frameId, operation.frame);
        break;
      case "remove_frame":
        frames.delete(operation.frameId);
        break;
      case "upsert_space":
        hierarchy.set(operation.space.spaceId, operation.space);
        break;
      case "remove_space":
        hierarchy.delete(operation.spaceId);
        break;
      case "upsert_presentation":
        bindings.set(operation.binding.objectId, operation.binding);
        break;
      case "remove_presentation":
        bindings.delete(operation.objectId);
        break;
      case "upsert_interaction":
        interactions.set(operation.interaction.entityId, operation.interaction);
        break;
      case "remove_interaction":
        interactions.delete(operation.objectId);
        break;
      case "set_clock":
        simulationTime = operation.simulationTime;
        break;
      case "set_weather":
        weather = operation.weather;
        break;
      case "set_feed_cursor":
        feedCursor = operation.feedCursor;
        break;
      case "set_compatibility":
        compatibility = operation.compatibility;
        break;
      case "set_private_cognition":
        privateCognition = operation.entries;
        break;
      case "set_lighting":
        lighting = operation.lighting ?? undefined;
        break;
      case "set_effects":
        effects = operation.effects;
        break;
      case "set_movements":
        movements = operation.movements;
        break;
      case "set_surfaces":
        surfaces = operation.surfaces ?? undefined;
        break;
      case "set_audio":
        audio = operation.audio ?? undefined;
        break;
    }
  }
  const {
    privateCognition: _previous,
    effects: _effects,
    lighting: _lighting,
    movements: _movements,
    surfaces: _surfaces,
    audio: _audio,
    ...rest
  } = scene;
  const moving = movements?.filter((movement) => entities.has(movement.objectId));
  return decodeSceneProjection({
    ...rest,
    ...(privateCognition && {
      privateCognition: privateCognition.filter((entry) => entities.has(entry.actorId)),
    }),
    ...(effects && { effects }),
    ...(lighting && { lighting }),
    ...(moving && moving.length > 0 && { movements: moving }),
    ...(audio && {
      audio: { ...audio, cues: audio.cues.filter((cue) => entities.has(cue.objectId)) },
    }),
    // A zone on an object the patch removed leaves the scene with it; a removed marker is unnamed,
    // in its marks and in the sentence.
    ...(surfaces && {
      surfaces: {
        ...surfaces,
        zones: surfaces.zones
          .filter((zone) => zone.host.kind === "region" || entities.has(zone.host.objectId))
          .map((zone) => ({
            ...zone,
            marks: zone.marks.map((mark) =>
              mark.actorId === null || entities.has(mark.actorId)
                ? mark
                : { ...mark, actorId: null },
            ),
            sentence: unnamedSentence(zone, entities, scene),
          })),
      },
    }),
    revision: patch.toRevision,
    simulationTime,
    weather,
    feedCursor,
    compatibility,
    entities: [...entities.values()],
    frames: [...frames.values()],
    hierarchy: [...hierarchy.values()],
    presentationBindings: [...bindings.values()],
    interactions: [...interactions.values()],
  });
}

/** Renderer-neutral committed projection boundary; the legacy view retains semantic fields. */
export function livingSceneOf(next: SceneProjection): LivingScene {
  return {
    version: 1,
    tenantId: next.tenantId,
    worldId: next.worldId,
    timelineId: next.timelineId,
    spaceId: next.spaceId,
    privacyClass: next.privacyClass,
    revision: next.revision.toString(),
    simulationTime: next.simulationTime.toString(),
    weather: next.weather,
    frames: next.frames,
    entities: next.entities,
  };
}

export function sameSceneScope(a: BrowserScope, b: BrowserScope): boolean {
  return (
    a.tenantId === b.tenantId &&
    a.worldId === b.worldId &&
    a.timelineId === b.timelineId &&
    a.spaceId === b.spaceId
  );
}
