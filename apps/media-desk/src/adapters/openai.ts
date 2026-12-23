import { type OpenAI, toFile } from "openai";
import type { Transcriber } from "../ports.js";

/**
 * `microusdPerMinute` is the price per minute of audio, and for a token-billed model the most a
 * minute of audio can cost: the desk reserves it for the recording's length, rounded up to the
 * next second plus one, before each call.
 *
 * Cost comes from the `usage` the response reports: seconds of audio for duration-billed models
 * (priced per minute), tokens for token-billed ones (priced per token when those prices are
 * given). A response without a usage that can be priced throws, so no call is counted as free.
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
      durationS === undefined || !Number.isFinite(durationS)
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
        { signal },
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
