import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseBuffer } from "music-metadata";

// Reads a JSON array of absolute paths on stdin and writes one entry per path: null for a missing
// file, else its SHA-256 and the container facts music-metadata reads from its header.

const CONTAINER_BOXES = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
// Bytes of an AudioSampleEntry before its child boxes (ISO/IEC 14496-12 §12.2.3): 8 reserved and
// data-reference index, 8 version/reserved, channels, sample size, 4 reserved, sample rate; a
// QuickTime version-1 entry adds 16.
const AUDIO_SAMPLE_ENTRY_BYTES = 28;

/** The MPEG-4 audio object type of an MP4 file's first `mp4a` sample entry, or null. */
function mp4AudioObjectType(bytes) {
  const boxes = function* (start, end) {
    for (let at = start; at + 8 <= end; ) {
      let size = bytes.readUInt32BE(at);
      let header = 8;
      if (size === 1 && at + 16 <= end) {
        size = Number(bytes.readBigUInt64BE(at + 8));
        header = 16;
      } else if (size === 0) size = end - at;
      if (size < header || at + size > end) return;
      yield { type: bytes.toString("latin1", at + 4, at + 8), body: at + header, end: at + size };
      at += size;
    }
  };
  const descriptor = (at, end) => {
    if (at >= end) return null;
    const tag = bytes[at++];
    let length = 0;
    for (let i = 0; i < 4 && at < end; i++) {
      const byte = bytes[at++];
      length = (length << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    return at + length > end ? null : { tag, body: at, end: at + length };
  };
  const fromEsds = (start, end) => {
    const es = descriptor(start + 4, end); // after the full-box version and flags
    if (es?.tag !== 3) return null;
    const flags = bytes[es.body + 2];
    let at = es.body + 3;
    if (flags & 0x80) at += 2;
    if (flags & 0x40) at += 1 + bytes[at];
    if (flags & 0x20) at += 2;
    const config = descriptor(at, es.end);
    // DecoderConfigDescriptor: objectTypeIndication 0x40 is MPEG-4 Audio, stream type 5 audio.
    if (config?.tag !== 4 || bytes[config.body] !== 0x40 || bytes[config.body + 1] >>> 2 !== 5)
      return null;
    const specific = descriptor(config.body + 13, config.end);
    if (specific?.tag !== 5 || specific.body >= specific.end) return null;
    const type = bytes[specific.body] >>> 3;
    return type === 31 && specific.body + 1 < specific.end
      ? 32 + ((bytes[specific.body] & 7) << 3) + (bytes[specific.body + 1] >>> 5)
      : type;
  };
  const search = (start, end) => {
    for (const box of boxes(start, end)) {
      if (CONTAINER_BOXES.has(box.type)) {
        const found = search(box.body, box.end);
        if (found !== undefined) return found;
      } else if (box.type === "stsd") {
        for (const entry of boxes(box.body + 8, box.end)) {
          if (entry.type !== "mp4a") continue;
          const version = entry.body + 16 <= entry.end ? bytes.readUInt16BE(entry.body + 8) : 0;
          const children = entry.body + AUDIO_SAMPLE_ENTRY_BYTES + (version === 1 ? 16 : 0);
          for (const child of boxes(children, entry.end))
            if (child.type === "esds") return fromEsds(child.body, child.end);
          return null;
        }
      }
    }
    return undefined;
  };
  return search(0, bytes.length) ?? null;
}

// AAC-LC is MPEG-4 audio object type 2.
const AAC_LC = 2;
const mediaType = ({ container = "", codec = "" }, bytes) => {
  if (container === "WAVE" && codec === "PCM") return "audio/wav";
  if (container === "FLAC") return "audio/flac";
  if (container === "Ogg" && codec === "Opus") return "audio/ogg; codecs=opus";
  if (/^(M4A|mp4|isom)/iu.test(container) && codec === "MPEG-4/AAC") {
    const type = mp4AudioObjectType(bytes);
    return type === AAC_LC
      ? "audio/mp4; codecs=mp4a.40.2"
      : `audio/mp4; codecs=mp4a.40.${type ?? "unknown"}`;
  }
  return `${container || "unknown"}/${codec || "unknown"}`.slice(0, 64);
};
// The sample frames a file holds: the header's count, else its duration at its sample rate (FLAC's
// STREAMINFO and MP4's media header give a duration only); null when neither is known.
const frameCount = ({ numberOfSamples, duration, sampleRate }) => {
  if (Number.isSafeInteger(numberOfSamples) && numberOfSamples > 0) return numberOfSamples;
  if (sampleRate > 0 && Number.isFinite(duration) && duration > 0)
    return Math.round(duration * sampleRate);
  return null;
};
const results = [];
for (const path of JSON.parse(readFileSync(0, "utf8"))) {
  if (!existsSync(path)) {
    results.push(null);
    continue;
  }
  const bytes = readFileSync(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  try {
    const { format } = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true });
    results.push({
      sha256,
      mediaType: format.sampleRate ? mediaType(format, bytes) : null,
      sampleRate: format.sampleRate ?? 0,
      channels: format.numberOfChannels ?? 0,
      frames: frameCount(format),
    });
  } catch {
    results.push({ sha256, mediaType: null, sampleRate: 0, channels: 0, frames: null });
  }
}
process.stdout.write(JSON.stringify(results));
