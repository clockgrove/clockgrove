import OpenAI, { toFile } from "openai";
import type { Transcriber } from "../ports.js";

/**
 * How the owner's transcription model is billed, as the desk's configuration states it. There is
 * no default and nothing is inferred from the model's name or its answers.
 */
export type TranscriptionBilling =
  | { readonly kind: "duration"; readonly microusdPerMinute: number }
  | {
      readonly kind: "tokens";
      readonly inputMicrousdPerToken: number;
      readonly outputMicrousdPerToken: number;
    };

export interface OpenAITranscriberOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly billing: TranscriptionBilling;
  /** The transport, for tests; the global `fetch` otherwise. */
  readonly fetch?: typeof fetch;
}

/**
 * Builds its own SDK client with one attempt per call: a lost answer can follow a request the
 * service billed, and a retry would spend past the reservation. It takes no ready-made client and
 * no retry setting.
 *
 * By duration, the desk reserves the recording's length, rounded up to the next second plus one,
 * at the price per minute before each call. By tokens it states no maximum: the request can't
 * limit its output tokens, so a desk with a budget never calls it.
 *
 * Cost comes from the `usage` the answer reports. A usage that doesn't fit the declared billing,
 * or none, throws, so the call keeps its whole reservation, and the adapter refuses every later
 * call until its configuration is fixed. From then on it states no maximum, so a desk with a budget
 * never reserves for a call the adapter would refuse unsent.
 */
export function openaiTranscriber(options: OpenAITranscriberOptions): Transcriber {
  const { billing } = options;
  if (billing?.kind !== "duration" && billing?.kind !== "tokens")
    throw new Error("The transcription billing must be stated: by duration or by tokens");
  const client = new OpenAI({
    apiKey: options.apiKey,
    maxRetries: 0,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  let misbilled = false;
  return {
    // Once misbilled it states no maximum, so a desk with a budget refuses before reserving.
    maxCostMicrousd: ({ durationS }) =>
      misbilled ||
      billing.kind !== "duration" ||
      durationS === undefined ||
      !Number.isFinite(durationS)
        ? undefined
        : Math.ceil(((Math.ceil(durationS) + 1) * billing.microusdPerMinute) / 60),
    async transcribe(m4a, { signal }) {
      if (misbilled)
        throw new Error("The transcription billing doesn't fit the answers; fix the configuration");
      // A fixed neutral name: the sender's file name never leaves the desk.
      const file = await toFile(m4a, "sound.m4a", { type: "audio/mp4" });
      const request = { signal, maxRetries: 0 };
      const model = options.model;
      const transcription =
        model === "whisper-1"
          ? await client.audio.transcriptions.create(
              {
                model,
                file,
                response_format: "verbose_json",
                timestamp_granularities: ["segment"],
              },
              request,
            )
          : await client.audio.transcriptions.create(
              { model, file, response_format: "json" },
              request,
            );
      const { usage } = transcription;
      let costMicrousd: number;
      if (billing.kind === "duration" && usage?.type === "duration") {
        costMicrousd = Math.ceil((usage.seconds * billing.microusdPerMinute) / 60);
      } else if (billing.kind === "tokens" && usage?.type === "tokens") {
        costMicrousd = Math.ceil(
          usage.input_tokens * billing.inputMicrousdPerToken +
            usage.output_tokens * billing.outputMicrousdPerToken,
        );
      } else {
        misbilled = true;
        throw new Error("The transcription's usage doesn't fit the declared billing");
      }
      const { text } = transcription;
      if (model !== "whisper-1" || !text.trim()) return { text, costMicrousd };
      if (!("segments" in transcription) || !Array.isArray(transcription.segments))
        throw new Error("Missing transcript segments");
      // Only the text that goes through moderation may be indexed. Keep offsets, never a
      // second version of the speech supplied by the provider.
      const times: [number, number, number][] = [];
      let offset = 0;
      for (const segment of transcription.segments) {
        const slice = segment.text.trim();
        if (!slice) continue;
        const at = offset + text.slice(offset).search(/\S/u);
        const start = Math.round(segment.start * 1000);
        const end = Math.round(segment.end * 1000);
        if (
          at < offset ||
          !text.startsWith(slice, at) ||
          !Number.isFinite(segment.start) ||
          !Number.isFinite(segment.end) ||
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
