import { type OpenAI, toFile } from "openai";
import type { Transcriber } from "../ports.js";

/**
 * `microusdPerMinute` is the price per minute of audio for a duration-billed model: the desk
 * reserves it for the recording's length, rounded up to the next second plus one, before each
 * call. A token-billed model (token prices given) states no maximum: the request can't limit its
 * output tokens, so nothing bounds a call's cost, and a desk with a budget never calls it.
 *
 * Cost comes from the `usage` the response reports: seconds of audio for duration-billed models
 * (priced per minute), tokens for token-billed ones (priced per token when those prices are
 * given). A response without a usage that can be priced throws, so no call is counted as free.
 *
 * Each call is one attempt: the SDK's own retries are off, since a lost answer can follow a
 * request the service billed, and a retry would spend past the reservation.
 */
export function openaiTranscriber(
  client: OpenAI,
  options: {
    readonly model: string;
    readonly microusdPerMinute: number;
    readonly inputMicrousdPerToken?: number;
    readonly outputMicrousdPerToken?: number;
  },
): Transcriber {
  return {
    maxCostMicrousd: ({ durationS }) =>
      durationS === undefined ||
      !Number.isFinite(durationS) ||
      options.inputMicrousdPerToken !== undefined ||
      options.outputMicrousdPerToken !== undefined
        ? undefined
        : Math.ceil(((Math.ceil(durationS) + 1) * options.microusdPerMinute) / 60),
    async transcribe(m4a, { signal }) {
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
      if (usage?.type === "duration") {
        costMicrousd = Math.ceil((usage.seconds * options.microusdPerMinute) / 60);
      } else if (
        usage?.type === "tokens" &&
        options.inputMicrousdPerToken !== undefined &&
        options.outputMicrousdPerToken !== undefined
      ) {
        costMicrousd = Math.ceil(
          usage.input_tokens * options.inputMicrousdPerToken +
            usage.output_tokens * options.outputMicrousdPerToken,
        );
      } else {
        throw new Error("the transcription reported no usage that can be priced");
      }
      return { text: transcription.text, costMicrousd };
    },
  };
}
