// package-export: *

import type {
  JournaledSource,
  ObjectId,
  PrincipalId,
  SpaceId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import {
  resolveResidentSpeechAudience,
  resolveVisitorSpeechAudience,
} from "../perception/resolver.js";

/** The characters who can see a visitor act in `spaceId`, and any they left behind in `fromSpaceId`. */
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
