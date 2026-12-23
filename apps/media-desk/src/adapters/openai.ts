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
      const transcription = await client.audio.transcriptions.create(
        {
          model: options.model,
          // A fixed neutral name: the sender's file name never leaves the desk.
          file: await toFile(m4a, "sound.m4a", { type: "audio/mp4" }),
          response_format: "json",
        },
        { signal, maxRetries: 0 },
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
      return { text: transcription.text, costMicrousd };
    },
  };
}
