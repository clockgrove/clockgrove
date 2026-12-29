import { randomBytes } from "node:crypto";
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

/** Fresh random bytes in each kept file, so no two kept files share bytes, and so no blob. */
const UNIQUE_BYTES = 16;

/**
 * Puts 16 fresh random bytes in a comment segment right after the JPEG's start marker. Viewers
 * ignore it; it isn't made from the file, the item or the player.
 */
function withUniqueComment(jpeg: Uint8Array): Uint8Array {
  const length = 2 + UNIQUE_BYTES;
  const marked = new Uint8Array(jpeg.length + 2 + length);
  marked.set(jpeg.subarray(0, 2));
  marked.set([0xff, 0xfe, length >> 8, length & 0xff], 2);
  marked.set(randomBytes(UNIQUE_BYTES), 6);
  marked.set(jpeg.subarray(2), 6 + UNIQUE_BYTES);
  return marked;
}

/** Appends a top-level `free` box holding 16 fresh random bytes, which players skip. */
function withUniqueFreeBox(m4a: Uint8Array): Uint8Array {
  const size = 8 + UNIQUE_BYTES;
  const marked = new Uint8Array(m4a.length + size);
  marked.set(m4a);
  new DataView(marked.buffer).setUint32(m4a.length, size);
  marked.set([0x66, 0x72, 0x65, 0x65], m4a.length + 4);
  marked.set(randomBytes(UNIQUE_BYTES), m4a.length + 8);
  return marked;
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
  return { jpeg: withUniqueComment(new Uint8Array(jpeg)), width, height };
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

interface BoxAt {
  readonly type: string;
  readonly body: number;
  readonly end: number;
}

/**
 * Every box in `[start, end)`, which they must fill exactly, each of a type in `known`: a trailing
 * byte, a box that runs past its parent, a size of zero (to the end of the file) or smaller than its
 * own header, or a type the factory doesn't know there is a failure, thrown as `fail()`. There is no
 * partial answer.
 */
function scanBoxes(
  view: DataView,
  start: number,
  end: number,
  known: ReadonlySet<string>,
  fail: () => Error,
): BoxAt[] {
  const found: BoxAt[] = [];
  let at = start;
  while (at < end) {
    if (end - at < 8) throw fail();
    let size = view.getUint32(at);
    let body = at + 8;
    if (size === 1) {
      if (end - at < 16) throw fail();
      const large = view.getBigUint64(at + 8);
      if (large > BigInt(end - at)) throw fail();
      size = Number(large);
      body = at + 16;
    }
    const type = String.fromCharCode(
      view.getUint8(at + 4),
      view.getUint8(at + 5),
      view.getUint8(at + 6),
      view.getUint8(at + 7),
    );
    if (!known.has(type) || size < body - at || size > end - at) throw fail();
    found.push({ type, body, end: at + size });
    at += size;
  }
  return found;
}

/** The one box of `type` among `boxes`; none or more than one is a failure. */
function only(boxes: readonly BoxAt[], type: string, fail: () => Error): BoxAt {
  const [box, ...more] = boxes.filter((candidate) => candidate.type === type);
  if (box === undefined || more.length > 0) throw fail();
  return box;
}

/**
 * A full box's version, 0 or 1, whose body is exactly `v0` or `v1` bytes long to match it; any
 * other version or length is a failure.
 */
function fullBox(view: DataView, box: BoxAt, v0: number, v1: number, fail: () => Error): 0 | 1 {
  const length = box.end - box.body;
  const version = length >= 4 ? view.getUint8(box.body) : -1;
  if (version === 0 && length === v0) return 0;
  if (version === 1 && length === v1) return 1;
  throw fail();
}

/** The box types accepted on the way to the edit list; any other refuses the recording. */
const PADDING = ["free", "skip"];
const FILE_BOXES = new Set(["ftyp", "mdat", "moov", "wide", ...PADDING]);
const MOVIE_BOXES = new Set(["mvhd", "trak", "udta", "meta", ...PADDING]);
const TRACK_BOXES = new Set(["tkhd", "edts", "mdia", "udta", "meta", ...PADDING]);
const MEDIA_BOXES = new Set(["mdhd", "hdlr", "minf", "udta", ...PADDING]);
const EDIT_BOXES = new Set(["elst"]);

const MADE_BY_PARSER = Symbol("edit range");

/**
 * The part of a recording that plays, in the demuxer's timeline: up to `endS` seconds, or to the end
 * of the media when undefined. Only `readEditRange` makes one, after reading every byte on the way
 * to the sound track's edit list.
 */
export class EditRange {
  readonly endS: number | undefined;
  constructor(made: typeof MADE_BY_PARSER, endS: number | undefined) {
    if (made !== MADE_BY_PARSER) throw new TypeError("Only the parser makes an edit range");
    this.endS = endS;
  }
}

/**
 * Reads the recording's boxes on the way to its sound track's edit list, accounting for every byte
 * of each list it scans: the file's top level, the movie, the track, its media and its edit box,
 * each holding only box types the factory knows there (an unknown type could hide an edit box).
 * The movie must hold one movie header and one track, whose media handler is sound. Any failure on
 * the way refuses the recording (`EditedError` inside the edit box, `CleanError` before it); nothing
 * after it runs.
 *
 * Mediabunny applies an edit's start (trimmed packets get negative timestamps) but not its end, so
 * the copy keeps only what plays, and the parser accepts only what it fully understands: no edit
 * box, or one edit box holding one version 0 or 1 edit list of exactly one edit of the media at
 * normal speed. Every other edit list (an empty edit, a second edit, another speed, an empty list,
 * bytes that don't match what it declares, another version) is `EditedError`.
 */
export function readEditRange(bytes: Uint8Array): EditRange {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const unreadable = () => new CleanError("The recording's boxes don't account for every byte");
  const edited = () => new EditedError("An edit list the factory can't clean");
  const moov = only(
    scanBoxes(view, 0, bytes.byteLength, FILE_BOXES, unreadable),
    "moov",
    unreadable,
  );
  const inMovie = scanBoxes(view, moov.body, moov.end, MOVIE_BOXES, unreadable);
  const mvhd = only(inMovie, "mvhd", unreadable);
  const trak = only(inMovie, "trak", unreadable);
  // A movie header is 100 bytes in version 0 and 112 in version 1; the timescale follows the times.
  const mvhdVersion = fullBox(view, mvhd, 100, 112, unreadable);
  const timescale = view.getUint32(mvhd.body + (mvhdVersion === 0 ? 12 : 20));
  if (timescale === 0) throw unreadable();
  const inTrack = scanBoxes(view, trak.body, trak.end, TRACK_BOXES, unreadable);
  // A track header is 84 bytes in version 0 and 96 in version 1.
  fullBox(view, only(inTrack, "tkhd", unreadable), 84, 96, unreadable);
  const mdia = only(inTrack, "mdia", unreadable);
  const inMedia = scanBoxes(view, mdia.body, mdia.end, MEDIA_BOXES, unreadable);
  // The demuxer times the sound by the media header's timescale, which follows its times: a version
  // that doesn't match the header's length would misplace it, so the length must fit the version.
  const mdhd = only(inMedia, "mdhd", unreadable);
  const mdhdVersion = fullBox(view, mdhd, 24, 36, unreadable);
  if (view.getUint32(mdhd.body + (mdhdVersion === 0 ? 12 : 20)) === 0) throw unreadable();
  const hdlr = only(inMedia, "hdlr", unreadable);
  // Version and flags, a reserved word, the handler type, three reserved words, then a name.
  if (hdlr.end - hdlr.body < 24 || view.getUint8(hdlr.body) !== 0) throw unreadable();
  const handler = String.fromCharCode(...bytes.subarray(hdlr.body + 8, hdlr.body + 12));
  if (handler !== "soun") throw new CleanError("A recording must hold exactly one audio track");
  const editBoxes = inTrack.filter((box) => box.type === "edts");
  if (editBoxes.length === 0) return new EditRange(MADE_BY_PARSER, undefined);
  const [edts, ...moreEditBoxes] = editBoxes as [BoxAt, ...BoxAt[]];
  if (moreEditBoxes.length > 0) throw edited();
  const [elst, ...moreInEdits] = scanBoxes(view, edts.body, edts.end, EDIT_BOXES, edited);
  if (elst === undefined || moreInEdits.length > 0) throw edited();
  if (elst.end - elst.body < 8) throw edited();
  const version = view.getUint8(elst.body);
  if (version !== 0 && version !== 1) throw edited();
  const count = view.getUint32(elst.body + 4);
  const entrySize = version === 1 ? 20 : 12;
  if (elst.end - elst.body !== 8 + count * entrySize || count !== 1) throw edited();
  const entry = elst.body + 8;
  const segmentDuration = version === 1 ? Number(view.getBigUint64(entry)) : view.getUint32(entry);
  const mediaTime = version === 1 ? Number(view.getBigInt64(entry + 8)) : view.getInt32(entry + 4);
  const rateAt = entry + (version === 1 ? 16 : 8);
  const rateInteger = view.getInt16(rateAt);
  const rateFraction = view.getInt16(rateAt + 2);
  if (
    !Number.isSafeInteger(segmentDuration) ||
    !Number.isSafeInteger(mediaTime) ||
    mediaTime < 0 ||
    rateInteger !== 1 ||
    rateFraction !== 0
  )
    throw edited();
  // A zero-length edit runs to the end of the media.
  return new EditRange(
    MADE_BY_PARSER,
    segmentDuration === 0 ? undefined : segmentDuration / timescale,
  );
}

export async function cleanSound(
  bytes: Uint8Array,
): Promise<{ readonly m4a: Uint8Array; readonly durationS: number }> {
  return copySound(bytes, readEditRange(bytes));
}

/** Copies the packets that play: it takes the range only the parser makes, so it can't skip it. */
async function copySound(
  bytes: Uint8Array,
  range: EditRange,
): Promise<{ readonly m4a: Uint8Array; readonly durationS: number }> {
  if (!(range instanceof EditRange)) throw new TypeError("Only the parser makes an edit range");
  const { endS } = range;
  let m4a: ArrayBuffer | null;
  try {
    const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS });
    const tracks = await input.getTracks();
    const [track] = await input.getAudioTracks();
    // One track and nothing beside it: with two, the factory can't know which one the sender meant.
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
  const fresh = withUniqueFreeBox(new Uint8Array(m4a));
  const durationS = await new Input({
    source: new BufferSource(fresh),
    formats: ALL_FORMATS,
  }).computeDuration();
  return { m4a: fresh, durationS };
}
