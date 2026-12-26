import { Buffer } from "node:buffer";

/** The whole body, or undefined once it passes `limit`; a body cut short of its length throws. */
export async function readCapped(
  response: Response,
  limit: number,
): Promise<Uint8Array | undefined> {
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
