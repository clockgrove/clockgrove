import { decodeSoundCue, memoryWords } from "@clockgrove/client";
import { placedSound } from "./script.js";

// Decision: one request covers up to a minute (two full songs), at most sixteen
// overlapping effects. Longer reviews can be requested in successive windows.
const MAX_MS = 60_000;
const MAX_SOUNDS = 16;
const millis = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= MAX_MS;

/** Only closed effect names go to the maker. Neither a claim nor the witness is a prompt. */
export function readMemory(value: unknown) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return;
  const { witness, lengthMs, sounds } = value as Record<string, unknown>;
  if (
    typeof witness !== "string" ||
    !witness.trim() ||
    witness.length > 256 ||
    !millis(lengthMs) ||
    !Array.isArray(sounds) ||
    !sounds.length ||
    sounds.length > MAX_SOUNDS
  )
    return;
  try {
    const wants = sounds.map((entry: unknown) => {
      const { at, ...raw } = entry as Record<string, unknown>;
      const cue = decodeSoundCue(raw, "memory");
      if (!millis(at) || cue.lengthMs < 1 || at + cue.lengthMs > lengthMs || cue.distance > 2)
        throw new Error("outside hearing range");
      const name = memoryWords(witness, cue);
      const { name: _, ...placement } = placedSound(cue.effect, name, cue.bearing);
      return {
        name,
        ...placement,
        key: `memory.${cue.effect.replaceAll(" ", "-")}`,
        kind: "sound-effect" as const,
        prompt: `A single anonymous sound effect of ${cue.effect}, no words or background.`,
        role: "bed" as const,
        from: at / 1000,
        until: (at + cue.lengthMs) / 1000,
        distanceM: 1 + cue.distance,
      };
    });
    return { wants, end: lengthMs / 1000 };
  } catch {
    return;
  }
}
