// The farm as sound: ten seconds mixed from the record a picture is drawn from and the look file's
// sounds, with a transcript naming the fact each sound stands for.

import type { MixedClip, Mixer, MixPart } from "../ports.js";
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
}

function names(entries: readonly { readonly name: string }[]): string {
  return entries.map(({ name }) => name).join(", ");
}

/**
 * The sounds for one record, in the clip's order: the bed for the light, then up to four effects:
 * anything new, an inhabitant, another visitor, then things in view and carried with a sound of
 * their own. Each part's name is the fact, in the alt text's words.
 */
export function chooseSounds(view: View, sounds: ReadonlyMap<string, LookSound>): Chosen[] {
  const bed = `light.${lightCategory(view.light)}`;
  const chosen: Chosen[] = [
    {
      key: bed,
      part: {
        id: "bed",
        file: "bed",
        role: "bed",
        start: 0,
        name: placeSentence(view.place, view),
      },
    },
  ];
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
    const index = chosen.length - 1;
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
  ): Promise<Clip | "invalid" | "nothing" | "busy">;
}

/**
 * Sounds for a world, or undefined when its look file gives none: that world sends no sound. Each
 * file is measured first: the beds must be ten seconds and the effects at most two.
 */
export async function createSounds(
  look: Pick<Look, "sounds"> | undefined,
  mixer: Mixer,
  installation?: MixCache,
): Promise<Sounds | undefined> {
  if (look === undefined || look.sounds.size === 0) return undefined;
  const sounds = new Map(look.sounds);
  // Several light levels can use one bed. Measure identical assets once per
  // invocation, still applying the role-specific duration check to every key.
  const measured = new Map<string, { file: Uint8Array; bytes: Buffer; seconds: number }>();
  let index = 0;
  for (const sound of sounds.values()) {
    const field = soundField(sound.key, index++);
    const invalid = (problem: string) => {
      const reason = `look.json ${field}: ${problem}`;
      return new SoundError(`${reason} ${JSON.stringify(sound.path)}`, reason);
    };
    const prior = measured.get(sound.path);
    const shared = prior?.bytes.equals(sound.bytes) ? prior : undefined;
    const seconds = shared
      ? shared.seconds
      : await mixer
          .seconds(sound.bytes, {
            signal: AbortSignal.timeout(MIX_DEADLINE_MS),
          })
          .catch(() => {
            throw invalid(`cannot read sound file`);
          });
    // Reuse the same decoded PCM when multiple light keys name the same file.
    if (shared) sounds.set(sound.key, { ...sound, bytes: shared.file });
    else
      measured.set(sound.path, {
        file: sound.bytes,
        bytes: Buffer.from(sound.bytes.buffer, sound.bytes.byteOffset, sound.bytes.byteLength),
        seconds,
      });
    const bed = (BED_SOUNDS as readonly string[]).includes(sound.key);
    if (bed && Math.abs(seconds - CLIP_SECONDS) > BED_TOLERANCE_S)
      throw invalid(`must play for ${CLIP_SECONDS} seconds`);
    if (!bed && seconds > EFFECT_MAX_S)
      throw invalid(`must play for at most ${EFFECT_MAX_S} seconds`);
  }
  let mixing = 0;
  return {
    async clip(answer, before, seen) {
      let view: View | undefined;
      try {
        view = buildView(
          decodeAnswer(answer),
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
        const chosen = chooseSounds(view, sounds);
        // The schedule depends only on installed sound keys. Keep no player words:
        // reattach this view's names to the mastered track by part id on every hit.
        const key = JSON.stringify(chosen.map(({ key }) => key));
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
          mixed = await mixer.mix(
            chosen.map(({ part }) => part),
            new Map(chosen.map(({ key, part }) => [part.file, sounds.get(key)!.bytes])),
            { signal: AbortSignal.timeout(MIX_DEADLINE_MS) },
          );
          if (installation) {
            const { transcript, ...audio } = mixed;
            const tracks = (installation.tracks ??= new Map());
            // Three light beds with and without a door, plus room for effect variants.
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
