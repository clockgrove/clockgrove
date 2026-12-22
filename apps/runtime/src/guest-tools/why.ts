import { fromJsonSchema } from "@modelcontextprotocol/server";
import { answerFromPaper, citations, paperDay } from "./paper.js";
import { defineGuestTool } from "./registry.js";
import { game, kind, object } from "./schema.js";

defineGuestTool({
  names: ["why"],
  register: ({ server, call, answer, fail, cited }) =>
    server.registerTool(
      "why",
      {
        description:
          "Explain a perceived event by its position from recap, or ask about the score or last refusal (default). Or pass a gazette item's eventIds with its day for their causes in that day's public feed.",
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema({
          ...object({
            ...game,
            event: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            topic: kind("score", "refusal"),
            eventIds: citations,
            day: paperDay,
          }),
          required: Object.keys(game),
          dependentRequired: { eventIds: ["day"], day: ["eventIds"] },
          not: {
            anyOf: [
              { required: ["event", "topic"] },
              { required: ["event", "eventIds"] },
              { required: ["topic", "eventIds"] },
            ],
          },
        }),
      },
      async (args) => {
        const {
          gameId,
          token,
          event,
          topic = "refusal",
          eventIds,
          day,
        } = args as {
          gameId: string;
          token: string;
          event?: number;
          topic?: string;
          eventIds?: string[];
          day?: number;
        };
        if (eventIds !== undefined && day !== undefined) {
          // The paper is public: its citations answer without the game, as the gazette does.
          return answerFromPaper(fail, () => cited(BigInt(day), eventIds));
        }
        const query = event === undefined ? `topic=${topic}` : `event=${event}`;
        return answer(await call(`/${gameId}/why?guest=1&${query}`, token), (body) => body);
      },
    ),
});
