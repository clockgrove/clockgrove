// A turn in the world's shared space as its visitor perceived it, from the reads the world answers
// them: their look after the turn, and what they perceived since the one before.
import {
  ContractDecodeError,
  record,
  type ScenePerception,
  string,
} from "@clockgrove/contracts/client";
import { choice, type Decode, type Fields, fieldsAt, list } from "./decode.js";
import { decodeHeardSound, decodePrivateGamePerson } from "./private-games.js";

const fields = fieldsAt("worldTurn");
const soundChange = choice("sound-stopped", "sound-returned");

/** Decodes the named fields and leaves out any other: a look carries more than a client needs. */
function known<T>(names: readonly string[], decode: Decode<T>): Decode<T> {
  return (value, path) => {
    const source = record(value, path);
    return decode(
      Object.fromEntries(names.filter((n) => n in source).map((n) => [n, source[n]])),
      path,
    );
  };
}
function lenient<R extends Fields, O extends Fields = Record<never, never>>(
  required: R,
  optional?: O,
) {
  return known(
    [...Object.keys(required), ...Object.keys(optional ?? {})],
    fields(required, optional),
  );
}

const look = lenient(
  {
    spaceId: string,
    name: string,
    description: string,
    exits: list(lenient({ name: string }, { to: string, destination: string })),
    entities: list(lenient({ id: string, name: string, description: string })),
  },
  {
    /** The handles of what the visitor carries. */
    inventory: list(string),
    /** Only a shared guest's look names who is here. */
    people: list(decodePrivateGamePerson),
    enterable: list(string),
    sounds: list(string),
    /** Each of `sounds` by its description, with the exit a distant one comes through. */
    heard: list(decodeHeardSound),
    /** Every sound change the visitor ever heard, oldest first; `sound` is its description. */
    soundChanges: list(
      lenient(
        { kind: soundChange, text: string, cause: string, act: string, eventId: string },
        { sound: string },
      ),
    ),
  },
);
export type WorldLook = ReturnType<typeof look>;

/** `POST /v1/runtime/visitors/look`: what the visitor perceives where they are. */
export function decodeWorldLook(value: unknown): WorldLook {
  if (record(value, "look").ok !== true) throw new ContractDecodeError("look", "expected a look");
  return look(value, "look");
}

const speech = lenient({
  speaker: decodePrivateGamePerson,
  kind: choice("say", "emote", "whisper"),
  text: string,
});
const perception = lenient({ category: string }, { text: string, speech, eventIds: list(string) });
/** One thing the visitor perceived: speech with who spoke, or the words that tell it. */
export type WorldPerception = ReturnType<typeof perception>;

/** `POST /v1/runtime/guests/perceptions`: its `items`, oldest first. */
export function decodeWorldPerceptions(value: unknown): readonly WorldPerception[] {
  return list(perception)(record(value, "perceptions").items, "perceptions.items");
}

/**
 * A signed-in visitor's perceptions from their scene feed, oldest first. A sound that stopped or
 * returned is left out: their look tells it, with the sound it is about.
 */
export function worldPerceptions(
  frames: readonly ScenePerception[],
  nameOf: (personaId: string) => string,
): readonly WorldPerception[] {
  return frames
    .filter((frame) => frame.resolverVersion !== "visitor-hearing@1")
    .map((frame) => {
      const said = frame.detailLevel === "full" ? frame.speech : undefined;
      if (said === undefined) return { category: frame.modality, text: frame.description };
      const { kind, text, speakerPersonaId: id } = said;
      return {
        category: kind,
        speech: { speaker: { id, name: nameOf(id), kind: "visitor" }, kind, text },
      };
    });
}

/** One turn in the shared space: the look after it, and what the visitor was told and perceived. */
export interface WorldTurn {
  readonly look: WorldLook;
  /** Why the world refused the visitor's command, or what a ruling on it said. */
  readonly told?: string;
  /** What the visitor perceived since the turn before, oldest first. */
  readonly perceived?: readonly WorldPerception[];
}

/** What the media desk is sent of a shared world turn, and nothing more of it. */
export const decodeWorldTurnRecord = fields({
  place: fields({ id: string, name: string, description: string }),
  things: list(fields({ id: string, name: string })),
  /** The handles of what the visitor carries. */
  carried: list(string),
  heard: list(decodeHeardSound),
  /** The turn's own words in order, each with who said it or the sound change it tells. */
  lines: list(
    fields(
      { text: string },
      {
        speaker: fields({ name: string, kind: choice("visitor", "inhabitant") }),
        change: fields({ kind: soundChange }, { sound: string }),
      },
    ),
  ),
});
export type WorldTurnRecord = ReturnType<typeof decodeWorldTurnRecord>;

/**
 * The turn's record. A look lists every change the visitor ever heard, so this turn's are those its
 * perceptions cite and those the look before did not have; a first look tells of none by itself.
 */
export function worldTurnRecord(
  { look, told, perceived = [] }: WorldTurn,
  before?: WorldTurn,
): WorldTurnRecord {
  type Line = WorldTurnRecord["lines"][number];
  const changes = new Map(
    (look.soundChanges ?? []).map(({ eventId, kind, text, sound }): [string, Line] => [
      eventId,
      { text, change: { kind, ...(sound === undefined ? {} : { sound }) } },
    ]),
  );
  const earlier = new Set(before?.look.soundChanges?.map(({ eventId }) => eventId));
  const cited = new Set<string>();
  const lines: Line[] = told === undefined ? [] : [{ text: told }];
  for (const { category, text, speech, eventIds = [] } of perceived) {
    const id = eventIds.find((eventId) => changes.has(eventId));
    if (id !== undefined) {
      cited.add(id);
      lines.push(changes.get(id) as Line);
    } else if (speech?.kind === "emote")
      lines.push({ text: `${speech.speaker.name} ${speech.text}` });
    else if (speech !== undefined) {
      const { name, kind } = speech.speaker;
      lines.push({ text: speech.text, speaker: { name, kind } });
    } else if (text !== undefined && category !== "hearing") lines.push({ text });
  }
  if (before !== undefined)
    for (const [eventId, line] of changes)
      if (!earlier.has(eventId) && !cited.has(eventId)) lines.push(line);
  return {
    place: { id: look.spaceId, name: look.name, description: look.description },
    things: look.entities.map(({ id, name }) => ({ id, name })),
    carried: look.inventory ?? [],
    heard: look.heard ?? [],
    lines,
  };
}
