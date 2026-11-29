import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createFile, Log, MP4BoxBuffer } from "mp4box";
import { parseBuffer } from "music-metadata";

// Reads a JSON array of absolute paths on stdin and writes one entry per path: null for a missing
// file, else its SHA-256 and the container facts music-metadata reads from its header, with
// mp4box.js reading an MP4's codec, since music-metadata reports any `mp4a` entry as AAC.

// mp4box.js's diagnostics would share stdout with the result.
Log.setLogLevel(Log.error);

/** The RFC 6381 codec string of an MP4 file's first audio track (`mp4a.40.2` for AAC-LC), or null. */
function mp4AudioCodec(bytes) {
  const file = createFile();
  let codec = null;
  file.onReady = (info) => {
    codec = info.audioTracks[0]?.codec ?? null;
  };
  file.onError = () => {};
  const buffer = MP4BoxBuffer.fromArrayBuffer(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    0,
  );
  file.appendBuffer(buffer);
  file.flush();
  return codec;
}

const mediaType = ({ container = "", codec = "" }, bytes) => {
  if (container === "WAVE" && codec === "PCM") return "audio/wav";
  if (container === "FLAC") return "audio/flac";
  if (container === "Ogg" && codec === "Opus") return "audio/ogg; codecs=opus";
  if (/^(M4A|mp4|isom)/iu.test(container) && codec === "MPEG-4/AAC") {
    return `audio/mp4; codecs=${mp4AudioCodec(bytes) ?? "unknown"}`.slice(0, 64);
  }
  return `${container || "unknown"}/${codec || "unknown"}`.slice(0, 64);
};
// Ogg Opus counts its frames in 48 kHz granules whatever input rate its OpusHead records, and it
// always decodes at 48 kHz (RFC 7845 §4, §5.1), so 48000 is the rate its frames are counted at.
const OPUS_RATE = 48000;
const sampleRate = (format) =>
  format.container === "Ogg" && format.codec === "Opus" ? OPUS_RATE : (format.sampleRate ?? 0);
// The sample frames a file holds: the header's count, else its duration at its sample rate (FLAC's
// STREAMINFO and MP4's media header give a duration only); null when neither is known.
const frameCount = ({ numberOfSamples, duration }, sampleRate) => {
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
      sampleRate: sampleRate(format),
      channels: format.numberOfChannels ?? 0,
      frames: frameCount(format, sampleRate(format)),
    });
  } catch {
    results.push({ sha256, mediaType: null, sampleRate: 0, channels: 0, frames: null });
  }
}
process.stdout.write(JSON.stringify(results));
