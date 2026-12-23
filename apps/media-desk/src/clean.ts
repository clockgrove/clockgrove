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

interface Mp4Box {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

function* mp4Boxes(view: DataView, start: number, end: number): Generator<Mp4Box> {
  let at = start;
  while (at + 8 <= end) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) throw new CleanError("A truncated box");
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) size = end - at;
    if (size < header || at + size > end) throw new CleanError("A malformed box");
    const name = String.fromCharCode(
      view.getUint8(at + 4),
      view.getUint8(at + 5),
      view.getUint8(at + 6),
      view.getUint8(at + 7),
    );
    yield { name, start: at + header, end: at + size };
    at += size;
  }
}

function child(view: DataView, parent: Mp4Box, name: string): Mp4Box | undefined {
  for (const box of mp4Boxes(view, parent.start, parent.end)) if (box.name === name) return box;
  return undefined;
}

/**
 * Where the recording's playback ends, in the demuxer's timeline (seconds), from its audio
 * track's edit list. Mediabunny applies an edit's start (trimmed packets get negative timestamps)
 * but not its end, and only the first edit. The desk copies only what plays, so it reads the edit
 * list itself and refuses one it can't apply: more than one audio track, more than one edit of the
 * media, or a rate other than 1.
 */
export function playbackEndS(bytes: Uint8Array): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = [...mp4Boxes(view, 0, bytes.byteLength)];
  const moov = top.find((box) => box.name === "moov");
  if (moov === undefined) throw new CleanError("No movie box");
  const mvhd = child(view, moov, "mvhd");
  if (mvhd === undefined) throw new CleanError("No movie header");
  const movieTimescale = view.getUint32(mvhd.start + (view.getUint8(mvhd.start) === 1 ? 20 : 12));
  const audio = [...mp4Boxes(view, moov.start, moov.end)].filter((trak) => {
    if (trak.name !== "trak") return false;
    const mdia = child(view, trak, "mdia");
    const hdlr = mdia && child(view, mdia, "hdlr");
    return hdlr !== undefined && view.getUint32(hdlr.start + 8) === 0x736f756e; // "soun"
  });
  if (audio.length !== 1) throw new CleanError("A recording must hold exactly one audio track");
  const [trak] = audio as [Mp4Box];
  const edts = child(view, trak, "edts");
  const elst = edts && child(view, edts, "elst");
  if (elst === undefined) return undefined;
  const version = view.getUint8(elst.start);
  const count = view.getUint32(elst.start + 4);
  const entry = version === 1 ? 20 : 12;
  if (elst.start + 8 + count * entry > elst.end) throw new CleanError("A truncated edit list");
  let empty = 0;
  let end: number | undefined;
  for (let index = 0; index < count; index += 1) {
    const at = elst.start + 8 + index * entry;
    const segment = version === 1 ? Number(view.getBigUint64(at)) : view.getUint32(at);
    const mediaTime = version === 1 ? Number(view.getBigInt64(at + 8)) : view.getInt32(at + 4);
    const rate = view.getInt32(at + (version === 1 ? 16 : 8));
    if (mediaTime === -1 && end === undefined) {
      empty += segment;
      continue;
    }
    if (end !== undefined || mediaTime < 0 || rate !== 0x10000)
      throw new CleanError("An edit list the desk can't apply");
    // A zero-length edit runs to the end of the media.
    end = segment === 0 ? Number.POSITIVE_INFINITY : (empty + segment) / movieTimescale;
  }
  return end === undefined || end === Number.POSITIVE_INFINITY ? undefined : end;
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
