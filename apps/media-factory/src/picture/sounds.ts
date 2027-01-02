// The farm as sound: ten seconds mixed from the record a picture is drawn from and the look file's
// sounds, with a transcript naming the fact each sound stands for.

import type { MixedClip, Mixer, MixPart } from "../ports.js";
import { loopBed, merged, standingBed } from "../radio/beds.js";
import type { SoundSet } from "../radio/set-files.js";
import { ConfigError } from "../settings.js";
import { person, placeSentence, seen } from "./alt.js";
import { BED_SOUNDS, type Look, type LookSound, soundField } from "./look.js";
import {
  buildView,
  decodeAnswer,
  decodeSeen,
  lightCategory,
  type SeenThing,
  type View,
} from "./view.js";

/** Decision (#1948): ten seconds tell a returning player how their world is. */
export const CLIP_SECONDS = 10;
/** Decision: a bed this close to ten seconds is ten seconds; a resampled file ends a frame short. */
export const BED_TOLERANCE_S = 0.05;
/** Decision: an effect is a short cue; four of them, two seconds apart, end by nine seconds. */
export const EFFECT_MAX_S = 2;
export const EFFECT_STARTS = [1, 3, 5, 7] as const;
/** Decision: one small service; a mix measured well under a second gets ten. */
export const MIX_DEADLINE_MS = 10_000;
/** Decision: mixing is CPU work in the factory's one process, so two run at once. */
export const MIXES_AT_ONCE = 2;

export interface ClipLine {
  readonly start: number;
  readonly end: number;
  /** The fact the sound stands for. */
  readonly words: string;
}

export interface Clip {
  readonly view: View;
  readonly type: string;
  readonly bytes: Uint8Array;
  readonly transcript: readonly ClipLine[];
}

export class SoundError extends ConfigError {}

/** A chosen sound: the look file's key, and the part that places it in the clip. */
export interface Chosen {
  readonly key: string;
  readonly part: MixPart;
  readonly recording?: Uint8Array;
}

function names(entries: readonly { readonly name: string }[]): string {
  return entries.map(({ name }) => name).join(", ");
}

/**
 * The sounds for one record, in the clip's order: the place and audible beds, then up to four effects:
 * anything new, an inhabitant, another visitor, then things in view and carried with a sound of
 * their own. Each part's name is the fact, in the alt text's words.
 */
export function chooseSounds(
  view: View,
  sounds: ReadonlyMap<string, LookSound>,
  radio?: Look["radio"],
  set: SoundSet = new Map(),
  heard?: ReturnType<typeof decodeAnswer>["heard"],
  withoutHearing = false,
): Chosen[] {
  const light = lightCategory(view.light);
  const named = light !== "dark" && !withoutHearing;
  const ambience = named ? radio?.places.get(view.place)?.ambience : undefined;
  const recording = ambience === undefined ? undefined : set.get(ambience);
  const place = view.spaceId && `place:${view.spaceId}`;
  const fallback = named && place && sounds.has(place) ? place : `light.${light}`;
  const chosen: Chosen[] = [
    {
      ...(recording && ambience !== undefined
        ? { key: ambience, recording: recording.bytes }
        : { key: fallback }),
      part: {
        id: "bed-1",
        file: "bed-1",
        role: "bed",
        start: 0,
        name: placeSentence(view.place, view),
      },
    },
  ];
  const heardWays = new Set<string>();
  for (const entry of withoutHearing ? [] : (heard ?? [])) {
    // As in radio, keep the first listener phrase for each description and exit.
    const way = JSON.stringify([entry.sound, entry.exit]);
    if (heardWays.has(way)) continue;
    heardWays.add(way);
    const { key, ...placed } = standingBed(radio, entry);
    const sound = set.get(key);
    if (!sound) continue;
    const id = `bed-${chosen.length + 1}`;
    chosen.push({
      key,
      recording: sound.bytes,
      part: { id, file: id, role: "bed", start: 0, ...placed },
    });
  }
  const beds = chosen.length;
  const effects: { key: string; name: string }[] = [];
  if (sounds.has("door")) effects.push({ key: "door", name: "A door." });
  const fresh = [...view.things, ...view.carried, ...view.people].filter((entry) => entry.new);
  if (fresh.length > 0)
    effects.push({ key: "new", name: `New since your last look: ${names(fresh)}.` });
  for (const kind of ["inhabitant", "visitor"] as const) {
    const present = view.people.filter((entry) => entry.kind === kind);
    if (present.length > 0)
      effects.push({ key: `person.${kind}`, name: `With you: ${present.map(person).join(", ")}.` });
  }
  const thing = (where: string) => (entry: SeenThing) =>
    effects.push({ key: `thing:${entry.id}`, name: `${where}: ${seen(entry)}.` });
  view.things.forEach(thing("Here"));
  view.carried.forEach(thing("You carry"));
  for (const effect of effects.filter(({ key }) => sounds.has(key))) {
    const index = chosen.length - beds;
    const start = EFFECT_STARTS[index];
    if (start === undefined) break;
    chosen.push({
      key: effect.key,
      part: {
        id: `effect-${index + 1}`,
        file: `effect-${index + 1}`,
        role: "effect",
        start,
        name: effect.name,
      },
    });
  }
  return chosen;
}

export type MixCache = {
  tracks?: Map<
    string,
    {
      audio: Omit<MixedClip, "transcript">;
      timing: { id: string; start: number; end: number }[];
    }
  >;
};

export interface Sounds {
  /**
   * The clip for this visitor's answer, given their previous answer and `seen` as a picture is.
   * `invalid` when either is not an answer a guest gets or they are two visitors'; `nothing` when the answer shows no place;
   * `busy` while the factory is mixing as many as it may.
   */
  clip(
    answer: unknown,
    before?: unknown,
    seen?: unknown,
    withoutHearing?: boolean,
  ): Promise<Clip | "invalid" | "nothing" | "busy">;
}

function soundReader(sounds: Look["sounds"], mixer: Mixer) {
  // Several light levels can use one bed. Measure identical assets once per
  // invocation, still applying the role-specific duration check to every key.
  const measured = new Map<string, { file: Uint8Array; bytes: Buffer; seconds: number }>();
  return async (key: string, signal: AbortSignal) => {
    const sound = sounds.get(key)!;
    const invalid = (problem: string) => {
      const field = soundField(key, [...sounds.keys()].indexOf(key));
      const reason = `look.json ${field}: ${problem}`;
      return new SoundError(`${reason} ${JSON.stringify(sound.path)}`, reason);
    };
    const prior = measured.get(sound.path);
    const shared = prior?.bytes.equals(sound.bytes) ? prior : undefined;
    const seconds = shared
      ? shared.seconds
      : await mixer.seconds(sound.bytes, { signal }).catch(() => {
          throw invalid(`cannot read sound file`);
        });
    if (!shared)
      measured.set(sound.path, {
        file: sound.bytes,
        bytes: Buffer.from(sound.bytes.buffer, sound.bytes.byteOffset, sound.bytes.byteLength),
        seconds,
      });
    const bed =
      sound.key.startsWith("place:") || (BED_SOUNDS as readonly string[]).includes(sound.key);
    if (bed && Math.abs(seconds - CLIP_SECONDS) > BED_TOLERANCE_S)
      throw invalid(`must play for ${CLIP_SECONDS} seconds`);
    if (!bed && seconds > EFFECT_MAX_S)
      throw invalid(`must play for at most ${EFFECT_MAX_S} seconds`);
    return shared?.file ?? sound.bytes;
  };
}

/** Publication checks every key, including beds no visitor has selected yet. */
export async function validateSounds(sounds: Look["sounds"], mixer: Mixer) {
  const read = soundReader(sounds, mixer);
  for (const key of sounds.keys()) await read(key, AbortSignal.timeout(MIX_DEADLINE_MS));
}

export function createSounds(
  look: Pick<Look, "sounds" | "radio"> | undefined,
  mixer: Mixer,
  installation?: MixCache,
  set: SoundSet = new Map(),
): Sounds | undefined {
  if (look === undefined || look.sounds.size === 0) return undefined;
  const sounds = look.sounds;
  const read = soundReader(sounds, mixer);
  let mixing = 0;
  return {
    async clip(answer, before, seen, withoutHearing = false) {
      let current: ReturnType<typeof decodeAnswer>;
      let view: View | undefined;
      try {
        current = decodeAnswer(answer);
        view = buildView(
          current,
          before === undefined ? undefined : decodeAnswer(before),
          decodeSeen(seen),
        );
      } catch {
        return "invalid";
      }
      if (view === undefined) return "nothing";
      if (mixing >= MIXES_AT_ONCE) return "busy";
      mixing += 1;
      let mixed: MixedClip;
      try {
        const chosen = chooseSounds(view, sounds, look.radio, set, current.heard, withoutHearing);
        // The schedule depends on installed keys and listener position. Keep no player words:
        // reattach this view's names to the mastered track by part id on every hit.
        const key = JSON.stringify(
          chosen.map(({ key, recording, part }) =>
            recording ? [key, part.pan, part.direction, part.distanceM] : key,
          ),
        );
        const cached = installation?.tracks?.get(key);
        if (cached) {
          const { audio, timing } = cached;
          mixed = {
            ...audio,
            transcript: timing.map((line) => {
              const part = chosen.find(({ part }) => part.id === line.id)!.part;
              if (part.role === "speech") throw new Error("Unexpected voice in clip");
              return { ...line, name: part.name };
            }),
          };
        } else {
          const signal = AbortSignal.timeout(MIX_DEADLINE_MS);
          const files = new Map<string, Uint8Array>();
          const parts: MixPart[] = [];
          for (const { key, part, recording } of chosen) {
            files.set(part.file, recording ?? (await read(key, signal)));
            if (!recording) parts.push(part);
            else {
              const seconds = await mixer.seconds(recording, { signal });
              await loopBed(mixer, signal, parts, files, part, recording, seconds, CLIP_SECONDS);
            }
          }
          const result = await mixer.mix(parts, files, { signal });
          mixed = { ...result, transcript: merged(result.transcript) };
          if (installation) {
            const { transcript, ...audio } = mixed;
            const tracks = (installation.tracks ??= new Map());
            // Bound mastered audio across places, listener positions and effect variants.
            if (tracks.size >= 16) tracks.delete(tracks.keys().next().value!);
            tracks.set(key, {
              audio,
              timing: transcript.map(({ id, start, end }) => ({ id, start, end })),
            });
          }
        }
      } finally {
        mixing -= 1;
      }
      return {
        view,
        type: mixed.mediaType,
        bytes: mixed.bytes,
        transcript: mixed.transcript.map((line) => ({
          start: line.start,
          end: line.end,
          words: "name" in line ? line.name : line.words,
        })),
      };
    },
  };
}
