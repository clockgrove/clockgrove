import Anthropic from "@anthropic-ai/sdk";
import { ProviderOutputError } from "../diagnostics.js";
import { type Describer, MAX_INSTRUCTION_BYTES } from "../ports.js";

/**
 * The most input tokens one image can take. Anthropic scales a larger image down before it is
 * tokenised; at the highest resolution any current model takes, an image is under 5,000 tokens:
 * https://docs.claude.com/en/docs/build-with-claude/vision. A token is at least one byte, so the
 * system prompt is bounded by its bytes; 64 more cover the message framing.
 */
export const IMAGE_TOKEN_CEILING = 5000;
const FRAMING_TOKENS = 64;

/**
 * Builds its own SDK client with one attempt per call: a retry after a lost answer could be billed
 * twice. It takes no ready-made client and no retry setting.
 */
export function anthropicDescriber(options: {
  readonly apiKey: string;
  readonly model: string;
  readonly maxTokens?: number;
  readonly inputMicrousdPerToken: number;
  readonly outputMicrousdPerToken: number;
  /** The transport, for tests; the global `fetch` otherwise. */
  readonly fetch?: typeof fetch;
}): Describer {
  const client = new Anthropic({
    apiKey: options.apiKey,
    maxRetries: 0,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const maxTokens = options.maxTokens ?? 512;
  return {
    maxCostMicrousd: () =>
      Math.ceil(
        (IMAGE_TOKEN_CEILING + MAX_INSTRUCTION_BYTES + FRAMING_TOKENS) *
          options.inputMicrousdPerToken +
          maxTokens * options.outputMicrousdPerToken,
      ),
    async describe(jpeg, { signal, instructions }) {
      if (new TextEncoder().encode(instructions).byteLength > MAX_INSTRUCTION_BYTES)
        throw new Error("The description instructions are longer than the stated maximum covers");
      const message = await client.messages.create(
        {
          model: options.model,
          max_tokens: maxTokens,
          system: instructions,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/jpeg",
                    data: Buffer.from(jpeg).toString("base64"),
                  },
                },
              ],
            },
          ],
        },
        // One attempt per call: a retry after a lost answer could be billed twice.
        { signal, maxRetries: 0 },
      );
      const text = message.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      // Only a description the model finished counts: a refusal, a cut-off or an empty answer is a
      // failed check, never a photo with no words.
      if (
        (message.stop_reason !== "end_turn" && message.stop_reason !== "stop_sequence") ||
        text.trim() === ""
      )
        throw new ProviderOutputError(
          `The describer gave no finished description (${message.stop_reason})`,
          message.stop_reason === "refusal",
        );
      const { input_tokens, output_tokens } = message.usage;
      return {
        text,
        costMicrousd: Math.ceil(
          input_tokens * options.inputMicrousdPerToken +
            output_tokens * options.outputMicrousdPerToken,
        ),
      };
    },
  };
}
