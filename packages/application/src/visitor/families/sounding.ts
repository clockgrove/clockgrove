import {
  decodeOpaqueId,
  type ObjectId,
  type SpaceId,
  soundBearing,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  type HeardVisitorSound,
  heardVisitorSound,
  isVisitorSoundKind,
  perceiveVisitorSpeech,
  type SpeechSource,
  VISITOR_SOUNDS,
  type VisitorSoundKind,
  visitorActHidden,
  visitorSoundReach,
} from "@clockgrove/kernel";
import type { StoredEvent } from "../../journal-reader.js";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import { refusedAt, type VisitorAct, withPerceptions } from "../act.js";
import { playerName } from "../commons-results.js";
import { keepExchanges } from "../exchanges.js";
import type { VisitorFamily } from "../family.js";
import { actThing } from "../handling.js";
import {
  offer,
  offersFrom,
  type VisitorOffer,
  type VisitorScene,
  visitorScene,
} from "../offers.js";
import type { VisitorAsk } from "../operands.js";
import { holdsOnly, isRecord, joined, textsIn } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { characterPresent, witnessIds } from "../transitions.js";

/** A sound a visitor makes on purpose, and nothing else: singing, knocking, calling out. */
export const VISITOR_SOUND = "visitor.sound";

/** What a sound is aimed at. It says where the sound was meant, never what it did. */
export type SoundAim =
  | { readonly kind: "persona"; readonly personaId: WorldPersonaId }
  | { readonly kind: "character"; readonly characterId: ObjectId }
  | { readonly kind: "thing"; readonly objectId: ObjectId }
  | { readonly kind: "exit"; readonly exit: string };

interface Sound {
  readonly kind: VisitorSoundKind;
  readonly at?: SoundAim;
}

/** A sound as the journal holds it: who heard it was settled when it was made. */
export interface VisitorSound extends Sound, HeardVisitorSound {
  readonly forcing?: true;
  readonly doorTarget?: string;
  readonly spaceId: SpaceId;
  /** How many ways out it carried. */
  readonly carries: number;
  /** How long it went on, in world time. */
  readonly lengthMs: number;
}

declare module "../family.js" {
  interface VisitorFamilies {
    sounding: { readonly sound: Sound };
  }
}

function decodeAim(value: unknown): SoundAim | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 2) return undefined;
  const { kind } = value;
  if (kind === "persona" && "personaId" in value)
    return { kind, personaId: decodeOpaqueId(value.personaId, "WorldPersonaId") };
  if (kind === "character" && "characterId" in value)
    return { kind, characterId: decodeOpaqueId(value.characterId, "ObjectId") };
  if (kind === "thing" && "objectId" in value)
    return { kind, objectId: decodeOpaqueId(value.objectId, "ObjectId") };
  if (kind === "exit" && typeof value.exit === "string") return { kind, exit: value.exit };
  return undefined;
}

function decodeSound(value: unknown): Sound | undefined {
  if (!isRecord(value) || !isVisitorSoundKind(value.kind)) return undefined;
  const { kind } = value;
  if (!("at" in value)) return Object.keys(value).length === 1 ? { kind } : undefined;
  const at = decodeAim(value.at);
  return at && Object.keys(value).length === 2 ? { kind, at } : undefined;
}

/** The recorded sound, checked against its hash. */
export function decodeVisitorSound(event: unknown): VisitorSound {
  const { payload, payloadHash } = (event ?? {}) as { payload?: unknown; payloadHash?: unknown };
  if (isRecord(payload) && computePayloadHash(payload) === payloadHash) {
    const { spaceId, carries, lengthMs, witnesses, saw, faint, forcing, doorTarget, ...rest } =
      payload;
    const sound = decodeSound(rest);
    if (sound && Number.isSafeInteger(carries) && Number.isSafeInteger(lengthMs))
      if (Array.isArray(faint) && faint.every(isRecord))
        return {
          ...sound,
          ...(forcing === true && { forcing }),
          ...(forcing === true && typeof doorTarget === "string" && { doorTarget }),
          spaceId: decodeOpaqueId(spaceId, "SpaceId"),
          carries: carries as number,
          lengthMs: lengthMs as number,
          witnesses: witnessIds(witnesses),
          saw: witnessIds(saw),
          faint: faint.map((item) => ({
            actorId: decodeOpaqueId(item.actorId, "ObjectId"),
            spaceId: decodeOpaqueId(item.spaceId, "SpaceId"),
            ...(typeof item.distance === "number" && { distance: item.distance }),
            ...(typeof item.bearing === "string" &&
              soundBearing(item.bearing) && { bearing: soundBearing(item.bearing)! }),
          })),
        };
  }
  throw new PartitionStateIntegrityError("malformed-document");
}

/** Command and inspection surfaces never carry who heard it or what it was aimed at. */
export function soundReceipt(event: StoredEvent): StoredEvent {
  const { kind, lengthMs } = decodeVisitorSound(event);
  const payload = { kind, lengthMs };
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

/** What a resident is told when a sound is aimed at it: the server's words, never the player's. */
export function soundCue(kind: VisitorSoundKind): string {
  return `(They are ${VISITOR_SOUNDS[kind].doing}, toward you. It is a sound, with no words.)`;
}

/** What someone making a sound of `kind` is doing, as heard; undefined when it is no such sound. */
export function soundDoing(kind: unknown): string | undefined {
  return isVisitorSoundKind(kind) ? VISITOR_SOUNDS[kind].doing : undefined;
}

const SAYS: Readonly<Record<VisitorSoundKind, string>> = {
  sing: "sing aloud",
  hum: "hum a tune",
  whistle: "whistle",
  call: "call out",
  knock: "knock or bang",
  clap: "clap your hands",
  noise: "make some other sound with your voice or body",
};
const HINT =
  "a sound and nothing more, even when they hope it will do something else; words meant for someone to understand are said or whispered instead";

const way = (name: string) => `the way “${name}”`;

/** Everyone and everything a sound could be aimed at here. */
function aims({ people, residents, things, exits }: VisitorScene) {
  const talking = new Set(residents.map(({ id }) => id));
  const aim = (value: string, name: string, at: SoundAim) => ({
    value,
    says: name,
    tells: `toward ${name}`,
    gives: { at },
  });
  return [
    ...residents.map((resident) => ({
      ...aim(resident.id, resident.name, {
        kind: "character",
        characterId: decodeOpaqueId(resident.id, "ObjectId"),
      }),
      resident,
    })),
    ...people.map(({ id, name }) =>
      aim(id, name, { kind: "persona", personaId: decodeOpaqueId(id, "WorldPersonaId") }),
    ),
    ...things
      .filter(({ id, objectId }) => !talking.has(id) && !talking.has(objectId))
      .map(({ id, name }) =>
        aim(id, name, { kind: "thing", objectId: decodeOpaqueId(id, "ObjectId") }),
      ),
    ...exits.map(({ name }) => aim(name, way(name), { kind: "exit", exit: name })),
  ] satisfies Extract<VisitorAsk, { kind: "one" }>["of"];
}

/** What the sound is aimed at as the journal names it, or `undefined` when it is not here. */
function aimed(act: VisitorAct, at: SoundAim): { at: SoundAim; name: string } | undefined {
  if (at.kind === "persona")
    return at.personaId !== act.personaId &&
      act.locked.holdings?.presentRecipient?.recipientPersonaId === at.personaId
      ? { at, name: playerName(act, at.personaId) }
      : undefined;
  if (at.kind === "character")
    return characterPresent(act.state, act.spaceId, at.characterId)
      ? { at, name: actThing(act, at.characterId) }
      : undefined;
  const scene = visitorScene(act, "", { people: [], residents: [], passed: [] });
  if (at.kind === "exit")
    return scene?.exits.some(({ name }) => name === at.exit)
      ? { at, name: way(at.exit) }
      : undefined;
  const thing = scene?.things.find(({ id }) => id === at.objectId);
  return (
    thing && {
      at: { kind: "thing", objectId: thing.objectId },
      name: actThing(act, thing.objectId),
    }
  );
}

/** Who perceives a recorded sound: by ear, in full in the room and faintly beyond it. */
function soundSource(sound: VisitorSound, eventId: string, commandId: string): SpeechSource {
  const { spaceId, witnesses, faint } = sound;
  const cue = { effect: VISITOR_SOUNDS[sound.kind].doing, lengthMs: sound.lengthMs };
  return {
    type: VISITOR_SOUND,
    eventId,
    commandId,
    spaceId,
    observers: [
      ...witnesses.map((observerId) => ({
        observerId,
        sound: { ...cue, distance: 0 },
        modality: "sound" as const,
        reasonCode: "space-contents" as const,
      })),
      ...faint.map((heard) => ({
        observerId: heard.actorId,
        modality: "sound" as const,
        reasonCode:
          heard.spaceId === spaceId ? ("space-contents" as const) : ("nearby-peer" as const),
        faintlyIn: heard.spaceId,
        sound: {
          ...cue,
          distance: heard.distance ?? 1,
          ...(heard.bearing && { bearing: heard.bearing }),
        },
      })),
    ],
  };
}

export const soundingFamily: VisitorFamily<"sounding"> = {
  id: "sounding",
  commands: [VISITOR_SOUND],
  events: [VISITOR_SOUND],
  perceivedEvents: [VISITOR_SOUND],
  perceived: true,
  decode({ payload }) {
    const sound = holdsOnly(payload, "action") ? decodeSound(payload.action) : undefined;
    return sound && joined({ sound });
  },
  offers: offersFrom((scene) => {
    const of = aims(scene);
    return Object.entries(SAYS).map(
      ([kind, says]): VisitorOffer => ({
        ...offer(
          { kind },
          says,
          VISITOR_SOUND,
          { action: { kind } },
          of.length
            ? { at: { kind: "one", says: "whom or what they make the sound at", of } }
            : undefined,
        ),
        hint: HINT,
        everywhere: true,
      }),
    );
  }),
  reads({ payload }, { policy, anchor, world }) {
    const { kind, at } = payload.action as Sound;
    const reach =
      anchor &&
      visitorSoundReach(policy, world.commons, anchor, VISITOR_SOUNDS[kind].carries, world);
    return {
      named: textsIn(payload),
      spaces: [...(reach || []).keys()] as SpaceId[],
      // Whoever the sound is made at stops where they stand.
      stops: at?.kind === "character",
    };
  },
  run(act, { sound }) {
    const { state, spaceId, personaId, commandId, policy } = act;
    const aim = sound.at && aimed(act, sound.at);
    const at = aim?.at;
    if (sound.at && !at)
      return refusedAt(
        "payload.action.at",
        "absent",
        "There is no one and nothing like that here.",
      );
    const { carries, lengthMs } = VISITOR_SOUNDS[sound.kind];
    const recorded: VisitorSound = {
      kind: sound.kind,
      ...(at && { at }),
      spaceId,
      carries,
      lengthMs,
      ...heardVisitorSound(sound.kind, {
        state,
        spaceId,
        personaId,
        dark: visitorActHidden(state, spaceId, act, policy, act.senses),
        map: policy,
        perceivers: act.perception?.policy,
      }),
    };
    // A sound made at a character who hears it is a word to them: it begins or keeps up a talk.
    const kept =
      at?.kind === "character" && recorded.witnesses.includes(at.characterId)
        ? keepExchanges(act, at.characterId)
        : undefined;
    const soundText = `${SAYS[recorded.kind]}${aim ? ` toward ${aim.name}` : ""}`;
    const append = act.append(VISITOR_SOUND, recorded, {
      ...kept,
      receipt: { actText: `You ${soundText}.` },
    });
    if (kept) return act.perceiveEvents(append);
    return withPerceptions(act, append, state, (perceivers, options) =>
      perceiveVisitorSpeech(
        state,
        soundSource(recorded, act.eventId, commandId),
        perceivers,
        options,
      ),
    );
  },
  recover(event) {
    const source = soundSource(decodeVisitorSound(event), event.eventId, event.commandId);
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(state, source, policy, options),
    );
  },
  receipt: soundReceipt,
};
