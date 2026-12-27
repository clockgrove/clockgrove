// The Maker and the Mixer over Assetgrove's published library. It supplies the model routes,
// reference labelling, the per-call spending cap, the speech, the line check, the mixing and the AI
// marks; the desk adds up what calls spend together.
import {
  type Context,
  type Cost,
  checkSpeech,
  make,
  type Route,
  readPicture,
  speakConversation,
} from "@clockgrove/assetgrove-make";
import { DEFAULT_READER, type MakeCost, type Maker, type SpokenLine } from "../ports.js";
import { atOnce, LINES_PER_CALL } from "../radio/at-once.js";
import type { StockVoice } from "../radio/voices.js";

export { assetgroveMixer } from "./mixer.js";

export interface AssetgroveRoute {
  readonly model: string;
  /** The most one call may cost: the desk reserves it and the library caps the call at it. */
  readonly maxCostMicrousd: number;
}

export interface AssetgroveMakerConfig {
  readonly painter: AssetgroveRoute;
  readonly sound: AssetgroveRoute;
  readonly reader: Omit<AssetgroveRoute, "model"> & { readonly model?: string };
  /** The most one spoken line may cost. Without it, and `check`, the desk speaks nothing. */
  readonly speech?: Omit<AssetgroveRoute, "model">;
  /** The most one line's check may cost. */
  readonly check?: Omit<AssetgroveRoute, "model">;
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
  const context = (maxCostMicrousd: number, signal: AbortSignal): Context => ({
    signal,
    capUsd: maxCostMicrousd / 1e6,
    now,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.provider ? { provider: config.provider } : {}),
  });
  const speech = config.speech;
  const check = config.check;
  return {
    painter,
    reader,
    speaks: speech !== undefined && check !== undefined,
    maxCostMicrousd: (call) =>
      call === "speech"
        ? (speech?.maxCostMicrousd ?? 0)
        : call === "check"
          ? (check?.maxCostMicrousd ?? 0)
          : (call === "read" ? config.reader : call === "image" ? config.painter : config.sound)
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
    async speak(lines, { signal }) {
      if (speech === undefined || lines.length === 0)
        return { ok: false, error: "invalid", costMicrousd: 0 };
      const cast = ({ model, id }: StockVoice) => ({
        route: route(model, speech.maxCostMicrousd),
        voice: { id, settings: { speed: 1 } },
        auditionedLanguages: [],
      });
      // The library takes at most 32 lines a call: a longer script is several conversations.
      const calls: (typeof lines)[] = [];
      for (let at = 0; at < lines.length; at += LINES_PER_CALL)
        calls.push(lines.slice(at, at + LINES_PER_CALL));
      const results = await atOnce(
        calls,
        (call) =>
          speakConversation(
            call.map(({ speaker, words, voice, delivery }) => ({
              speaker,
              prompt: words,
              cast: cast(voice),
              ...(delivery === undefined ? {} : { delivery }),
            })),
            context(speech.maxCostMicrousd * call.length, signal),
          ),
        ({ ok }) => !ok,
      );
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
      const result = await checkSpeech(
        { wav: line.bytes, script: line.words },
        context(check.maxCostMicrousd, signal),
      );
      if (!result.ok)
        return { ok: false, error: result.error, costMicrousd: micro(result.costUsd) };
      // What was heard stays here: only the verdict leaves the adapter.
      return { ok: true, value: result.value.status, costMicrousd: micro(result.costUsd) };
    },
  };
}
