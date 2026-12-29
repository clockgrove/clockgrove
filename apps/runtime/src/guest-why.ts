import {
  decodeVisitorSpeech,
  decodeVisitorTransition,
  type StoredEvent,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_EXAMINED,
  VISITOR_FASTENING,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REPLIED,
  VISITOR_SOUND,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  VISITOR_USE,
  VISITOR_WRITTEN,
} from "@clockgrove/application";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { sha256Hex } from "@clockgrove/kernel";

// Automatic command ids can contain the partition's room, even in a departure
// perceived elsewhere. Keep the journal key internal when citing those acts.
const encoder = new TextEncoder();
export function guestCitation(id: string) {
  return /^trusted:(?:advance|continue|game):/u.test(id)
    ? "perceived:" + sha256Hex(encoder.encode(id))
    : id;
}

const visitorActs = new Set<string>([
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_EXAMINED,
  VISITOR_FASTENING,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REPLIED,
  VISITOR_SOUND,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  VISITOR_USE,
  VISITOR_WRITTEN,
]);

// A visitor's command can also carry a resident's reply and the effects of elapsed time.
export function ownAct(event: StoredEvent, context: TrustedExecutionContext) {
  if (
    !visitorActs.has(event.type) ||
    event.principalId !== context.principalId ||
    event.attribution.personaId !== context.personaId ||
    event.attribution.worldMembershipId !== context.worldMembershipId
  )
    return;
  if (event.type === VISITOR_SPEECH) {
    const speech = decodeVisitorSpeech(event);
    if (speech.speakerActorId) return;
    return speech.kind === "emote" ? "You made this gesture." : "You spoke.";
  }
  if (event.type === VISITOR_TRANSITION)
    return decodeVisitorTransition(event).kind === "left" ? "You left." : "You arrived.";
  return "You did this.";
}

export function residentOrigin(event: StoredEvent, onRound?: boolean) {
  if (onRound) return "round";
  if (event.type === VISITOR_SPEECH && decodeVisitorSpeech(event).speakerActorId)
    return event.ruleFiringId ? "rule" : "choice";
  if (event.type === "routine.selected") return "choice";
  if (
    !event.type.startsWith("character.") &&
    !event.type.startsWith("resident.") &&
    event.type !== "exchange.ended"
  )
    return;
  if (event.ruleFiringId) return "rule";
  const { response } = event.payload as { response?: unknown };
  if (response === "trust" || response === "doubt" || response === "choice" || response === "rule")
    return response;
  return "choice";
}

export function explanation(origin: ReturnType<typeof residentOrigin>, addressed: boolean) {
  if (!origin) return {};
  if (origin === "round") return { explanation: "They were making their rounds." };
  if (origin === "rule") return { explanation: "They were following a rule they keep." };
  const choice = "It was their choice.";
  if (addressed && (origin === "trust" || origin === "doubt"))
    return {
      private: true as const,
      explanation:
        choice +
        (origin === "trust" ? " They trust you." : " They are not ready to confide in you."),
    };
  return { explanation: choice };
}
