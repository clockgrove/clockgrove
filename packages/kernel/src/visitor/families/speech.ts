import type {
  ObjectId,
  PrincipalId,
  SpaceId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../../cognition/perceptions.js";
import {
  resolveResidentSpeechAudience,
  resolveVisitorSpeechAudience,
} from "../../perception/resolver.js";
import type { VisitorFamily } from "../family.js";
import { visitorWitnesses } from "../witnesses.js";

export interface Speech {
  readonly kind: "say" | "emote" | "whisper";
  readonly text: string;
  readonly recipientPersonaId?: WorldPersonaId;
  readonly recipientActorId?: ObjectId;
  /** The resident who says it, answering the visitor whose command this is. */
  readonly speakerActorId?: ObjectId;
}

/** Visitor speech the runtime accepts: 1 to 512 well-formed characters, not only spaces, no NUL. */
export function validSpeechText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.length <= 512 &&
    text.trim() !== "" &&
    !text.includes("\u0000") &&
    text.isWellFormed()
  );
}

export interface VisitorSpeech extends Speech {
  readonly recipientPrincipalId?: PrincipalId;
  readonly recipientWorldMembershipId?: WorldMembershipId;
  readonly spaceId: SpaceId;
  readonly witnesses: readonly string[];
  /** A character whisper's recipient that the installed policy kept from hearing it in full. */
  readonly recipientUnheard?: true;
}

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

declare module "../family.js" {
  interface VisitorFamilies {
    speech: true;
  }
}

export const speechFamily: VisitorFamily<"speech"> = { id: "speech" };
