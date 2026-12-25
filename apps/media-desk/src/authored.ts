// The files the world's author put in the pack for its photographs, recordings and films. A world's
// deploy stages them in the desk's image, each with the media type the pack's build read from it
// (scripts/ci/media-desk-deploy.mjs). They are opened by asset id only, on the world's signed word.
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

/** The index beside the files: `{ "<asset id>": { "file", "type" } }`. */
export const AUTHORED_INDEX = "index.json";
const TYPES: ReadonlySet<unknown> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "video/mp4",
]);

export class AuthoredError extends Error {}

export interface AuthoredFile {
  readonly contentType: string;
  readonly size: number;
  readonly bytes: ReadableStream<Uint8Array>;
}

export interface AuthoredFiles {
  open(assetId: string): AuthoredFile | undefined;
}

/** Reads the index in `directory` and finds each file it names, or refuses the whole of it. */
export async function readAuthored(directory: string): Promise<AuthoredFiles> {
  const index = JSON.parse(await readFile(join(directory, AUTHORED_INDEX), "utf8")) as unknown;
  if (typeof index !== "object" || index === null || Array.isArray(index))
    throw new AuthoredError(`${AUTHORED_INDEX} maps asset ids to files`);
  const files = new Map<string, { path: string; contentType: string; size: number }>();
  for (const [assetId, entry] of Object.entries(index)) {
    const { file, type } = (entry ?? {}) as { file?: unknown; type?: unknown };
    if (typeof file !== "string" || !/^\w[\w.-]*$/u.test(file) || !TYPES.has(type))
      throw new AuthoredError(`${AUTHORED_INDEX} ${assetId}: names a file beside it and its type`);
    const path = join(directory, file);
    const found = await stat(path).catch(() => undefined);
    if (!found?.isFile())
      throw new AuthoredError(`${AUTHORED_INDEX} ${assetId}: ${file} is no file beside it`);
    files.set(assetId, { path, contentType: type as string, size: found.size });
  }
  return {
    open(assetId) {
      const file = files.get(assetId);
      if (file === undefined) return undefined;
      const { path, contentType, size } = file;
      const bytes = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
      return { contentType, size, bytes };
    },
  };
}
