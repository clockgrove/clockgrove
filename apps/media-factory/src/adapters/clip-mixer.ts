// A free clip has one bed and fixed-time effects. Keep the 24 kHz PCM
// samples between mixes and go straight from the master to the MP3 encoder.
import encode from "@audio/encode-mp3";
import loudness from "@audio/loudness-lufs";
import peak from "@audio/loudness-truepeak";
import { MPEGDecoder } from "mpg123-decoder";
import wavefile from "wavefile";
import type { Mixer, MixLine } from "../ports.js";
import { QUIETEST, SOUND_PROFILE } from "./assetgrove.js";

const { sampleRate, loudness: profile } = SOUND_PROFILE;
const meter = { fs: sampleRate };
const source =
  "http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia";

function decode(bytes: Uint8Array) {
  try {
    const wav = new wavefile.WaveFile(bytes);
    const fmt = wav.fmt as { sampleRate: number; numChannels: number; audioFormat: number };
    if (fmt.sampleRate !== sampleRate || ![1, 2].includes(fmt.numChannels)) return;
    const scale =
      fmt.audioFormat === 3 && wav.bitDepth === "32f"
        ? 1
        : fmt.audioFormat === 1 && ["16", "24", "32"].includes(wav.bitDepth)
          ? 2 ** (Number(wav.bitDepth) - 1)
          : undefined;
    if (!scale) return;
    const decoded = wav.getSamples(false, Float64Array) as unknown as Float64Array | Float64Array[];
    const planes = Array.isArray(decoded) ? decoded : [decoded];
    for (const plane of planes) {
      if (!plane.length || !plane.every(Number.isFinite)) return;
      if (scale !== 1) for (let i = 0; i < plane.length; i++) plane[i] = plane[i]! / scale;
    }
    return planes;
  } catch {
    return;
  }
}

function withinProfile(channels: Float32Array[], target: number) {
  const level = loudness(channels, meter);
  return (
    level !== null &&
    Math.abs(level - target) <= profile.tolerance &&
    peak(channels, meter) <= profile.truePeakCeiling
  );
}

async function master(sum: Float64Array[]) {
  const input = sum.map((channel) => Float32Array.from(channel));
  const level = loudness(input, meter);
  if (level === null) return;
  const top = peak(input, meter);
  // Same 4 dB steps and 16-bit master as localMixer, measuring the sum once.
  for (let target = profile.target; target >= QUIETEST; target -= 4) {
    if (top + (target - level) > profile.truePeakCeiling - profile.encoderHeadroom) continue;
    const gain = 10 ** ((target - level) / 20);
    const pcm = sum.map((channel) =>
      Float32Array.from(
        channel,
        (value) => Math.min(32767, Math.max(-32768, Math.round(value * gain * 32768))) / 32768,
      ),
    );
    if (!withinProfile(pcm, target)) continue;
    const encoder = await encode({
      sampleRate,
      channels: 2,
      stream: true,
      frames: pcm[0]!.length,
      meta: { comment: "DigitalSourceType=" + source },
    });
    const decoder = new MPEGDecoder();
    try {
      const bytes = Buffer.concat([encoder.encode(pcm), encoder.flush()]);
      const head = encoder.head?.();
      if (head) bytes.set(head);
      await decoder.ready;
      const audio = decoder.decode(bytes);
      if (audio.errors.length || !audio.samplesDecoded || audio.sampleRate !== sampleRate) return;
      if (withinProfile(audio.channelData, target)) return bytes;
    } finally {
      decoder.free();
      encoder.free();
    }
  }
  return undefined;
}

export function clipMixer(general: Mixer): Mixer {
  const cache = new WeakMap<Uint8Array, Float64Array[] | undefined>();
  function samples(bytes: Uint8Array) {
    if (!cache.has(bytes)) cache.set(bytes, decode(bytes));
    return cache.get(bytes);
  }
  return {
    ...general,
    async seconds(bytes, options) {
      const planes = samples(bytes);
      return planes ? planes[0]!.length / sampleRate : general.seconds(bytes, options);
    },
    async mix(parts, files, options) {
      const fallback = () => general.mix(parts, files, options);
      const transcript: MixLine[] = [];
      let sum: Float64Array[] | undefined;
      for (const part of parts) {
        options.signal.throwIfAborted();
        if (
          part.role === "speech" ||
          part.direction ||
          part.distanceM ||
          part.pan ||
          !part.name.trim()
        )
          return fallback();
        const data = files.get(part.file);
        const planes = data && samples(data);
        if (!planes) return fallback();
        const offset = Math.round(part.start * sampleRate);
        const length = planes[0]!.length;
        if (!sum && part.role === "bed") sum = [new Float64Array(length), new Float64Array(length)];
        if (!sum || offset + length > sum[0]!.length) return fallback();
        for (const [index, channel] of sum.entries()) {
          const input = planes[index] ?? planes[0]!;
          for (let i = 0; i < length; i++) channel[offset + i] = channel[offset + i]! + input[i]!;
        }
        transcript.push({
          id: part.id,
          start: part.start,
          end: (offset + length) / sampleRate,
          name: part.name,
        });
      }
      const bytes = sum && (await master(sum));
      return bytes ? { bytes, mediaType: "audio/mpeg", source, transcript } : fallback();
    },
  };
}
