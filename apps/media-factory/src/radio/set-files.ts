import { isAbsolute, normalize, sep } from "node:path";
import { ConfigError } from "../settings.js";

/** A sound to play: its bytes, and whether a model made it because the set lacked it. */
export interface SetSound {
  readonly bytes: Uint8Array;
  readonly made?: true;
}

export type SoundSet = ReadonlyMap<string, SetSound>;

export const SET_FILE = "set.json";
/** Decision: a set sound is a short cue or loop; a bigger file is a mistake. */
export const MAX_SET_SOUND_BYTES = 4 * 1024 * 1024;

export async function parseSet(
  source: unknown,
  read: (path: string) => Promise<Uint8Array>,
): Promise<SoundSet> {
  const fail = (problem: string, file?: unknown): never => {
    const reason = `${SET_FILE} ${problem}`;
    throw new ConfigError(
      file === undefined ? reason : `${reason} ${JSON.stringify(file)}`,
      reason,
    );
  };

  if (typeof source !== "object" || source === null || Array.isArray(source))
    fail("must be an object");
  const set = new Map<string, SetSound>();
  for (const [key, file] of Object.entries(source as Record<string, unknown>)) {
    const field = `entry[${set.size}]`;
    if (typeof file !== "string" || file.trim() === "") fail(`${field}: must name a file`);
    const clean = normalize(file as string);
    if (isAbsolute(clean) || clean.split(sep).includes(".."))
      fail(`${field}: the file must be inside the set's directory`);
    const bytes = await read(clean).catch(() => fail(`${field}: cannot read sound file`, file));
    if (bytes.length === 0 || bytes.length > MAX_SET_SOUND_BYTES)
      fail(`${field}: must be 1 byte to ${MAX_SET_SOUND_BYTES} bytes`, file);
    set.set(key, { bytes });
  }
  return set;
}
