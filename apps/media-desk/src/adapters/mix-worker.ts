// Standalone Node worker. Keep runtime imports to installed packages so Node can
// strip types directly without the desk's workspace loader or its startup work.
import { parentPort } from "node:worker_threads";
import { mixScene, type SceneProfile } from "@clockgrove/assetgrove-make";
import wavefile from "wavefile";
import type { Mixer } from "../ports.js";
import type { AudioJob } from "./mixer.js";

const { WaveFile } = wavefile;

/**
 * Decisions: 24 kHz carries ambience and short effects in a third of CD rate's bytes; −16 LUFS
 * (±1, true peak −1 dBTP) is the common loudness for speech and ambience on phones.
 */
const SOUND_PROFILE: SceneProfile = {
  sampleRate: 24_000,
  loudness: { target: -16, tolerance: 1, truePeakCeiling: -1, encoderHeadroom: 1 },
};

/** Decision: measuring or cutting one sound wants its length, never its loudness, so aim low. */
const MEASURE_PROFILE: SceneProfile = {
  sampleRate: 24_000,
  loudness: { target: -40, tolerance: 30, truePeakCeiling: -1, encoderHeadroom: 1 },
};

/** Mixes through the library's `mixScene` into MP3, which it encodes itself, needing no FFmpeg. */
function assetgroveMixer(): Mixer {
  return {
    async mix(parts, files, { signal }) {
      let mixed: Awaited<ReturnType<typeof mixScene>> | undefined;
      // Decision: a mix whose peaks keep it from the target is made 4 dB quieter, twice at most; a
      // quieter clip beats none. The library refuses a level that would clip.
      // Mastering brings even a lone distant bed back to full loudness. Keep the nearest
      // part's inverse-distance loss in the target. Any local part anchors the usual mix.
      const nearest = Math.min(...parts.map((part) => part.distanceM ?? 1));
      const loss = 20 * Math.log10(nearest);
      for (const base of [-16, -20, -24])
        try {
          mixed = await mixScene(
            { parts: [...parts], formats: ["mp3"] },
            files,
            {
              ...SOUND_PROFILE,
              loudness: { ...SOUND_PROFILE.loudness, target: base - loss },
            },
            { signal },
          );
          break;
        } catch (error) {
          if (base === -24 || !String(error).includes("true peak")) throw error;
        }
      if (mixed === undefined) throw new Error("The mix gave no clip");
      const [output] = mixed.outputs;
      if (output === undefined) throw new Error("The mix gave no clip");
      if (mixed.missing.length > 0) throw new Error("A part of the mix has no name or line");
      return {
        bytes: output.bytes,
        mediaType: output.mediaType,
        source: mixed.provenance.digitalSourceType,
        transcript: mixed.transcript.map(({ id, start, end, name, speaker, words }) =>
          speaker !== undefined && words !== undefined
            ? { id, start, end, speaker, words }
            : { id, start, end, name: name ?? "" },
        ),
      };
    },
    // The library decodes any format it reads into WAV; wavefile keeps its first samples.
    async cut(bytes, seconds, { signal }) {
      const alone = await mixScene(
        {
          parts: [{ id: "alone", file: "alone", role: "effect", start: 0, name: "alone" }],
          formats: ["wav"],
        },
        new Map([["alone", bytes]]),
        MEASURE_PROFILE,
        { signal },
      );
      const wav = new WaveFile(alone.outputs[0]?.bytes);
      // As floats from −1 to 1, whatever bit depth the library wrote.
      wav.toBitDepth("32f");
      // The library brought the sound to the measuring level; undo that, so the cut piece plays
      // at the level of the whole pieces before it.
      const back = 10 ** (-alone.provenance.gainDb / 20);
      const channels = wav.getSamples(false, Float64Array) as unknown as
        | Float64Array
        | Float64Array[];
      const all = Array.isArray(channels) ? channels : [channels];
      const rate = MEASURE_PROFILE.sampleRate as number;
      const keep = Math.max(1, Math.round(seconds * rate));
      const out = new WaveFile();
      out.fromScratch(
        all.length,
        rate,
        "32f",
        all.map((channel) => channel.subarray(0, keep).map((sample) => sample * back)),
      );
      return out.toBuffer();
    },
    async seconds(bytes, { signal }) {
      const alone = await mixScene(
        { parts: [{ id: "alone", file: "alone", role: "effect", start: 0, name: "alone" }] },
        new Map([["alone", bytes]]),
        MEASURE_PROFILE,
        { signal },
      );
      return alone.transcript[0]?.end ?? 0;
    },
  };
}

const mixer = assetgroveMixer();
const port = parentPort;
if (!port) throw new Error("Mixer needs a worker port");
port.on("message", async (job: AudioJob) => {
  // Cancellation terminates this worker even during synchronous encoding.
  const options = { signal: new AbortController().signal };
  try {
    const value =
      job.kind === "mix"
        ? await mixer.mix(job.parts, job.files, options)
        : job.kind === "cut"
          ? await mixer.cut(job.bytes, job.seconds, options)
          : await mixer.seconds(job.bytes, options);
    port.postMessage({ value });
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error : new Error(String(error)) });
  }
});
