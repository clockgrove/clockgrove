import type { ObjectId, PerceivedEvent } from "@clockgrove/contracts";
import { findEntity, type WorldState } from "@clockgrove/domain";
import {
  handlingAudience,
  knownVisitorItem,
  perceiveVisitorSpeech,
  type VisitorSenses,
  visitorItemById,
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
  readonly targetId: string;
  readonly lightAction: NonNullable<PerceivedEvent["lightAction"]>;
}

type Input = Parameters<typeof settleVisitorSenses>[0] | Parameters<typeof settlePhysicalSounds>[0];

/** Use the lit side of the action, even when it puts out the only light. */
export function witnessedLight(
  input: Input,
  objectId: ObjectId,
  lightAction: LightSeen["lightAction"],
  senses: VisitorSenses,
): LightSeen | undefined {
  const { policy, perceivers, personaId, principalId, worldMembershipId } = input;
  if (!perceivers?.actors.length) return;
  const item = visitorItemById(policy, objectId);
  if (!item?.light || !knownVisitorItem(policy, undefined, item)) return;
  const state: WorldState | undefined =
    "current" in input ? input.current.state : input.beforePlacement?.();
  if (!state) return;
  const thing = findEntity(state.entities, objectId);
  if (!thing || thing.containment?.containerId) return;
  const { spaceId } = thing;
  const visitor =
    personaId && worldMembershipId && principalId
      ? { personaId, principalId, worldMembershipId }
      : undefined;
  const { seen } = handlingAudience(state, spaceId, policy, senses, perceivers, objectId, visitor);
  if (seen.length)
    return { kind: "light-seen", observers: seen, spaceId, targetId: objectId, lightAction };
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
  const { observers, spaceId, targetId, lightAction } = payload;
  if (
    !Array.isArray(observers) ||
    !observers.every((id) => typeof id === "string") ||
    typeof spaceId !== "string" ||
    typeof targetId !== "string" ||
    (lightAction !== "light" && lightAction !== "put out" && lightAction !== "cover")
  )
    throw new PartitionStateIntegrityError("malformed-document");
  return atRecordedTime(event, (state, policy, options) =>
    perceiveVisitorSpeech(
      state,
      {
        type: event.type,
        eventId: event.eventId,
        commandId: event.commandId,
        spaceId,
        targetId,
        lightAction,
        ...(event.attribution?.personaId && { actorId: event.attribution.personaId }),
        observers: observers.map((observerId) => ({
          observerId,
          modality: "sight",
          reasonCode: "space-contents",
        })),
      },
      policy,
      options,
    ),
  );
}
