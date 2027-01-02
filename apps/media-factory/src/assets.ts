import { parseLook } from "./picture/look.js";
import { parseSet } from "./radio/set-files.js";
import { ConfigError } from "./settings.js";

export { ConfigError };

export function inlineReader(files: unknown) {
  return async (name: string) => {
    const value = (files as Record<string, unknown> | undefined)?.[name];
    if (typeof value !== "string") throw new ConfigError("files");
    return Buffer.from(value, "base64");
  };
}

/** Load every configured asset before a world can publish or start taking jobs. */
export async function validateAssets({
  look,
  set,
  files,
}: {
  look?: unknown;
  set?: unknown;
  files?: unknown;
}) {
  const read = inlineReader(files);
  if (look !== undefined) {
    const parsed = await parseLook(look, read);
    if (parsed.sounds.size) {
      const [{ validateSounds }, { localMixer }, { clipMixer }] = await Promise.all([
        import("./picture/sounds.js"),
        import("./adapters/assetgrove.js"),
        import("./adapters/clip-mixer.js"),
      ]);
      await validateSounds(parsed.sounds, clipMixer(localMixer()));
    }
  }
  if (set !== undefined) await parseSet(set, read);
}
