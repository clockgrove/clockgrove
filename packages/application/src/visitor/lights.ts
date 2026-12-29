import type { ObjectId, PerceivedEvent } from "@clockgrove/contracts";
import { findEntity, isCharacter, type WorldState } from "@clockgrove/domain";
import {
  actingHolder,
  burningSpaces,
  handlingAudience,
  knownVisitorItem,
  perceiveVisitorSpeech,
  type VisitorSenses,
  visitorItemById,
  visitorsOf,
} from "@clockgrove/kernel";
import { computePayloadHash } from "../journal-verification.js";
import { PartitionStateIntegrityError } from "../partition-state.js";
import { VISITOR_SENSE } from "./events.js";
import type { RecordedVisitorEvent, VisitorFactEvent } from "./family.js";
import { isRecord } from "./reading.js";
import { atRecordedTime } from "./recorded.js";
import type { settlePhysicalSounds, settleVisitorSenses } from "./senses.js";

export interface LightSeen {
  readonly kind: "light-seen";
  readonly observers: readonly string[];
  readonly spaceId: string;
  readonly actorId?: string;
  readonly asked?: ObjectId;
  readonly targetId: string;
  readonly lightAction: NonNullable<PerceivedEvent["lightAction"]>;
}

type Input = Parameters<typeof settleVisitorSenses>[0] | Parameters<typeof settlePhysicalSounds>[0];

/** Use the lit side of the action, even when it puts out the only light. */
export function witnessedLight(
  input: Input,
  objectId: string,
  lightAction: LightSeen["lightAction"],
  senses: VisitorSenses,
  litState?: WorldState,
): LightSeen | undefined {
  const { policy, perceivers, personaId, principalId, worldMembershipId } = input;
  if (!perceivers?.actors.length) return;
  const item = visitorItemById(policy, objectId);
  if (!item || policy.secretElements?.has(objectId) || !knownVisitorItem(policy, undefined, item))
    return;
  const state: WorldState | undefined =
    litState ?? ("current" in input ? input.current.state : input.beforePlacement);
  if (!state) return;
  const thing = findEntity(state.entities, objectId);
  if (
    !thing ||
    (thing.containment?.containerId && !burningSpaces(state, senses, policy, objectId).length)
  )
    return;
  const { spaceId } = thing;
  const automatic = lightAction === "run low" || lightAction === "go out";
  const identity =
    personaId && worldMembershipId && principalId
      ? { personaId, principalId, worldMembershipId }
      : undefined;
  const holder = identity && "current" in input && actingHolder(identity);
  const asked = automatic
    ? undefined
    : (input.asked ?? (holder && holder.kind === "character" ? holder.objectId : undefined));
  // A world command can be issued from elsewhere. Its attribution alone is not sight.
  const visitor =
    !automatic &&
    !asked &&
    identity &&
    ("current" in input || visitorsOf(state).body(identity)?.spaceId === spaceId)
      ? identity
      : undefined;
  const { seen } = handlingAudience(
    state,
    spaceId,
    policy,
    senses,
    perceivers,
    objectId,
    visitor,
    asked,
  );
  if (seen.length)
    return {
      kind: "light-seen",
      observers: seen,
      ...(asked && { asked }),
      ...(visitor && { actorId: visitor.personaId }),
      spaceId,
      targetId: objectId,
      lightAction,
    };
  return undefined;
}

export function isLightSeen(event: VisitorFactEvent) {
  return (
    event.type === VISITOR_SENSE && isRecord(event.payload) && event.payload.kind === "light-seen"
  );
}

export function perceiveLight(event: RecordedVisitorEvent) {
  const payload = event.payload;
  if (!isRecord(payload) || computePayloadHash(payload) !== event.payloadHash)
    throw new PartitionStateIntegrityError("malformed-document");
  const { observers, spaceId, targetId, lightAction, actorId, asked } = payload;
  if (
    (asked !== undefined && (typeof asked !== "string" || actorId !== undefined)) ||
    (actorId !== undefined &&
      (typeof actorId !== "string" || actorId !== event.attribution?.personaId)) ||
    !Array.isArray(observers) ||
    !observers.every((id) => typeof id === "string") ||
    typeof spaceId !== "string" ||
    typeof targetId !== "string" ||
    (lightAction !== "light" &&
      lightAction !== "put out" &&
      lightAction !== "cover" &&
      lightAction !== "run low" &&
      lightAction !== "go out") ||
    ((lightAction === "run low" || lightAction === "go out") &&
      (asked !== undefined || actorId !== undefined))
  )
    throw new PartitionStateIntegrityError("malformed-document");
  return atRecordedTime(event, (state, policy, options) => {
    if (asked !== undefined) {
      const resident = findEntity(state.entities, asked);
      if (!isCharacter(resident) || resident.spaceId !== spaceId)
        throw new PartitionStateIntegrityError("malformed-document");
    }
    return perceiveVisitorSpeech(
      state,
      {
        type: event.type,
        eventId: event.eventId,
        commandId: event.commandId,
        spaceId,
        targetId,
        lightAction,
        ...(asked !== undefined
          ? { actorId: asked, lightActor: "resident" }
          : actorId && { actorId }),
        observers: observers.map((observerId) => ({
          observerId,
          modality: "sight",
          reasonCode: "space-contents",
        })),
      },
      policy,
      options,
    );
  });
}
