import { fromJsonSchema } from "@modelcontextprotocol/server";
import { defineGuestTool } from "./registry.js";
import { game, kind, object } from "./schema.js";

defineGuestTool({
  names: ["why"],
  register: ({ server, call, answer }) =>
    server.registerTool(
      "why",
      {
        description:
          "Explain a perceived event by its position from recap, or ask about the score or last refusal (default).",
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema({
          ...object({
            ...game,
            event: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            topic: kind("score", "refusal"),
          }),
          required: Object.keys(game),
          not: { required: ["event", "topic"] },
        }),
      },
      async (args) => {
        const {
          gameId,
          token,
          event,
          topic = "refusal",
        } = args as {
          gameId: string;
          token: string;
          event?: number;
          topic?: string;
        };
        const query = event === undefined ? `topic=${topic}` : `event=${event}`;
        return answer(await call(`/${gameId}/why?guest=1&${query}`, token), (body) => body);
      },
    ),
});
