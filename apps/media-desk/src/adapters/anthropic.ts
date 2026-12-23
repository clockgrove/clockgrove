import type Anthropic from "@anthropic-ai/sdk";
import type { Describer } from "../ports.js";

export function anthropicDescriber(
  client: Anthropic,
  options: {
    readonly model: string;
    readonly maxTokens?: number;
    readonly inputMicrousdPerToken: number;
    readonly outputMicrousdPerToken: number;
  },
): Describer {
  return {
    async describe(jpeg, { signal, instructions }) {
      const message = await client.messages.create(
        {
          model: options.model,
          max_tokens: options.maxTokens ?? 512,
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
        { signal },
      );
      const text = message.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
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
