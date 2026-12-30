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
  narrator: Narrator | null | undefined,
  preferredId?: string,
): NarratorVoice | undefined {
  if (!narrator) return undefined;
  return (
    narrator.voices.find(({ id }) => id === preferredId) ??
    narrator.voices.find(({ id }) => id === narrator.defaultId)
  );
}

/** A recording can say only the names this listener was given. Keep handles in the
 * written turn for actions and citations, never as a fallback for a missing name. */
export function turnNarrator(
  seen: readonly ({ readonly id?: unknown; readonly name?: unknown } | undefined)[],
  inventory: readonly unknown[] = [],
) {
  const names = new Map<string, string>();
  for (const id of inventory) if (typeof id === "string") names.set(id, "something");
  for (const item of seen) {
    if (typeof item?.id === "string" && typeof item.name === "string")
      names.set(item.id, item.name);
  }

  function reference(token: string, offset: number, source: string): string {
    // The tokenizer leaves the final period of abbreviations like p.m. in the prose.
    if (source[offset + token.length] === "." && /^[a-z](?:\.[a-z])+$/iu.test(token)) return token;
    if (/^game-\d+$/u.test(token)) return "the game";
    if (/^persona-guest-/u.test(token)) return "someone";
    if (/^visitor-object-\d+$/u.test(token)) return "something";
    if (
      /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32,}/iu.test(token) ||
      /[a-z_][.:][\w-]|[.:][a-z_]/iu.test(token)
    )
      return "";
    return token;
  }

  const tokens = /\b[\w-]+(?:[.:][\w-]+)*\b/gu;
  // A display name can itself contain a citation. Never expand names recursively.
  function display(name: unknown, fallback: string) {
    return (typeof name === "string" && clean(name, reference)) || fallback;
  }
  function clean(text: string, replace: typeof reference) {
    const words = text
      .replace(/\bIt is your turn in game-\d+\./gu, "It is your turn.")
      .replace(tokens, replace);
    return words === text
      ? text
      : words
          .replace(/\(\s*\)|\[\s*\]/gu, "")
          .replace(/\s+(?=[.,!?])/gu, "")
          .replace(/ {2,}/gu, " ")
          .trim();
  }
  function spoken(text: string) {
    return clean(text, (token, offset, source) => {
      const name = names.get(token);
      return name === undefined ? reference(token, offset, source) : display(name, "something");
    });
  }
  return { spoken, display };
}
