// The Maker and the Mixer over Assetgrove's published library. It supplies the model routes,
// reference labelling, the per-call spending cap, the speech, the line check, the mixing and the AI
// marks; the factory adds up what calls spend together.
import {
  type Context,
  type Cost,
  checkSpeech,
  make,
  mixScene,
  type Route,
  readPicture,
  type SceneProfile,
  speakConversation,
} from "@clockgrove/assetgrove-make";
import type { MediaProviderRefusal } from "@clockgrove/contracts";
import wavefile from "wavefile";
import type { ProviderStep } from "../diagnostics.js";
import {
  DEFAULT_READER,
  type MakeCost,
  type Maker,
  type Mixer,
  type SpokenLine,
} from "../ports.js";
import { atOnce, LINES_PER_CALL } from "../radio/at-once.js";
import { SPEECH_MODEL, type StockVoice } from "../radio/voices.js";

export { assetgroveMixer } from "./mixer.js";

import type { PainterOptions } from "../../../../infra/media-factory.js";

export interface AssetgroveRoute {
  readonly model: string;
  /** The most one call may cost: the factory reserves it and the library caps the call at it. */
  readonly maxCostMicrousd: number;
}

export interface GatewayBill {
  /** Provider calls submitted, refused ones too. */
  calls: number;
  providerRefusal?: MediaProviderRefusal;
}

export interface AssetgroveMakerConfig {
  readonly failure?: (step: ProviderStep, error: unknown) => void;
  /** Shared only by the submissions of a single factory command. */
  readonly bill?: GatewayBill;
  readonly painter?: AssetgroveRoute & PainterOptions;
  readonly livingPainting?: boolean;
  readonly sound: AssetgroveRoute;
  readonly reader?: Omit<AssetgroveRoute, "model"> & { readonly model?: string };
  /** The most one spoken line may cost. Without it, and `check`, the factory speaks nothing. */
  readonly speech?: Omit<AssetgroveRoute, "model">;
  /** The most one line's check may cost. */
  readonly check?: Omit<AssetgroveRoute, "model">;
  /** The Vercel AI Gateway key. Not needed when `provider` answers instead. */
  readonly apiKey?: string;
  /** The library's own replaceable provider; tests pass recorded answers. */
  readonly provider?: Context["provider"];
  readonly now?: () => Date;
}

/** Encode once before marking. A provider's metadata can hold the prompt. */
async function withoutMetadata(bytes: Uint8Array, mediaType: string, livingPainting = false) {
  const { default: sharp } = await import("sharp");
  const image = sharp(bytes).autoOrient();
  if (livingPainting) {
    // Full chroma keeps coloured lettering sharp. Quality 92 fits the cave prints under 400 KB.
    return {
      mediaType: "image/jpeg",
      bytes: await image
        .flatten({ background: "white" })
        .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
        .toBuffer(),
    };
  }
  return {
    mediaType,
    bytes: await image
      .jpeg({ quality: 95, force: false })
      .webp({ quality: 95, force: false })
      .toBuffer(),
  };
}

export class MakerSetupError extends Error {}

function micro(cost: Cost): MakeCost {
  // Rounded to whole nanodollars first, so a float such as 0.07 × 10⁶ never gains a µUSD.
  return cost === "unknown" ? cost : Math.ceil(Math.round(cost * 1e9) / 1e3);
}

/** Refuses a reader that is the painter, a route with no whole positive maximum, and no key. */
export function assetgroveMaker(config: AssetgroveMakerConfig): Maker {
  const reader = config.reader && (config.reader.model ?? DEFAULT_READER);
  const painter = config.painter?.model;
  const options = {
    ...(config.painter?.quality && { quality: config.painter.quality }),
    ...(config.painter?.complexity && { complexity: config.painter.complexity }),
  };
  if (!!config.painter !== !!config.reader)
    throw new MakerSetupError("Supply painter and reader together");
  if (painter && reader === painter)
    throw new MakerSetupError("The reader must be a different model from the painter");
  const routes = [config.painter, config.sound, config.reader, config.speech, config.check];
  for (const route of routes.filter((entry) => entry !== undefined))
    if (!Number.isSafeInteger(route.maxCostMicrousd) || route.maxCostMicrousd <= 0)
      throw new MakerSetupError("Each making route states a whole positive maximum in µUSD");
  if (config.provider === undefined && !config.apiKey)
    throw new MakerSetupError("Making needs the gateway key");
  const now = config.now ?? (() => new Date());
  const route = (model: string, maxCostMicrousd: number): Route => ({
    gateway: "vercel",
    model,
    maxCostUsd: maxCostMicrousd / 1e6,
  });
  // Assetgrove allows one submission POST per operation and hides its status on failure.
  async function submit<T extends { costUsd: Cost }>(
    step: ProviderStep,
    maxCostMicrousd: number,
    signal: AbortSignal,
    work: (context: Context) => Promise<T>,
  ): Promise<T> {
    let refused = false;
    const bill = config.bill;
    function beforeSubmission() {
      if (bill?.providerRefusal === "key" || bill?.providerRefusal === "credit") {
        refused = true;
        throw new Error("Gateway unavailable for this command");
      }
      if (bill) bill.calls++;
    }
    function observe(response: Response) {
      if (!response.ok) config.failure?.(step, response);
      const { status } = response;
      const reason =
        status === 402
          ? "credit"
          : status === 401 || status === 403
            ? "key"
            : status === 429
              ? "rate"
              : undefined;
      if (!reason) return;
      refused = true;
      if (bill && (!bill.providerRefusal || bill.providerRefusal === "rate"))
        bill.providerRefusal = reason;
    }
    const { provider } = config;
    const result = await work({
      signal,
      capUsd: maxCostMicrousd / 1e6,
      now,
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      ...(provider
        ? {
            provider: async (call, signal) => {
              beforeSubmission();
              try {
                return await provider(call, signal);
              } catch (error) {
                if (error instanceof Response) observe(error);
                throw error;
              }
            },
          }
        : {}),
      async fetch(input, init) {
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method.toUpperCase() !== "POST") return fetch(input, init);
        beforeSubmission();
        const response = await fetch(input, init).catch((error: unknown) => {
          config.failure?.(step, error);
          throw error;
        });
        observe(response);
        return response;
      },
    });
    return refused ? { ...result, costUsd: 0 } : result;
  }
  const speech = config.speech;
  const check = config.check;
  return {
    ...(painter && reader && { painter, reader, painterOptions: options }),
    speaks: speech !== undefined && check !== undefined,
    // Assetgrove Make reserves Aura's 30 USD per million characters against UTF-8 bytes.
    maxSpeechBytes: (model) =>
      model === SPEECH_MODEL && speech ? Math.floor(speech.maxCostMicrousd / 30) : undefined,
    maxCostMicrousd: (call) =>
      call === "speech"
        ? (speech?.maxCostMicrousd ?? 0)
        : call === "check"
          ? (check?.maxCostMicrousd ?? 0)
          : ((call === "read" ? config.reader : call === "image" ? config.painter : config.sound)
              ?.maxCostMicrousd ?? 0),
    async make(request, { signal }) {
      const chosen = request.kind === "image" ? config.painter : config.sound;
      if (!chosen) return { ok: false, error: "invalid", costMicrousd: 0 };
      const result = await submit(request.kind, chosen.maxCostMicrousd, signal, (context) =>
        make(
          {
            ...request,
            route: {
              ...route(chosen.model, chosen.maxCostMicrousd),
              ...(request.kind === "image" && options),
            },
          },
          context,
        ),
      );
      // The provenance holds the prompt: it never leaves the adapter.
      if (!result.ok)
        return { ok: false, error: result.error, costMicrousd: micro(result.costUsd) };
      const { bytes, mediaType } = result.value;
      const costMicrousd = micro(result.costUsd);
      // A sound loses its metadata when the mixer encodes it anew.
      if (request.kind !== "image") return { ok: true, value: { bytes, mediaType }, costMicrousd };
      try {
        const media = await withoutMetadata(bytes, mediaType, config.livingPainting);
        // The library exports no way to mark a file, but marks whatever its provider returns.
        const marked = await make(
          { kind: "image", prompt: "mark", route: route(chosen.model, chosen.maxCostMicrousd) },
          {
            signal,
            capUsd: chosen.maxCostMicrousd / 1e6,
            now,
            provider: async () => ({ requestId: "mark", costUsd: 0, media }),
          },
        );
        if (marked.ok) return { ok: true, value: { ...marked.value }, costMicrousd };
      } catch {
        // Bytes that are no picture.
      }
      return { ok: false, error: "output", costMicrousd };
    },
    async read(request, { signal }) {
      if (!config.reader || !reader || !painter)
        return { ok: false, error: "invalid", costMicrousd: 0 };
      const { maxCostMicrousd } = config.reader;
      const result = await submit("read", maxCostMicrousd, signal, (context) =>
        readPicture(
          {
            picture: request.picture,
            painter,
            prompt: request.prompt,
            route: route(reader, maxCostMicrousd),
            maxOutputTokens: request.maxOutputTokens,
            // Reading a picture back needs little thought, and thinking is most of the wait and bill.
            reasoning: "low",
            decode: request.decode,
          },
          context,
        ),
      );
      if (!result.ok)
        return { ok: false, error: result.error, costMicrousd: micro(result.costUsd) };
      return { ok: true, value: result.value, costMicrousd: micro(result.costUsd) };
    },
    async speak(lines, { signal }) {
      if (speech === undefined || lines.length === 0)
        return { ok: false, error: "invalid", costMicrousd: 0 };
      const cast = ({ model, id }: StockVoice) => ({
        route: route(model, speech.maxCostMicrousd),
        voice: { id, settings: { speed: 1 } },
        auditionedLanguages: [],
      });
      // A refused line must not erase earlier receipts. Keep the same concurrent batches,
      // but ask the library for each line's bill separately.
      const calls: (typeof lines)[] = [];
      for (let at = 0; at < lines.length; at += LINES_PER_CALL)
        calls.push(lines.slice(at, at + LINES_PER_CALL));
      const batches = await atOnce(
        calls,
        async (call) => {
          const answers = [];
          for (const { speaker, words, voice, delivery } of call) {
            const result = await submit("speech", speech.maxCostMicrousd, signal, (context) =>
              speakConversation(
                [
                  {
                    speaker,
                    prompt: words,
                    cast: cast(voice),
                    ...(delivery === undefined ? {} : { delivery }),
                  },
                ],
                context,
              ),
            );
            answers.push(result);
            if (!result.ok) break;
            if (
              result.costUsd !== "unknown" &&
              result.costUsd > speech.maxCostMicrousd / 1e6 &&
              answers.length < call.length
            ) {
              answers.push({ ok: false, error: "cap", costUsd: 0 } as const);
              break;
            }
          }
          return answers;
        },
        (answers) => answers.some(({ ok }) => !ok),
      );
      const results = batches.flat();
      const costMicrousd = results
        .map(({ costUsd }) => micro(costUsd))
        .reduce((sum, cost) => (sum === "unknown" || cost === "unknown" ? "unknown" : sum + cost));
      const spoken: SpokenLine[] = [];
      let start = 0;
      for (const result of results) {
        if (!result.ok) return { ok: false, error: result.error, costMicrousd };
        // Each conversation counts from its own first line; the script goes on from the one before.
        // The provenance holds the prompt: only the line's own words leave the adapter.
        for (const { bytes, mediaType, speaker, words, offset, durationS } of result.value)
          spoken.push({ bytes, mediaType, speaker, words, offset: start + offset, durationS });
        const last = spoken.at(-1);
        if (last !== undefined) start = last.offset + last.durationS;
      }
      return { ok: true, value: spoken, costMicrousd };
    },
    async checkLine(line, { signal }) {
      if (check === undefined) return { ok: false, error: "invalid", costMicrousd: 0 };
      const result = await submit("check", check.maxCostMicrousd, signal, (context) =>
        checkSpeech({ wav: line.bytes, script: line.words }, context),
      );
      if (!result.ok)
        return { ok: false, error: result.error, costMicrousd: micro(result.costUsd) };
      // What was heard stays here: only the verdict leaves the adapter.
      return { ok: true, value: result.value.status, costMicrousd: micro(result.costUsd) };
    },
  };
}

const { WaveFile } = wavefile;

/**
 * Decisions: 24 kHz carries ambience and short effects in a third of CD rate's bytes; −16 LUFS
 * (±1, true peak −1 dBTP) is the common loudness for speech and ambience on phones.
 */
export const SOUND_PROFILE = {
  sampleRate: 24_000,
  loudness: { target: -16, tolerance: 1, truePeakCeiling: -1, encoderHeadroom: 1 },
} satisfies SceneProfile;

/** Decision: measuring or cutting one sound wants its length, never its loudness, so aim low. */
const MEASURE_PROFILE: SceneProfile = {
  sampleRate: 24_000,
  loudness: { target: -40, tolerance: 30, truePeakCeiling: -1, encoderHeadroom: 1 },
};

/** Decision: how far a mix goes down for its peaks. No recorded sound is this much sharper than loud. */
export const QUIETEST = -48;

// At the mix rate each PCM frame is one output frame. Counting complete frames
// avoids mastering and encoding a throwaway mix before the foreground clip.
function pcmSeconds(bytes: Uint8Array): number | undefined {
  try {
    const wav = new WaveFile(bytes);
    const { audioFormat, sampleRate, numChannels } = wav.fmt as {
      audioFormat: number;
      sampleRate: number;
      numChannels: number;
    };
    if (
      sampleRate !== MEASURE_PROFILE.sampleRate ||
      !(numChannels > 0) ||
      (audioFormat !== 1 && audioFormat !== 3)
    )
      return undefined;
    if (
      (numChannels === 1 || numChannels === 2) &&
      ((audioFormat === 1 && wav.bitDepth === "16") ||
        (audioFormat === 3 && wav.bitDepth === "32f"))
    ) {
      // Use the actual payload, not the declared duration or chunk size.
      const { samples } = wav.data as { samples: Uint8Array };
      const frameBytes = numChannels * (wav.bitDepth === "16" ? 2 : 4);
      if (samples.byteLength && samples.byteLength % frameBytes === 0)
        return samples.byteLength / frameBytes / sampleRate;
    } else {
      const samples = wav.getSamples(true);
      if (samples.length && samples.length % numChannels === 0)
        return samples.length / numChannels / sampleRate;
    }
  } catch {
    // Let Assetgrove decode other formats and report invalid input as usual.
  }
  return undefined;
}

/** Mixes through the library's `mixScene` into MP3, which it encodes itself, needing no FFmpeg. */
export function localMixer(): Mixer {
  return {
    async mix(parts, files, { signal }) {
      let mixed: Awaited<ReturnType<typeof mixScene>> | undefined;
      // Decision: a mix whose peaks keep it from the target is made 4 dB quieter until they fit: a
      // quieter clip beats none. The library refuses a level that would clip.
      // Mastering brings even a lone distant bed back to full loudness. Keep the nearest
      // part's inverse-distance loss in the target. Any local part anchors the usual mix.
      const nearest = Math.min(...parts.map((part) => part.distanceM ?? 1));
      const loss = 20 * Math.log10(nearest);
      for (let base = -16; mixed === undefined; base -= 4)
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
        } catch (error) {
          if (base <= QUIETEST || !String(error).includes("true peak")) throw error;
        }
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
      signal.throwIfAborted();
      const duration = pcmSeconds(bytes);
      if (duration !== undefined) return duration;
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
export { mixScene, type PreparedCall } from "@clockgrove/assetgrove-make";
