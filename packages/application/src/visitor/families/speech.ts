import {
  ContractDecodeError,
  decodeJournaledSources,
  decodeOpaqueId,
  type ObjectId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  perceiveVisitorSpeech,
  type Speech,
  spokenFastenings,
  type VisitorSpeech,
  validSpeechText,
  witnessedSpeech,
} from "@clockgrove/kernel";
import type { StoredEvent } from "../../journal-reader.js";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { refusedAt } from "../act.js";
import { causedEvents, followed } from "../causing.js";
import { VISITOR_SPEECH } from "../events.js";
import { keepExchanges } from "../exchanges.js";
import type { VisitorFamily } from "../family.js";
import { dialogue } from "../handling.js";
import { type Named, offer, offersFrom, type VisitorOffer } from "../offers.js";
import { isRecord, isStringArray, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { perceivedSpeech, visitorSpeechSource } from "../speaking.js";
import { characterPresent, witnessIds } from "../transitions.js";

export { validSpeechText, witnessedSpeech } from "@clockgrove/kernel";

/** A resident's spoken answer to a visitor; only the runtime's guest talk route builds one. */
export const VISITOR_ANSWER = "visitor.answer";

declare module "../family.js" {
  interface VisitorFamilies {
    speech: {
      readonly speech: Speech;
      readonly plainReason?: "budget" | "invalid" | "unavailable";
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
  // Appearance evidence stays in the journal. Feeds and command readers get only speech.
  if ("dialogue" in payload) {
    const detail = payload.dialogue;
    if (
      "recipientPersonaId" in payload ||
      !isRecord(detail) ||
      typeof detail.visitor !== "string" ||
      !isStringArray(detail.seen) ||
      ("residentId" in detail
        ? Object.keys(detail).length !== 5 ||
          typeof detail.residentId !== "string" ||
          typeof detail.resident !== "string" ||
          !isStringArray(detail.recognized)
        : Object.keys(detail).length !== 2)
    )
      throw new PartitionStateIntegrityError("malformed-document");
  }
  const fields = Object.keys(payload).length - Number("dialogue" in payload);
  const { kind, text } = payload;
  if ((kind === "say" || kind === "emote") && fields === 4)
    return { kind, text, spaceId, witnesses };
  const sourced = "sources" in payload;
  if (kind === "say" && "speakerActorId" in payload && fields === (sourced ? 6 : 5))
    return {
      kind,
      text,
      spaceId,
      witnesses,
      speakerActorId: decodeOpaqueId(payload.speakerActorId, "ObjectId"),
      ...(sourced && { sources: decodeJournaledSources(payload.sources) }),
    };
  const unheard = "recipientUnheard" in payload;
  if (
    kind === "whisper" &&
    "recipientActorId" in payload &&
    (!unheard || payload.recipientUnheard === true) &&
    fields === (unheard ? 6 : 5)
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
    fields === 7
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
    const clarify = addresses && payload.clarify === true;
    const sourced = answers && "sources" in payload;
    const plainReason = answers ? payload.plainReason : undefined;
    if (
      plainReason !== undefined &&
      plainReason !== "budget" &&
      plainReason !== "invalid" &&
      plainReason !== "unavailable"
    )
      return undefined;
    if (
      !validSpeechText(text) ||
      Object.keys(payload).length !==
        (whispers || answers || addresses ? 3 : 2) +
          Number(sourced) +
          Number(clarify) +
          Number(plainReason !== undefined)
    )
      return undefined;
    const speech: Speech = {
      kind,
      text,
      ...(whispers ? speechRecipient(payload.recipient) : {}),
      ...(answers && { speakerActorId: decodeOpaqueId(payload.actorId, "ObjectId") }),
      ...(sourced && {
        sources: decodeJournaledSources(payload.sources, "command.payload.sources"),
      }),
    };
    return joined({
      speech,
      ...(plainReason && { plainReason }),
      ...(addresses && { addressedId: decodeOpaqueId(payload.actorId, "ObjectId") }),
    });
  },
  offers: offersFrom(({ people, residents, words }) => {
    const alternatives: VisitorOffer[] = [];
    // Residents composing their own lines and menus without player input need only the direct act.
    const spoken = (listed: VisitorOffer, audience: string): VisitorOffer => {
      if (words) {
        alternatives.push(
          {
            ...listed,
            act: { ...listed.act, speech: "report" },
            says: `report what you said ${audience}`,
            hint: "The player describes speech without giving a direct line.",
            whole: "text",
          },
          {
            ...listed,
            act: { ...listed.act, speech: "excerpt" },
            says: `speak only the quoted words or the words after an introduction such as “shout” ${audience}`,
            asks: { text: { kind: "words", symbols: true, says: "the exact line to speak" } },
          },
        );
      }
      return { ...listed, whole: "text" };
    };
    const whisper = ({ id, name }: Named, recipient: object) =>
      spoken(
        offer(
          { kind: "whisper", to: id },
          `whisper these very words to ${name}, so that nobody else hears`,
          "visitor.whisper",
          { recipient },
        ),
        `privately to ${name}, so that nobody else hears`,
      );
    return [
      spoken(
        offer({ kind: "say" }, "say these very words aloud to everyone here", "visitor.say", {}),
        "aloud to everyone here",
      ),
      {
        ...offer(
          { kind: "emote" },
          "make a gesture or show a feeling that everyone here sees, told in these very words",
          "visitor.emote",
          {},
        ),
        whole: "text",
      },
      ...people.map((person) => whisper(person, { kind: "persona", personaId: person.id })),
      // The ruling names the listener. The public command still speaks to the room.
      ...(words
        ? people.map(({ id, name }) =>
            spoken(
              offer(
                { kind: "say", to: id },
                `say these very words aloud to ${name}`,
                "visitor.say",
                {},
              ),
              `aloud to ${name}`,
            ),
          )
        : []),
      ...residents.flatMap((resident): VisitorOffer[] => [
        whisper(resident, { kind: "character", characterId: resident.id }),
        {
          ...spoken(
            {
              ...offer(
                { kind: "talk", to: resident.id },
                `say these very words to ${resident.name}, who answers`,
                "visitor.say",
                {},
              ),
              resident,
              hint: "Choose this resident for speech or a question addressed to them.",
            },
            `to ${resident.name}, who answers`,
          ),
          suggestion: `talk to ${resident.name}`,
        },
      ]),
      ...alternatives,
    ];
  }),
  // Whoever the words are said to stops where they stand.
  reads: ({ type, payload }) => ({
    stops: type === VISITOR_ANSWER || (type === "visitor.say" && "actorId" in payload),
  }),
  run(act, { speech, addressedId, plainReason }) {
    if (
      addressedId &&
      isRecord(act.request.command.payload) &&
      act.request.command.payload.clarify === true
    )
      return refusedAt("payload.actorId", "unavailable", "Look again to see who is here.");
    const { state, spaceId, personaId } = act;
    const presentRecipient = act.locked.holdings?.presentRecipient;
    const recipient = speech.recipientPersonaId;
    const character = speech.recipientActorId ?? speech.speakerActorId;
    if (act.locked.unsaid) return refusedAt("commandId", "taken-back", "That was taken back.");
    if (
      (recipient !== undefined &&
        (recipient === personaId || presentRecipient?.recipientPersonaId !== recipient)) ||
      (character !== undefined && !characterPresent(state, spaceId, character))
    )
      return refusedAt("payload.recipient", "absent", "Recipient unavailable.");
    const witnessed = witnessedSpeech(
      speech,
      spaceId,
      state,
      personaId,
      act.perception?.policy,
      act,
    );
    // Nobody is held by words they did not hear.
    const listener =
      addressedId && witnessed.witnesses.includes(addressedId) ? addressedId : undefined;
    const kept =
      speech.kind === "say" ? keepExchanges(act, listener ?? speech.speakerActorId) : undefined;
    const opening = spokenFastenings(act.policy, state, spaceId, speech);
    let record = kept;
    if (opening) {
      const before = kept?.changed ?? state;
      const events = causedEvents(act, before, [opening]);
      record = {
        changed: followed(before, events),
        lifecycle: [...(kept?.lifecycle ?? []), ...events],
        remaining: kept?.remaining ?? act.locked.document.schedules,
      };
    }
    const append = act.append(
      VISITOR_SPEECH,
      {
        ...witnessed,
        ...(recipient !== undefined ? presentRecipient : {}),
        ...(act.perception &&
          !recipient && {
            dialogue: dialogue(
              act,
              character ??
                (addressedId && characterPresent(state, spaceId, addressedId)
                  ? addressedId
                  : undefined),
            ),
          }),
      },
      record,
    );
    const recorded = plainReason ? { ...append, referee: { talk: plainReason } } : append;
    if (kept) return act.perceiveEvents(recorded);
    if (witnessed.kind === "whisper" && character === undefined) return recorded;
    return perceivedSpeech(act, witnessed, recorded);
  },
  recover(event) {
    const source = visitorSpeechSource(
      decodeVisitorSpeech(event),
      event.eventId,
      event.commandId,
      event.attribution?.personaId,
    );
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(state, source, policy, options),
    );
  },
  receipt: speechReceipt,
};
