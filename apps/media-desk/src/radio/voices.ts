// The voices a world may give its narrator and characters: stock voices Assetgrove binds to a speech
// model. A look file can't bring a sample, a clone or anyone's own voice, because the library takes
// none and the desk names no other.

/** Decision: the model whose stock voices a style's bare name means, on the Vercel gateway. */
export const SPEECH_MODEL = "openai/tts-1";

/** Each style by the stock voice's id, with how it sounds, for a world's author to choose from. */
export const VOICE_STYLES: Readonly<Record<string, string>> = Object.freeze({
  alloy: "even and clear",
  echo: "low and steady",
  fable: "a warm storyteller",
  onyx: "deep and slow",
  nova: "bright and quick",
  shimmer: "soft and light",
});

/**
 * Every speech model the desk speaks with on the Vercel gateway: its stock voices, and whether it
 * takes a delivery in plain words. The library exports no list, and refuses a voice it lacks.
 */
export const STOCK_VOICES: Readonly<
  Record<
    string,
    { readonly voices: Readonly<Record<string, string>>; readonly takesDelivery: boolean }
  >
> = Object.freeze({
  [SPEECH_MODEL]: { voices: VOICE_STYLES, takesDelivery: false },
  "google/gemini-3.8-flash-tts": {
    voices: { Charon: "informative", Kore: "firm", Puck: "upbeat", Zephyr: "bright" },
    takesDelivery: true,
  },
});

/** A stock voice of a speech model. */
export interface StockVoice {
  readonly model: string;
  readonly id: string;
}

/** Decision: a delivery and the words the dark adds fit together in the library's 1,024. */
export const MAX_DELIVERY_CHARS = 500;

export function isVoiceStyle(value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(VOICE_STYLES, value);
}
