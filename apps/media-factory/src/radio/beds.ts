import type { HeardSound } from "@clockgrove/client";
import type { LookRadio } from "../picture/look.js";
import type { Mixer, MixLine, MixPart } from "../ports.js";
import { placedSound } from "./script.js";

/** Decision: a sound heard from another place is at twice the distance, 6 dB quieter. */
export const AWAY_M = 2;

export function standingBed(
  radio: LookRadio | undefined,
  { sound, text, exit, distanceM }: HeardSound,
) {
  return {
    key: radio?.sounds.get(sound) ?? `heard:${sound}`,
    ...placedSound(sound, text, exit),
    ...(exit === undefined ? {} : { distanceM: AWAY_M }),
    ...(distanceM === undefined ? {} : { distanceM }),
  };
}

/** Repeat a shipped loop and trim the last piece to the scene boundary. */
export async function loopBed(
  mixer: Mixer,
  signal: AbortSignal,
  parts: MixPart[],
  files: Map<string, Uint8Array>,
  part: MixPart,
  bytes: Uint8Array,
  seconds: number,
  until: number,
) {
  const { id, start: from } = part;
  for (let start = from, piece = 1; start < until && seconds > 0; start += seconds, piece++) {
    const left = until - start;
    const file = left < seconds ? `${id}-cut` : id;
    if (left < seconds) files.set(file, await mixer.cut(bytes, left, { signal }));
    parts.push({ ...part, id: piece === 1 ? id : `${id}-${piece}`, file, start });
  }
}

export function merged(transcript: readonly MixLine[]): MixLine[] {
  const spans = new Map<string, MixLine>();
  for (const line of transcript) {
    const id = line.id.split("-").slice(0, 2).join("-");
    const span = spans.get(id);
    spans.set(
      id,
      span === undefined
        ? { ...line, id }
        : { ...span, start: Math.min(span.start, line.start), end: Math.max(span.end, line.end) },
    );
  }
  return [...spans.values()];
}
