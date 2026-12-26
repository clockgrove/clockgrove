import {
  type DamageNotice,
  decodeCanonicalNode,
  eventSubject,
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
import { type MovementRecord, positionAt, type WorldEntity } from "@clockgrove/domain";
import type { WorldSemanticEvent } from "@clockgrove/kernel";
import { now } from "./clock.js";
import type { WorldCommandInput } from "./world-commands.js";

export type SceneCueHint = Omit<SceneTransientCue, "objectId"> & {
  readonly objectId?: ObjectId;
};

/**
 * The cues of events just committed, each kept until it expires. Only a commit's own fanout turn
 * carries its cues, but any earlier turn or recovery still reading can reach its event first, and a
 * feed reads each event once: whichever read that is finds the event's cues here.
 */
export class LiveCues {
  private kept: { readonly at: number; readonly cue: SceneCueHint }[] = [];
  /** How many cues came before the next one: a connection's events before it resumed are replay. */
  position = 0;

  add(cues: readonly SceneCueHint[]): void {
    this.expire();
    for (const cue of cues) this.kept.push({ at: this.position++, cue });
  }

  since(position: number): readonly SceneCueHint[] {
    this.expire();
    return this.kept.filter(({ at }) => at >= position).map(({ cue }) => cue);
  }

  private expire(): void {
    const time = now();
    this.kept = this.kept.filter(({ cue }) => Date.parse(cue.expiresAt) > time);
  }
}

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

/** Where a visitor's recorded act on a thing sounds. Only public physical changes do. */
export function visitorSoundSource(
  event: StoredEvent,
):
  | (Pick<VisitorUsePayload, "targetId" | "spaceId"> & { readonly notice?: DamageNotice })
  | undefined {
  if (event.privacyClass !== "public_scene") return undefined;
  if (event.type === VISITOR_REFEREE)
    return (event.payload as VisitorRefereePayload).effect.transition ?? undefined;
  if (event.type === VISITOR_USE) return event.payload as VisitorUsePayload;
  return undefined;
}

export function collectSceneCues(
  pending: SceneCueHint[],
  limit: number,
  events: JournalExecuteResult["events"],
  input?: Pick<WorldCommandInput, "command" | "effect">,
  /** The things the events are about, as they stood before them. */
  startingThings: ReadonlyMap<string, WorldEntity> = new Map(),
): void {
  const expiresAt = new Date(now() + 2_000).toISOString();
  const paths = new Map<string, MovementRecord>();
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
    const target = visitorSoundSource(event)?.targetId;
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
    const objectId = eventSubject(semantic);
    if (!objectId) continue;
    const { payload } = semantic;
    let pose: LivingPose | undefined;
    // A single commit can cross several regions and arrive before the next projection.
    if (automatic) {
      const started = startingThings.get(objectId)?.movement;
      if (started?.status === "active" && !paths.has(started.movementId))
        paths.set(started.movementId, started);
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
        const entity = "object" in payload ? payload.object : startingThings.get(objectId);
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
