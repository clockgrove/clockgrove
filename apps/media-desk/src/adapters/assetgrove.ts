// The Maker and the Mixer over Assetgrove's published library. The library supplies the model
// routes, reference labelling, the per-call spending cap, the mixing and the AI marks; the desk adds
// up what calls spend together.
import {
  type Context,
  type Cost,
  make,
  mixScene,
  type Route,
  readPicture,
  type SceneProfile,
} from "@clockgrove/assetgrove-make";
import { DEFAULT_READER, type MakeCost, type Maker, type Mixer } from "../ports.js";

/**
 * Decisions: 24 kHz carries ambience and short effects in a third of CD rate's bytes; −16 LUFS
 * (±1, true peak −1 dBTP) is the common loudness for speech and ambience on phones.
 */
export const SOUND_PROFILE: SceneProfile = {
  sampleRate: 24_000,
  loudness: { target: -16, tolerance: 1, truePeakCeiling: -1, encoderHeadroom: 1 },
};

/** Mixes through the library's `mixScene` into MP3, which it encodes itself, needing no FFmpeg. */
export function assetgroveMixer(): Mixer {
  return {
    async mix(parts, files, { signal }) {
      const mixed = await mixScene({ parts: [...parts], formats: ["mp3"] }, files, SOUND_PROFILE, {
        signal,
      });
      const [output] = mixed.outputs;
      if (output === undefined) throw new Error("The mix gave no clip");
      return {
        bytes: output.bytes,
        mediaType: output.mediaType,
        transcript: mixed.transcript.map(({ id, start, end, name }) => ({
          id,
          start,
          end,
          name: name ?? "",
        })),
      };
    },
    async seconds(bytes, { signal }) {
      const alone = await mixScene(
        { parts: [{ id: "alone", file: "alone", role: "effect", start: 0, name: "alone" }] },
        new Map([["alone", bytes]]),
        SOUND_PROFILE,
        { signal },
      );
      return alone.transcript[0]?.end ?? 0;
    },
  };
}

export interface AssetgroveRoute {
  readonly model: string;
  /** The most one call may cost: the desk reserves it and the library caps the call at it. */
  readonly maxCostMicrousd: number;
}

export interface AssetgroveMakerConfig {
  readonly painter: AssetgroveRoute;
  readonly sound: AssetgroveRoute;
  readonly reader: Omit<AssetgroveRoute, "model"> & { readonly model?: string };
  /** The Vercel AI Gateway key. Not needed when `provider` answers instead. */
  readonly apiKey?: string;
  /** The library's own replaceable provider; tests pass recorded answers. */
  readonly provider?: Context["provider"];
  readonly now?: () => Date;
}

export class MakerSetupError extends Error {}

function micro(cost: Cost): MakeCost {
  // Rounded to whole nanodollars first, so a float such as 0.07 × 10⁶ never gains a µUSD.
  return cost === "unknown" ? cost : Math.ceil(Math.round(cost * 1e9) / 1e3);
}

/** Refuses a reader that is the painter, a route with no whole positive maximum, and no key. */
export function assetgroveMaker(config: AssetgroveMakerConfig): Maker {
  const reader = config.reader.model ?? DEFAULT_READER;
  const painter = config.painter.model;
  if (reader === painter)
    throw new MakerSetupError("The reader must be a different model from the painter");
  for (const route of [config.painter, config.sound, config.reader])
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
  const context = (maxCostMicrousd: number, signal: AbortSignal): Context => ({
    signal,
    capUsd: maxCostMicrousd / 1e6,
    now,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.provider ? { provider: config.provider } : {}),
  });
  return {
    painter,
    reader,
    maxCostMicrousd: (call) =>
      (call === "read" ? config.reader : call === "image" ? config.painter : config.sound)
        .maxCostMicrousd,
    async make(request, { signal }) {
      const chosen = request.kind === "image" ? config.painter : config.sound;
      const result = await make(
        { ...request, route: route(chosen.model, chosen.maxCostMicrousd) },
        context(chosen.maxCostMicrousd, signal),
      );
      // The provenance holds the prompt: it never leaves the adapter.
      if (!result.ok)
        return { ok: false, error: result.error, costMicrousd: micro(result.costUsd) };
      const { bytes, mediaType } = result.value;
      return { ok: true, value: { bytes, mediaType }, costMicrousd: micro(result.costUsd) };
    },
    async read(request, { signal }) {
      const { maxCostMicrousd } = config.reader;
      const result = await readPicture(
        {
          picture: request.picture,
          painter,
          prompt: request.prompt,
          route: route(reader, maxCostMicrousd),
          maxOutputTokens: request.maxOutputTokens,
          decode: request.decode,
        },
        context(maxCostMicrousd, signal),
      );
      if (!result.ok)
        return { ok: false, error: result.error, costMicrousd: micro(result.costUsd) };
      return { ok: true, value: result.value, costMicrousd: micro(result.costUsd) };
    },
  };
}
