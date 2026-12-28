import { perceiveVisitorSpeech, type SpeechSource, type VisitorSpeech } from "@clockgrove/kernel";
import type { WorldCommandAppend } from "../world-command/types.js";
import { type VisitorAct, withPerceptions } from "./act.js";

/**
 * Who perceives a visitor's say, emote or whisper to a character: each recorded witness, by ear for a say
 * and by eye otherwise, and a character whisper's recipient by ear unless it is recorded unheard. A
 * whisper to a persona has none.
 */
export function visitorSpeechSource(
  speech: {
    readonly kind: string;
    readonly spaceId: string;
    readonly witnesses: readonly string[];
    readonly speakerActorId?: string;
    readonly recipientActorId?: string;
    readonly recipientUnheard?: true;
  },
  eventId: string,
  commandId: string,
): SpeechSource {
  const modality = speech.kind === "say" ? "sound" : "sight";
  const recipient = speech.recipientActorId;
  // A persona whisper records no witnesses; a character whisper's witnesses are onlookers.
  const observers: SpeechSource["observers"][number][] = speech.witnesses.map((observerId) => ({
    observerId,
    modality,
    reasonCode: "space-contents",
  }));
  // Answering is a first-hand experience, separate from the room's listening audience.
  if (speech.speakerActorId)
    observers.push({
      observerId: speech.speakerActorId,
      modality: "sound",
      reasonCode: "event-actor",
    });
  // An unheard recipient caught no words; it is among the witnesses when it saw the whisper.
  if (recipient !== undefined && speech.recipientUnheard !== true)
    observers.unshift({ observerId: recipient, modality: "sound", reasonCode: "direct-target" });
  return { eventId, commandId, spaceId: speech.spaceId, observers };
}

/** The committed act with what residents perceived of `speech`. */
export function perceivedSpeech(
  act: VisitorAct,
  speech: VisitorSpeech,
  append: WorldCommandAppend,
): WorldCommandAppend {
  // An act only judged perceives nothing, and has recorded no event yet.
  if (!act.perception) return append;
  const source = visitorSpeechSource(speech, act.eventId, act.commandId);
  return withPerceptions(act, append, act.state, (policy, options) =>
    perceiveVisitorSpeech(act.state, source, policy, options),
  );
}
