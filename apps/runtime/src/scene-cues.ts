import {
  decodeCanonicalNode,
  type JournalExecuteResult,
  type StoredEvent,
  VISITOR_REFEREE,
  VISITOR_USE,
  type VisitorRefereePayload,
  type VisitorUsePayload,
} from "@clockgrove/application";
import type {
  LivingPose,
  ObjectId,
  SceneCueKind,
  SceneProjection,
  SceneTransientCue,
} from "@clockgrove/contracts";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { type MovementRecord, positionAt, type WorldState } from "@clockgrove/domain";
import type { WorldSemanticEvent } from "@clockgrove/kernel";
import { now } from "./clock.js";
import type { WorldCommandInput } from "./world-commands.js";

export type SceneCueHint = Omit<SceneTransientCue, "objectId"> & {
  readonly objectId?: ObjectId;
};

function movementKind(type: string): SceneCueKind | undefined {
  switch (type) {
    case "movement.started":
    case "movement.replanned":
    case "movement.portal-crossed":
    case "movement.region-entered":
    case "movement.region-exited":
      return "footstep";
    case "movement.completed":
      return "animation_transition";
    default:
      return undefined;
  }
}

function subjectOf({ type, payload }: WorldSemanticEvent): ObjectId | undefined {
  if (type === "surface.interacted") return payload.actorId;
  // A portal crossing names both the mover and the portal. The mover owns the step.
  if ("objectId" in payload) return decodeOpaqueId(payload.objectId, "ObjectId");
  if ("fromObjectId" in payload) return payload.fromObjectId;
  if ("portalId" in payload) return payload.portalId;
  if ("object" in payload) return payload.object.objectId;
  return undefined;
}

/** Only public physical changes can identify a visitor sound source. */
export function visitorSoundTarget(event: StoredEvent): ObjectId | undefined {
  if (event.privacyClass !== "public_scene") return undefined;
  if (event.type === VISITOR_REFEREE)
    return (event.payload as VisitorRefereePayload).effect.transition?.targetId;
  if (event.type === VISITOR_USE) return (event.payload as VisitorUsePayload)?.targetId;
  return undefined;
}

export function collectSceneCues(
  pending: SceneCueHint[],
  limit: number,
  events: JournalExecuteResult["events"],
  input?: Pick<WorldCommandInput, "command" | "effect">,
  /** Read only for a cue that needs them: a place owner puts them together on the first call. */
  startingEntities: () => WorldState["entities"] = () => [],
): void {
  const expiresAt = new Date(now() + 2_000).toISOString();
  const paths = new Map<string, MovementRecord>();
  let indexed = false;
  let effect = input?.effect;
  for (const event of events) {
    if (pending.length >= limit) break;
    if (event.privacyClass !== "public_scene") continue;
    // Weather commands can first settle actors and plants under the previous rain.
    const declared =
      event.commandId === input?.command.commandId &&
      (input?.command.type !== "world.weather.set" || event.type === "weather.changed")
        ? effect
        : undefined;
    const weather = event.type === "weather.changed" || event.type === "weather.transitioned";
    const target = visitorSoundTarget(event);
    const automatic = target ? "sound" : weather ? "particle" : movementKind(event.type);
    if (!automatic && !declared) continue;
    const add = (kind: SceneCueKind, objectId?: ObjectId, pose?: LivingPose) => {
      if (pending.length >= limit) return;
      pending.push({
        kind,
        ...(objectId === undefined ? {} : { objectId }),
        ...(pose === undefined ? {} : { pose }),
        sourceEventId: event.eventId,
        reference: event.type,
        dedupeKey: `${event.eventId}:${kind}`,
        expiresAt,
      });
    };
    if (target) {
      add("sound", target);
      continue;
    }
    if (weather) {
      add("particle");
      if (declared) {
        if (declared !== automatic) add(declared);
        effect = undefined;
      }
      continue;
    }
    const envelope = event.payload;
    if (!envelope || typeof envelope !== "object" || !("kernelEvent" in envelope)) continue;
    const semantic = decodeCanonicalNode(envelope.kernelEvent) as WorldSemanticEvent;
    const objectId = subjectOf(semantic);
    if (!objectId) continue;
    const { payload } = semantic;
    let pose: LivingPose | undefined;
    // A single commit can cross several regions and arrive before the next projection.
    if (automatic) {
      if (!indexed) {
        for (const { movement } of startingEntities()) {
          if (movement?.status === "active") paths.set(movement.movementId, movement);
        }
        indexed = true;
      }
      const movement =
        "movement" in payload
          ? payload.movement
          : "movementId" in payload
            ? paths.get(payload.movementId)
            : undefined;
      if (movement) {
        paths.set(movement.movementId, movement);
        pose = {
          frameId: movement.frameId,
          frameVersion: movement.frameVersion,
          coordinates: positionAt(movement.segment, event.simulationTime).map(String),
        };
      }
      add(automatic, objectId, pose);
    }
    if (declared) {
      if (!pose) {
        // The next command can move this object before the projection read.
        const entity =
          "object" in payload
            ? payload.object
            : startingEntities().find((candidate) => candidate.objectId === objectId);
        if (entity) {
          const { movement, pose: origin } = entity;
          const coordinates =
            semantic.type === "movement.interrupted"
              ? semantic.payload.position
              : movement?.status === "active"
                ? positionAt(movement.segment, event.simulationTime)
                : origin.coordinates;
          pose = {
            frameId: origin.frameId,
            frameVersion: origin.frameVersion,
            coordinates: coordinates.map(String),
          };
        }
      }
      if (declared !== automatic) add(declared, objectId, pose);
      effect = undefined;
    }
  }
}

export function positionedCues(
  hints: readonly SceneCueHint[],
  projection: SceneProjection,
): SceneTransientCue[] {
  const visible = new Map(projection.entities.map((entity) => [entity.objectId, entity]));
  const cues: SceneTransientCue[] = [];
  for (const hint of hints) {
    const entity =
      hint.objectId === undefined ? projection.entities[0] : visible.get(hint.objectId);
    if (!entity) continue;
    const pose = hint.pose ?? entity.pose;
    if (pose.frameId !== entity.pose.frameId || pose.frameVersion !== entity.pose.frameVersion)
      continue;
    cues.push({ ...hint, objectId: entity.objectId, pose });
  }
  return cues;
}
