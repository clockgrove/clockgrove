import { createRequire } from "node:module";
import { crc32, deflateSync } from "node:zlib";
import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Input,
  Mp4OutputFormat,
  Output,
} from "mediabunny";
import { createFile, type Entry as EditEntry, MP4BoxBuffer } from "mp4box";
import sharp, { type OverlayOptions } from "sharp";
import type { Box } from "./ports.js";

export type SniffedType = "heic" | "jpeg" | "png" | "webp" | "m4a";

/** Undecodable or unsupported input. */
export class CleanError extends Error {}

const JPEG_QUALITY = 85;
/** An iPhone's largest photo is 48 MP. */
const HEIC_MAX_PIXELS = 50_000_000;
const HEIC_BRANDS = new Set(["heic", "heix", "mif1", "msf1", "hevc"]);
const M4A_BRANDS = new Set(["M4A ", "isom", "mp42"]);

const decodeHeic = createRequire(import.meta.url)("heic-decode") as (input: {
  buffer: Uint8Array;
}) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>;

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

export function sniffType(bytes: Uint8Array): SniffedType | undefined {
  if (bytes.length < 12) return undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "webp";
  if (ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12);
    if (HEIC_BRANDS.has(brand)) return "heic";
    if (M4A_BRANDS.has(brand)) return "m4a";
  }
  return undefined;
}

interface RawImage {
  readonly data: Buffer;
  readonly width: number;
  readonly height: number;
  readonly channels: 1 | 2 | 3 | 4;
}

/** Builds the JPEG from pixels alone; sharp writes no metadata unless asked. */
async function encodeFresh(
  raw: RawImage,
): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
  const { data, width, height, channels } = raw;
  const jpeg = await sharp(data, { raw: { width, height, channels } })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
  return { jpeg: new Uint8Array(jpeg), width, height };
}

/** Decodes to upright 8-bit sRGB pixels, honouring the embedded profile and EXIF orientation. */
async function srgbPixels(input: Uint8Array | Buffer): Promise<RawImage> {
  const { data, info } = await sharp(input)
    .rotate()
    .toColourspace("srgb")
    .raw({ depth: "uchar" })
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

/**
 * sharp cannot take a profile alongside raw pixels, so the HEIC pixels are wrapped in an
 * uncompressed PNG with the source profile spliced in as an iCCP chunk right after IHDR.
 */
async function pngWithProfile(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  icc: Uint8Array | undefined,
): Promise<Buffer> {
  const png = await sharp(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), {
    raw: { width, height, channels: 4 },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
  if (!icc) return png;
  // iCCP data: profile name, NUL, compression method 0, zlib stream.
  const data = Buffer.concat([Buffer.from("icc\0\0", "latin1"), deflateSync(icc)]);
  const typeAndData = Buffer.concat([Buffer.from("iCCP", "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  const afterHeader = 8 + 25; // signature, then the IHDR chunk
  return Buffer.concat([
    png.subarray(0, afterHeader),
    length,
    typeAndData,
    crc,
    png.subarray(afterHeader),
  ]);
}

async function heicPixels(bytes: Uint8Array): Promise<RawImage> {
  const header = await sharp(bytes).metadata();
  if (!header.width || !header.height || header.width * header.height > HEIC_MAX_PIXELS) {
    throw new CleanError("HEIC image is missing a size or is too large");
  }
  const decoded = await decodeHeic({ buffer: bytes });
  return srgbPixels(await pngWithProfile(decoded.data, decoded.width, decoded.height, header.icc));
}

export async function cleanPhoto(
  bytes: Uint8Array,
): Promise<{ readonly jpeg: Uint8Array; readonly width: number; readonly height: number }> {
  const type = sniffType(bytes);
  if (type === undefined || type === "m4a") throw new CleanError("Not a supported photo");
  try {
    return await encodeFresh(type === "heic" ? await heicPixels(bytes) : await srgbPixels(bytes));
  } catch (error) {
    if (error instanceof CleanError) throw error;
    throw new CleanError("The photo could not be decoded", { cause: error });
  }
}

/** Blur strong enough to make faces and plate characters unreadable. */
export async function blurBoxes(jpeg: Uint8Array, boxes: readonly Box[]): Promise<Uint8Array> {
  try {
    const { width = 0, height = 0 } = await sharp(jpeg).metadata();
    const sigma = Math.max(1, Math.min(width, height) / 20);
    const layers: OverlayOptions[] = [];
    for (const box of boxes) {
      const left = clamp(Math.floor(box.left * width), 0, width - 1);
      const top = clamp(Math.floor(box.top * height), 0, height - 1);
      const right = clamp(Math.ceil((box.left + box.width) * width), left + 1, width);
      const bottom = clamp(Math.ceil((box.top + box.height) * height), top + 1, height);
      const region = { left, top, width: right - left, height: bottom - top };
      const input = await sharp(jpeg).extract(region).blur(sigma).png().toBuffer();
      layers.push({ input, left, top });
    }
    const { data, info } = await sharp(jpeg)
      .composite(layers)
      .raw()
      .toBuffer({ resolveWithObject: true });
    return (
      await encodeFresh({ data, width: info.width, height: info.height, channels: info.channels })
    ).jpeg;
  } catch (error) {
    throw new CleanError("The photo could not be blurred", { cause: error });
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** A recording edited in a way the cleaner can't fully apply; the sender is told to save it anew. */
export class EditedError extends CleanError {}

/** Each box in `[start, end)`: its type and where its body starts and ends; undefined past bounds. */
function* boxesIn(
  view: DataView,
  start: number,
  end: number,
): Generator<{ type: string; body: number; end: number } | undefined> {
  let at = start;
  while (at + 8 <= end) {
    let size = view.getUint32(at);
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > end) return yield undefined;
      size = Number(view.getBigUint64(at + 8));
      body = at + 16;
    } else if (size === 0) size = end - at;
    const type = String.fromCharCode(
      view.getUint8(at + 4),
      view.getUint8(at + 5),
      view.getUint8(at + 6),
      view.getUint8(at + 7),
    );
    if (size < body - at || at + size > end) return yield undefined;
    yield { type, body, end: at + size };
    at += size;
  }
  if (at !== end) yield undefined;
}

/**
 * Reads every edit box's bounds from the bytes before any parser trusts its entries: an edit box
 * must hold only edit lists, and an edit list must be version 0 or 1 with exactly the bytes its
 * entry count declares (12 per entry in version 0, 20 in version 1). Anything else is an edit
 * list the desk can't read, refused as `EditedError`. Boxes outside the edit boxes are left to the
 * parser.
 */
function checkEditListBounds(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const unreadable = () => new EditedError("An edit list the desk can't read");
  const children = (start: number, end: number, types: ReadonlySet<string>) => {
    const found: { type: string; body: number; end: number }[] = [];
    for (const box of boxesIn(view, start, end)) {
      if (box === undefined) return undefined;
      if (types.has(box.type)) found.push(box);
    }
    return found;
  };
  for (const moov of children(0, bytes.byteLength, new Set(["moov"])) ?? [])
    for (const trak of children(moov.body, moov.end, new Set(["trak"])) ?? [])
      for (const edts of children(trak.body, trak.end, new Set(["edts"])) ?? []) {
        const inside = children(edts.body, edts.end, new Set(["elst"]));
        let total = 0;
        for (const _ of boxesIn(view, edts.body, edts.end)) total += 1;
        if (inside === undefined || inside.length !== total) throw unreadable();
        for (const elst of inside) {
          if (elst.end - elst.body < 8) throw unreadable();
          const version = view.getUint8(elst.body);
          const count = view.getUint32(elst.body + 4);
          if (version > 1) throw unreadable();
          if (elst.end - elst.body !== 8 + count * (version === 1 ? 20 : 12)) throw unreadable();
        }
      }
}

/**
 * Where the recording's playback ends, in the demuxer's timeline (seconds), from its audio track's
 * edit list, read with mp4box. Mediabunny applies an edit's start (trimmed packets get negative
 * timestamps) but not its end, so the desk copies only what plays and accepts only what it fully
 * understands: no edit list, or exactly one edit of the media at normal speed. Every other edit
 * list (an empty edit anywhere, a second edit, another speed, an empty list, one it can't read)
 * is refused as `EditedError`.
 */
export function playbackEndS(bytes: Uint8Array): number | undefined {
  checkEditListBounds(bytes);
  const file = createFile();
  let failed = false;
  file.onError = () => {
    failed = true;
  };
  const copy = bytes.slice().buffer;
  try {
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(copy, 0), true);
    file.flush();
  } catch (error) {
    throw new CleanError("The recording could not be read", { cause: error });
  }
  const moov = file.moov;
  if (failed || moov === undefined || moov.mvhd === undefined)
    throw new CleanError("No movie header");
  const audio = (moov.traks ?? []).filter((trak) => trak.mdia?.hdlr?.handler === "soun");
  if (audio.length !== 1) throw new CleanError("A recording must hold exactly one audio track");
  const [trak] = audio as [(typeof audio)[number]];
  // mp4box names a box's children in `boxes`; a single named field would hide a second edit box.
  const editBoxes = (trak.boxes ?? []).filter((box) => box.box_name === "EditBox");
  if (editBoxes.length === 0) return undefined;
  const lists = editBoxes.flatMap((edts) =>
    (edts.boxes ?? [])
      .filter((box) => box.box_name === "EditListBox")
      .map((box) => box as unknown as { readonly entries?: readonly EditEntry[] }),
  );
  const [entry, ...rest] =
    editBoxes.length === 1 && lists.length === 1 ? (lists[0]?.entries ?? []) : [];
  if (
    entry === undefined ||
    rest.length > 0 ||
    !Number.isFinite(entry.segment_duration) ||
    !Number.isFinite(entry.media_time) ||
    entry.media_time < 0 ||
    entry.media_rate_integer !== 1 ||
    entry.media_rate_fraction !== 0
  )
    throw new EditedError("An edit list the desk can't clean");
  // A zero-length edit runs to the end of the media.
  return entry.segment_duration === 0 ? undefined : entry.segment_duration / moov.mvhd.timescale;
}

export async function cleanSound(
  bytes: Uint8Array,
): Promise<{ readonly m4a: Uint8Array; readonly durationS: number }> {
  let m4a: ArrayBuffer | null;
  try {
    const endS = playbackEndS(bytes);
    const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS });
    const tracks = await input.getTracks();
    const [track] = await input.getAudioTracks();
    // One track and nothing beside it: with two, the desk can't know which one the sender meant.
    if (track === undefined || tracks.length !== 1)
      throw new CleanError("A recording must hold exactly one audio track");
    const codec = await track.getCodec();
    const decoderConfig = await track.getDecoderConfig();
    if (codec === null || decoderConfig === null) throw new CleanError("No usable audio track");
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const source = new EncodedAudioPacketSource(codec);
    // The packets are copied into a track built from the codec alone: a conversion would copy the
    // input track's name, language and disposition, and a name can carry a device or file name.
    output.addAudioTrack(source);
    // No tags at all; null writes a zero creation time.
    output.setMetadataTags({ creationTime: null });
    await output.start();
    let packets = 0;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      // Only what plays is copied: a packet wholly before the edit's start or at or after its end
      // is sound the recording's edits removed. A packet the start cuts through stays whole.
      if (packet.timestamp + packet.duration <= 0) continue;
      if (endS !== undefined && packet.timestamp >= endS - 1e-9) break;
      await source.add(packet, packets === 0 ? { decoderConfig } : undefined);
      packets += 1;
    }
    if (packets === 0) throw new CleanError("No audio packets");
    source.close();
    await output.finalize();
    m4a = target.buffer;
  } catch (error) {
    if (error instanceof CleanError) throw error;
    throw new CleanError("The recording could not be decoded", { cause: error });
  }
  if (!m4a) throw new CleanError("The recording produced no output");
  const fresh = new Uint8Array(m4a);
  const durationS = await new Input({
    source: new BufferSource(fresh),
    formats: ALL_FORMATS,
  }).computeDuration();
  return { m4a: fresh, durationS };
}
