// package-export: *

import type {
  JournaledSource,
  ObjectId,
  PrincipalId,
  SpaceId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import type { VisitorIdentity, WorldEntity, WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import {
  PERCEPTION_EVENT_VERSION,
  resolveDelivery,
  resolveResidentSpeechAudience,
  resolveVisitorSpeechAudience,
} from "../perception/resolver.js";
import { screenedByCover } from "../world/pursuit.js";
import { visitorsOf } from "./bodies.js";
import type { VisitorSenses } from "./knowledge.js";
import { visitorDark } from "./light.js";
import { bodyKind, type CarryingMap, visitorFact } from "./loads.js";

export function residentUses(
  map: Pick<CarryingMap, "spaces" | "facts">,
  actor: WorldEntity,
  sense: "sight" | "hearing" | "touch",
) {
  const senses = visitorFact(map as CarryingMap, bodyKind(actor), "senses");
  return !Array.isArray(senses) || senses.includes(sense);
}

/** Resolve who recognises the visitor at the room origin, and who hears a local sound. */
export function visitorAudience(
  state: WorldState,
  spaceId: SpaceId,
  visitor: VisitorIdentity & { policy: CarryingMap; senses?: VisitorSenses },
  perception?: WorldPerceptionPolicy,
  targetId?: string,
) {
  const { policy: map, personaId } = visitor;
  const visible =
    !visitorDark(map, spaceId, state, visitor.senses) &&
    !screenedByCover(state, spaceId, visitorsOf(state).body(visitor)?.coverId);
  const audience = (sense: "sight" | "sound") =>
    perception && resolveVisitorSpeechAudience(state, spaceId, personaId, sense, perception.policy);
  const eyes = visible && audience("sight");
  const ears = targetId === undefined ? audience("sound") : undefined;
  const declared = perception && new Set(perception.actors);
  let target: Set<string> | undefined;
  if (visible && perception && targetId) {
    const event = {
      version: PERCEPTION_EVENT_VERSION,
      type: "visitor.mobility",
      eventId: "visitor.mobility",
      modality: "sight",
      sourceRevision: state.revision,
      spaceId,
      actorId: null,
      targetId,
      regionIds: [],
    };
    const delivery = resolveDelivery(event, state, perception.policy);
    target = new Set(
      delivery.ok
        ? delivery.value.perceptions
            .filter((one) => one.detailLevel === "full")
            .map((one) => one.observerId)
        : [],
    );
  }
  const seen: ObjectId[] = [],
    heard: ObjectId[] = [];
  for (const actor of state.entities) {
    const id = actor.objectId;
    if (
      actor.spaceId !== spaceId ||
      (!actor.conversationMode && !(targetId && actor.needs)) ||
      (actor.lifecycle && actor.lifecycle.status !== "active") ||
      (declared && !declared.has(id))
    )
      continue;
    if (
      eyes !== false &&
      (!eyes || eyes.has(id)) &&
      (!target || target.has(id)) &&
      residentUses(map, actor, "sight")
    )
      seen.push(id);
    if (!targetId && (!ears || ears.has(id)) && residentUses(map, actor, "hearing")) heard.push(id);
  }
  return { seen: seen.sort(), heard: heard.sort() };
}

/** Active local characters, before resolving any particular sense. */
export function visitorWitnesses(state: WorldState, spaceId: SpaceId, fromSpaceId?: SpaceId) {
  const arrivals: string[] = [];
  const departures: string[] = [];
  for (const actor of state.entities) {
    if (!actor.conversationMode || (actor.lifecycle && actor.lifecycle.status !== "active"))
      continue;
    if (actor.spaceId === spaceId) arrivals.push(actor.objectId);
    if (fromSpaceId && actor.spaceId === fromSpaceId) departures.push(actor.objectId);
  }
  return { arrivals: arrivals.sort(), departures: departures.sort() };
}

export interface Speech {
  readonly kind: "say" | "emote" | "whisper";
  readonly text: string;
  readonly recipientPersonaId?: WorldPersonaId;
  readonly recipientActorId?: ObjectId;
  /** The resident who says it, answering the visitor whose command this is. */
  readonly speakerActorId?: ObjectId;
  /** How the resident said, in these words, that they know what they say. */
  readonly sources?: readonly JournaledSource[];
}

export interface VisitorSpeech extends Speech {
  readonly recipientPrincipalId?: PrincipalId;
  readonly recipientWorldMembershipId?: WorldMembershipId;
  readonly spaceId: SpaceId;
  readonly witnesses: readonly string[];
  /** A character whisper's recipient that the installed policy kept from hearing it in full. */
  readonly recipientUnheard?: true;
}

/** Who in the space hears or sees `speech`; a game's ending is told as words said there are. */
export function witnessedSpeech(
  speech: Speech,
  spaceId: SpaceId,
  state: WorldState,
  speaker: WorldPersonaId,
  policy: WorldPerceptionPolicy | undefined,
): VisitorSpeech {
  const { recipientActorId, speakerActorId } = speech;
  if (speech.kind === "whisper" && recipientActorId === undefined)
    return { ...speech, spaceId, witnesses: [] };
  // Onlookers of a whisper to a character see it happen, as they would see an emote.
  const local = visitorWitnesses(state, spaceId).arrivals.filter(
    (id) => id !== recipientActorId && id !== speakerActorId,
  );
  if (!policy) return { ...speech, spaceId, witnesses: local };
  const audience =
    speakerActorId === undefined
      ? resolveVisitorSpeechAudience(
          state,
          spaceId,
          speaker,
          speech.kind === "say" ? "sound" : "sight",
          policy.policy,
        )
      : resolveResidentSpeechAudience(state, spaceId, speakerActorId, policy.policy);
  const declared = new Set(policy.actors);
  const witnesses = local.filter((id) => declared.has(id) && audience.has(id));
  // A recipient the installed policy keeps from hearing in full (occluded, denied or reduced) catches no
  // words. The journal records that, and the recipient among the witnesses when it sees the whisper.
  if (
    recipientActorId === undefined ||
    resolveVisitorSpeechAudience(state, spaceId, speaker, "sound", policy.policy).has(
      recipientActorId,
    )
  )
    return { ...speech, spaceId, witnesses };
  if (declared.has(recipientActorId) && audience.has(recipientActorId))
    witnesses.push(recipientActorId);
  return { ...speech, spaceId, witnesses: witnesses.sort(), recipientUnheard: true };
}
