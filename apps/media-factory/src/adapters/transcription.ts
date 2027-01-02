import { createGateway } from "@ai-sdk/gateway";
import { BillingMismatch, ProviderOutputError } from "../diagnostics.js";
import type { Transcriber } from "../ports.js";
import { ConfigError, type TranscriptionBilling, transcriptionModel } from "../settings.js";

interface TranscriberOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly billing: TranscriptionBilling;
  readonly fetch?: typeof fetch;
}

export function gatewayTranscriber(options: TranscriberOptions): Transcriber {
  const model = transcriptionModel(options.model);
  const { billing } = options;
  if (
    billing?.kind !== "duration" ||
    !Number.isFinite(billing.microusdPerMinute) ||
    billing.microusdPerMinute < 0
  )
    throw new ConfigError("billing: Duration billing must be stated for transcription");
  const client = createGateway({
    apiKey: options.apiKey,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  }).transcription(model);
  // https://vercel.com/docs/ai-gateway/modalities/speech-to-text
  // Deepgram rounds each recording up to whole seconds before charging.
  const cost = (seconds: number) =>
    Math.ceil((Math.ceil(seconds) * billing.microusdPerMinute) / 60);
  let misbilled = false;
  return {
    // Keep one extra second for the difference between the two duration measurements.
    maxCostMicrousd: ({ durationS }) =>
      misbilled || durationS === undefined || !Number.isFinite(durationS) || durationS <= 0
        ? undefined
        : cost(durationS + 1),
    async transcribe(m4a, { signal }) {
      if (misbilled)
        throw new BillingMismatch(
          "billing: The transcription billing doesn't fit the answers; fix the configuration",
        );
      // One SDK dispatch. A lost answer may already have spent the reservation.
      const { text, durationInSeconds, segments, words } = await client.doGenerate({
        audio: m4a,
        mediaType: "audio/mp4",
        providerOptions: { deepgram: { detectLanguage: true } },
        abortSignal: signal,
      });
      if (
        durationInSeconds === undefined ||
        !Number.isFinite(durationInSeconds) ||
        durationInSeconds <= 0
      ) {
        misbilled = true;
        throw new BillingMismatch(
          "billing: The transcription's usage doesn't fit the declared billing",
        );
      }
      const costMicrousd = cost(durationInSeconds);
      if (!text.trim()) return { text, costMicrousd };
      // Only the text that goes through moderation may be indexed. Keep offsets, never a
      // second version of the speech supplied by the provider.
      const times: [number, number, number][] = [];
      // Timed words can omit capitalization and punctuation from the formatted text.
      // Walk the original string so normalization never shifts a UTF-16 offset.
      const content = /[^\s\p{P}]/gu;
      const transcript = text.matchAll(content);
      const punctuation = /\p{P}*/uy;
      let offset = 0;
      for (const segment of words?.length ? words : segments) {
        if (!segment.text.trim()) continue;
        const previous = offset;
        for (const [character] of segment.text.matchAll(content)) {
          const match = transcript.next().value;
          if (!match || match[0].toLowerCase() !== character.toLowerCase())
            throw new ProviderOutputError("Invalid transcript segment");
          offset = match.index + match[0].length;
        }
        if (offset === previous) throw new ProviderOutputError("Invalid transcript segment");
        punctuation.lastIndex = offset;
        punctuation.exec(text);
        offset = punctuation.lastIndex;
        const start = Math.round(segment.startSecond * 1000);
        const end = Math.round(segment.endSecond * 1000);
        if (
          !Number.isFinite(segment.startSecond) ||
          !Number.isFinite(segment.endSecond) ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < (times.at(-1)?.[1] ?? 0) ||
          end <= start
        )
          throw new ProviderOutputError("Invalid transcript segment");
        times.push([offset, start, end]);
      }
      if (!times.length || !transcript.next().done)
        throw new ProviderOutputError("Incomplete transcript segments");
      times[times.length - 1]![0] = text.length;
      return { text, times, costMicrousd };
    },
  };
}
