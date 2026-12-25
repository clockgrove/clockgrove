import {
  ContractDecodeError,
  decodeOpaqueId,
  type ObjectId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  perceiveVisitorSpeech,
  type Speech,
  type SpeechSource,
  type VisitorSpeech,
  validSpeechText,
  witnessedSpeech,
} from "@clockgrove/kernel";
import type { StoredEvent } from "../../journal-reader.js";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { refusedAt, withPerceptions } from "../act.js";
import { keepExchanges } from "../exchanges.js";
import type { VisitorFamily } from "../family.js";
import { type Named, offer, type VisitorOffer } from "../offers.js";
import { joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { characterPresent, witnessIds } from "../transitions.js";

export { validSpeechText, witnessedSpeech } from "@clockgrove/kernel";

/** A resident's spoken answer to a visitor; only the runtime's guest talk route builds one. */
export const VISITOR_ANSWER = "visitor.answer";
export const VISITOR_SPEECH = "VisitorSpeech";

declare module "../family.js" {
  interface VisitorFamilies {
    speech: {
      readonly speech: Speech;
      /** The character the words are said to, which stays to talk; the rest of the room hears them too. */
      readonly addressedId?: ObjectId;
    };
  }
}

const KINDS: Readonly<Record<string, Speech["kind"]>> = {
  "visitor.say": "say",
  [VISITOR_ANSWER]: "say",
  "visitor.emote": "emote",
  "visitor.whisper": "whisper",
};

function speechRecipient(value: unknown): {
  readonly recipientPersonaId?: WorldPersonaId;
  readonly recipientActorId?: ObjectId;
} {
  if (value && typeof value === "object" && Object.keys(value).length === 2 && "kind" in value) {
    if (value.kind === "persona" && "personaId" in value)
      return { recipientPersonaId: decodeOpaqueId(value.personaId, "WorldPersonaId") };
    if (value.kind === "character" && "characterId" in value)
      return { recipientActorId: decodeOpaqueId(value.characterId, "ObjectId") };
  }
  throw new ContractDecodeError(
    "command.payload.recipient",
    "expected a visitor persona or a character",
  );
}

/** The recorded speech event, checked against its hash. */
export function decodeVisitorSpeech(event: unknown): VisitorSpeech {
  if (!event || typeof event !== "object" || !("payload" in event) || !("payloadHash" in event))
    throw new PartitionStateIntegrityError("malformed-document");
  const { payload, payloadHash } = event;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("kind" in payload) ||
    !("text" in payload) ||
    !validSpeechText(payload.text) ||
    !("spaceId" in payload) ||
    !("witnesses" in payload) ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  const spaceId = decodeOpaqueId(payload.spaceId, "SpaceId");
  const witnesses = witnessIds(payload.witnesses);
  const { kind, text } = payload;
  if ((kind === "say" || kind === "emote") && Object.keys(payload).length === 4)
    return { kind, text, spaceId, witnesses };
  if (kind === "say" && "speakerActorId" in payload && Object.keys(payload).length === 5)
    return {
      kind,
      text,
      spaceId,
      witnesses,
      speakerActorId: decodeOpaqueId(payload.speakerActorId, "ObjectId"),
    };
  const unheard = "recipientUnheard" in payload;
  if (
    kind === "whisper" &&
    "recipientActorId" in payload &&
    (!unheard || payload.recipientUnheard === true) &&
    Object.keys(payload).length === (unheard ? 6 : 5)
  )
    return {
      kind,
      text,
      spaceId,
      witnesses,
      recipientActorId: decodeOpaqueId(payload.recipientActorId, "ObjectId"),
      ...(unheard && { recipientUnheard: true as const }),
    };
  if (
    kind === "whisper" &&
    witnesses.length === 0 &&
    "recipientPersonaId" in payload &&
    "recipientPrincipalId" in payload &&
    "recipientWorldMembershipId" in payload &&
    Object.keys(payload).length === 7
  )
    return {
      kind,
      text,
      spaceId,
      witnesses,
      recipientPersonaId: decodeOpaqueId(payload.recipientPersonaId, "WorldPersonaId"),
      recipientPrincipalId: decodeOpaqueId(payload.recipientPrincipalId, "PrincipalId"),
      recipientWorldMembershipId: decodeOpaqueId(
        payload.recipientWorldMembershipId,
        "WorldMembershipId",
      ),
    };
  throw new PartitionStateIntegrityError("malformed-document");
}

/** Command and inspection surfaces never carry the words, recipient or witnesses. */
export function speechReceipt(event: StoredEvent): StoredEvent {
  const payload = { kind: decodeVisitorSpeech(event).kind };
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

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
  // An unheard recipient caught no words; it is among the witnesses when it saw the whisper.
  if (recipient !== undefined && speech.recipientUnheard !== true)
    observers.unshift({ observerId: recipient, modality: "sound", reasonCode: "direct-target" });
  return { eventId, commandId, spaceId: speech.spaceId, observers };
}

export const speechFamily: VisitorFamily<"speech"> = {
  id: "speech",
  commands: Object.keys(KINDS),
  events: [VISITOR_SPEECH],
  perceivedEvents: [VISITOR_SPEECH],
  perceived: true,
  recordedDenials: [],
  decode({ type, payload }) {
    const kind = KINDS[type]!;
    const { text } = payload;
    const whispers = kind === "whisper";
    const answers = type === VISITOR_ANSWER;
    const addresses = type === "visitor.say" && "actorId" in payload;
    if (
      !validSpeechText(text) ||
      Object.keys(payload).length !== (whispers || answers || addresses ? 3 : 2)
    )
      return undefined;
    const speech: Speech = {
      kind,
      text,
      ...(whispers ? speechRecipient(payload.recipient) : {}),
      ...(answers && { speakerActorId: decodeOpaqueId(payload.actorId, "ObjectId") }),
    };
    return joined({
      speech,
      ...(addresses && { addressedId: decodeOpaqueId(payload.actorId, "ObjectId") }),
    });
  },
  // The player's sentence is said whole: which part of it they would speak is not for code to find.
  offers({ people, residents }) {
    const whisper = ({ id, name }: Named, recipient: object) =>
      offer(
        { kind: "whisper", to: id },
        `whisper these very words to ${name}, so that nobody else hears`,
        "visitor.whisper",
        { recipient },
      );
    const offers: readonly VisitorOffer[] = [
      offer({ kind: "say" }, "say these very words aloud to everyone here", "visitor.say", {}),
      offer(
        { kind: "emote" },
        "make a gesture or show a feeling that everyone here sees, told in these very words",
        "visitor.emote",
        {},
      ),
      ...people.map((person) => whisper(person, { kind: "persona", personaId: person.id })),
      ...residents.flatMap((resident): VisitorOffer[] => [
        whisper(resident, { kind: "character", characterId: resident.id }),
        {
          ...offer(
            { kind: "talk", to: resident.id },
            `say these very words to ${resident.name}, who answers`,
            "visitor.say",
            {},
          ),
          resident,
        },
      ]),
    ];
    return offers.map((listed) => ({ ...listed, whole: "text" }));
  },
  // Whoever the words are said to stops where they stand.
  reads: ({ type, payload }) =>
    type === VISITOR_ANSWER ? undefined : { stops: type === "visitor.say" && "actorId" in payload },
  run(act, { speech, addressedId }) {
    const { state, spaceId, personaId, commandId } = act;
    const presentRecipient = act.locked.holdings?.presentRecipient;
    const recipient = speech.recipientPersonaId;
    const character = speech.recipientActorId ?? speech.speakerActorId;
    if (
      (recipient !== undefined &&
        (recipient === personaId || presentRecipient?.recipientPersonaId !== recipient)) ||
      (character !== undefined && !characterPresent(state, spaceId, character))
    )
      return refusedAt("payload.recipient", "absent", "Recipient unavailable.");
    const witnessed = witnessedSpeech(speech, spaceId, state, personaId, act.perception?.policy);
    // Nobody is held by words they did not hear.
    const listener =
      addressedId && witnessed.witnesses.includes(addressedId) ? addressedId : undefined;
    const kept =
      speech.kind === "say" ? keepExchanges(act, listener ?? speech.speakerActorId) : undefined;
    const append = act.append(
      VISITOR_SPEECH,
      { ...witnessed, ...(recipient !== undefined ? presentRecipient : {}) },
      kept,
    );
    if (kept) return act.perceiveEvents(kept.changed, append);
    if (witnessed.kind === "whisper" && character === undefined) return append;
    return withPerceptions(act, append, state, (policy, options) =>
      perceiveVisitorSpeech(
        state,
        visitorSpeechSource(witnessed, append.events[0]!.eventId, commandId),
        policy,
        options,
      ),
    );
  },
  recover(event) {
    const source = visitorSpeechSource(decodeVisitorSpeech(event), event.eventId, event.commandId);
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(state, source, policy, options),
    );
  },
  receipt: speechReceipt,
};
