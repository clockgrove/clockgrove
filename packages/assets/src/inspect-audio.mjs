import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseBuffer } from "music-metadata";

// Reads a JSON array of absolute paths on stdin and writes one entry per path: null for a missing
// file, else its SHA-256 and the container facts music-metadata reads from its header.
const mediaType = ({ container = "", codec = "" }) => {
  if (container === "WAVE" && codec === "PCM") return "audio/wav";
  if (container === "FLAC") return "audio/flac";
  if (container === "Ogg" && codec === "Opus") return "audio/ogg; codecs=opus";
  if (/^(M4A|mp4|isom)/iu.test(container) && codec === "MPEG-4/AAC")
    return "audio/mp4; codecs=mp4a.40.2";
  return `${container || "unknown"}/${codec || "unknown"}`;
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
    const type = mediaType(format);
    const master = type === "audio/wav" || type === "audio/flac";
    results.push({
      sha256,
      mediaType: format.sampleRate ? type : null,
      sampleRate: format.sampleRate ?? 0,
      channels: format.numberOfChannels ?? 0,
      frames: master ? (format.numberOfSamples ?? null) : null,
    });
  } catch {
    results.push({ sha256, mediaType: null, sampleRate: 0, channels: 0, frames: null });
  }
}
process.stdout.write(JSON.stringify(results));
