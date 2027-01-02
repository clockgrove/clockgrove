import type { PlanClaim } from "@clockgrove/contracts";
import { perceiveVisitorSpeech, type SpeechSource, type VisitorSpeech } from "@clockgrove/kernel";
import type { WorldCommandAppend } from "../world-command/types.js";
import { type VisitorAct, withPerceptions } from "./act.js";

// Only an attributed visitor can introduce a report. A resident's free-form answer
// (including any quoted visitor words) is never a new source of testimony.
function report(text: string): PlanClaim | undefined {
  const [heading, what, placeId, when, ...extra] = text.split("|").map((part) => part.trim());
  const match = /^(Plan|Cancelled|Happened|Missed): (.+)$/u.exec(heading ?? "");
  const who = match?.[2]?.trim();
  if (!match || !who || !what || !placeId || !when || extra.length || /[\r\n]/u.test(text)) return;
  const at = Number(when);
  if (!Number.isSafeInteger(at) || at < 0 || String(at) !== when) return;
  const status =
    match[1] === "Plan"
      ? "planned"
      : match[1] === "Cancelled"
        ? "cancelled"
        : match[1] === "Happened"
          ? "happened"
          : "missed";
  return { who, what, placeId, at, status };
}

/**
 * Who perceives a visitor's say, emote or whisper to a character: each recorded witness, by ear for a say
 * and by eye otherwise, and a character whisper's recipient by ear unless it is recorded unheard. A
 * whisper to a persona has none.
 */
export function visitorSpeechSource(
  speech: {
    readonly kind: string;
    readonly text: string;
    readonly spaceId: string;
    readonly witnesses: readonly string[];
    readonly speakerActorId?: string;
    readonly recipientActorId?: string;
    readonly recipientUnheard?: true;
  },
  eventId: string,
  commandId: string,
  personaId?: string,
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
  const plan =
    personaId && !speech.speakerActorId && speech.kind !== "emote"
      ? report(speech.text)
      : undefined;
  return {
    eventId,
    commandId,
    spaceId: speech.spaceId,
    observers,
    ...(plan && personaId && { planNews: { speakerId: personaId, plan } }),
  };
}

/** The committed act with what residents perceived of `speech`. */
export function perceivedSpeech(
  act: VisitorAct,
  speech: VisitorSpeech,
  append: WorldCommandAppend,
): WorldCommandAppend {
  // An act only judged perceives nothing, and has recorded no event yet.
  if (!act.perception) return append;
  const source = visitorSpeechSource(speech, act.eventId, act.commandId, act.personaId);
  return withPerceptions(act, append, act.state, (policy, options) =>
    perceiveVisitorSpeech(act.state, source, policy, options),
  );
}
