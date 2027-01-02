import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import sharp from "sharp";
export const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

/** The iPhone HEIC decoded by heic-decode and downscaled by sharp, to keep journeys quick. */
export async function smallPhoto(): Promise<Uint8Array> {
  const decode = createRequire(import.meta.url)("heic-decode") as (input: {
    buffer: Uint8Array;
  }) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
  const { width, height, data } = await decode({ buffer: fixture("heic-iphone7.heic") });
  const raw = { width, height, channels: 4 as const };
  return new Uint8Array(await sharp(Buffer.from(data), { raw }).resize(320).jpeg().toBuffer());
}

/**
 * The recording with an edit list put in its one track: each edit is [segment duration in the
 * movie's clock, media time in the track's clock, rate as 16.16, 1 by default]. The sample's
 * `moov` follows its `mdat`, so no chunk offset moves.
 */
export function withEdits(
  m4a: Uint8Array,
  edits: readonly (readonly number[])[],
  /** `count`: the entry count the list declares; `dropBytes`: bytes cut from the list's end. */
  malformed: { readonly count?: number; readonly dropBytes?: number } = {},
): Uint8Array {
  const view = new DataView(m4a.buffer, m4a.byteOffset, m4a.byteLength);
  const name = (at: number) => Buffer.from(m4a.subarray(at + 4, at + 8)).toString("latin1");
  // A size of 1 means a 64-bit size follows, as the sample's `mdat` has.
  const size = (at: number) =>
    view.getUint32(at) === 1 ? Number(view.getBigUint64(at + 8)) : view.getUint32(at);
  const find = (start: number, end: number, wanted: string) => {
    for (let at = start; at < end; at += size(at)) if (name(at) === wanted) return at;
    throw new Error(`no ${wanted}`);
  };
  const moov = find(0, m4a.length, "moov");
  const trak = find(moov + 8, moov + view.getUint32(moov), "trak");
  const tkhd = find(trak + 8, trak + view.getUint32(trak), "tkhd");
  const insertAt = tkhd + view.getUint32(tkhd);
  const elstSize = 16 + 12 * edits.length - (malformed.dropBytes ?? 0);
  const edts = new Uint8Array(8 + elstSize);
  const out = new DataView(edts.buffer);
  out.setUint32(0, edts.length);
  edts.set(new TextEncoder().encode("edts"), 4);
  out.setUint32(8, elstSize);
  edts.set(new TextEncoder().encode("elst"), 12);
  out.setUint32(20, malformed.count ?? edits.length);
  const entries = new Uint8Array(12 * edits.length);
  const entryView = new DataView(entries.buffer);
  edits.forEach(([segment = 0, mediaTime = 0, rate = 0x10000], index) => {
    entryView.setUint32(index * 12, segment);
    entryView.setInt32(4 + index * 12, mediaTime);
    entryView.setInt32(8 + index * 12, rate);
  });
  edts.set(entries.subarray(0, elstSize - 16), 24);
  const result = new Uint8Array(m4a.length + edts.length);
  result.set(m4a.subarray(0, insertAt));
  result.set(edts, insertAt);
  result.set(m4a.subarray(insertAt), insertAt + edts.length);
  const grown = new DataView(result.buffer);
  for (const box of [moov, trak]) grown.setUint32(box, view.getUint32(box) + edts.length);
  return result;
}
