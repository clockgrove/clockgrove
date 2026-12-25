import { Buffer } from "node:buffer";
import { MAX_SHOWN_BYTES } from "@clockgrove/contracts";
import { NO_FILE } from "../media-desk.js";
import { type Fields, message } from "./schema.js";

const NO_FILM = "A film can't come with this answer, so it comes to you in words.";
const TOO_LARGE = "The file is too large to show in this app, so it comes to you in words.";

/** A picture or a sound as the protocol carries it, beside an answer's text. */
export interface ShownFile {
  readonly type: "image" | "audio";
  readonly data: string;
  readonly mimeType: string;
}

/** The whole body, or undefined once it passes `limit`; a body cut short of its length throws. */
async function readCapped(response: Response, limit: number): Promise<Uint8Array | undefined> {
  const declared = response.headers.get("content-length");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body!.getReader();
  const tooLarge = async () => void (await reader.cancel().catch(() => undefined));
  if (Number(declared) > limit) return tooLarge() as Promise<undefined>;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) return tooLarge() as Promise<undefined>;
    chunks.push(value);
  }
  if (declared !== null && size !== Number(declared)) throw new Error("file cut short");
  return Buffer.concat(chunks, size);
}

/**
 * An opened thing's `media` as the tool answers it: where it has a file, `ask` gets it as the player
 * and it goes in the answer itself, or `media` says why there are only words. Deleted meanwhile, it
 * holds nothing more and is `gone`: the caller takes its words out of the rest of the answer too.
 */
export async function withFile(
  media: Fields,
  ask: () => Promise<Response>,
): Promise<{ readonly media: Fields; readonly shown?: ShownFile; readonly gone?: true }> {
  const { file, ...words } = media;
  if (file !== true) return { media };
  try {
    const response = await ask();
    if (!response.ok) {
      const refusal = message(await response.json());
      const reason = refusal?.reason ?? NO_FILE;
      if (response.status === 404) return { media: { reason }, gone: true };
      return { media: { ...words, reason } };
    }
    const mimeType = response.headers.get("content-type") ?? "";
    if (mimeType.startsWith("video/")) {
      await response.body?.cancel().catch(() => undefined);
      return { media: { ...words, reason: NO_FILM } };
    }
    const bytes = await readCapped(response, MAX_SHOWN_BYTES);
    if (bytes === undefined) return { media: { ...words, reason: TOO_LARGE } };
    const type = mimeType.startsWith("image/") ? "image" : "audio";
    const data = Buffer.from(bytes).toString("base64");
    return { media: { ...words, file: "attached" }, shown: { type, data, mimeType } };
  } catch {
    // The words are here, whatever became of the file.
    return { media: { ...words, reason: NO_FILE } };
  }
}
