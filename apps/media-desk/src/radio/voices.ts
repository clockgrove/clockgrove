// The voices a world may give its narrator and characters: styles, each one of the stock voices
// Assetgrove binds to the speech model. A look file names a style; it can't bring a sample, a clone
// or anyone's own voice, because the library takes none and the desk names no other.

/** Decision: the model whose stock voices the styles are, on the Vercel gateway. */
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

export function isVoiceStyle(value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(VOICE_STYLES, value);
}
