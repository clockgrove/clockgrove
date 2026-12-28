import { createGateway } from "@ai-sdk/gateway";
import type { Transcriber } from "../ports.js";
import { type TranscriptionBilling, transcriptionModel } from "../settings.js";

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
    throw new Error("Duration billing must be stated for transcription");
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
        throw new Error("The transcription billing doesn't fit the answers; fix the configuration");
      // One SDK dispatch. A lost answer may already have spent the reservation.
      const { text, durationInSeconds, segments, words } = await client.doGenerate({
        audio: m4a,
        mediaType: "audio/mp4",
        abortSignal: signal,
      });
      if (
        durationInSeconds === undefined ||
        !Number.isFinite(durationInSeconds) ||
        durationInSeconds <= 0
      ) {
        misbilled = true;
        throw new Error("The transcription's usage doesn't fit the declared billing");
      }
      const costMicrousd = cost(durationInSeconds);
      if (!text.trim()) return { text, costMicrousd };
      // Only the text that goes through moderation may be indexed. Keep offsets, never a
      // second version of the speech supplied by the provider.
      const times: [number, number, number][] = [];
      let offset = 0;
      for (const segment of words?.length ? words : segments) {
        const slice = segment.text.trim();
        if (!slice) continue;
        const at = offset + text.slice(offset).search(/\S/u);
        const start = Math.round(segment.startSecond * 1000);
        const end = Math.round(segment.endSecond * 1000);
        if (
          at < offset ||
          !text.startsWith(slice, at) ||
          !Number.isFinite(segment.startSecond) ||
          !Number.isFinite(segment.endSecond) ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < (times.at(-1)?.[1] ?? 0) ||
          end <= start
        )
          throw new Error("Invalid transcript segment");
        offset = at + slice.length;
        times.push([offset, start, end]);
      }
      if (text.slice(offset).trim()) throw new Error("Incomplete transcript segments");
      times[times.length - 1]![0] = text.length;
      return { text, times, costMicrousd };
    },
  };
}
