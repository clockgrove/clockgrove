import { ContractDecodeError, exactKeys, record, string } from "./validation.js";

/** Presentation hints only. Neither field supplies evidence about the world. */
export interface NarratorVoice {
  readonly id: string;
  readonly style: string;
  readonly speechVoice?: string;
}

export interface Narrator {
  readonly defaultId: string;
  readonly voices: readonly NarratorVoice[];
}

// Visitor policy limits keep a small menu of short directions in each response.
const MAX_VOICES = 16;
const MAX_STYLE = 240;
const MAX_KEY = 64;

function text(value: unknown, path: string, limit: number): string {
  const result = string(value, path);
  if (result.length > limit || result.trim() !== result) {
    throw new ContractDecodeError(path, `expected trimmed text of at most ${limit} characters`);
  }
  return result;
}

export function decodeNarrator(value: unknown, path = "narrator"): Narrator {
  const input = record(value, path);
  exactKeys(input, ["defaultId", "voices"], [], path);
  const defaultId = text(input.defaultId, `${path}.defaultId`, MAX_KEY);
  const offers = input.voices;
  if (!Array.isArray(offers) || offers.length < 1 || offers.length > MAX_VOICES) {
    throw new ContractDecodeError(`${path}.voices`, `expected 1 to ${MAX_VOICES} voices`);
  }
  const ids = new Set<string>();
  const voices = Array.from(offers, (offer, index) => {
    const at = `${path}.voices[${index}]`;
    const voice = record(offer, at);
    exactKeys(voice, ["id", "style"], ["speechVoice"], at);
    const id = text(voice.id, `${at}.id`, MAX_KEY);
    if (ids.has(id)) throw new ContractDecodeError(`${at}.id`, "duplicate voice");
    ids.add(id);
    return Object.freeze({
      id,
      style: text(voice.style, `${at}.style`, MAX_STYLE),
      ...(Object.hasOwn(voice, "speechVoice")
        ? { speechVoice: text(voice.speechVoice, `${at}.speechVoice`, MAX_KEY) }
        : {}),
    });
  });
  if (!ids.has(defaultId)) {
    throw new ContractDecodeError(`${path}.defaultId`, "default must name an offered voice");
  }
  return Object.freeze({ defaultId, voices: Object.freeze(voices) });
}

/** Resolve a player's local preference without changing the pack's default. */
export function selectNarratorVoice(
  narrator: Narrator | undefined,
  preferredId?: string,
): NarratorVoice | undefined {
  if (!narrator) return undefined;
  return (
    narrator.voices.find(({ id }) => id === preferredId) ??
    narrator.voices.find(({ id }) => id === narrator.defaultId)
  );
}
