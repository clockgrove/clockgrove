import { fromJsonSchema } from "@modelcontextprotocol/server";
import { answerFromPaper, citations, paperDay } from "./paper.js";
import { defineGuestTool } from "./registry.js";
import { FILE_WORDS, game, kind, object, text } from "./schema.js";

defineGuestTool({
  names: ["why"],
  register: ({ server, call, answer, fail, cited }) =>
    server.registerTool(
      "why",
      {
        description:
          "Explain a perceived event by its position from recap, or ask about the score or last refusal (default). Pass thing, the id in look of a photo, recording or film before the player, for who left it there, on which turn, and the recorded acts that say so. Or pass a gazette item's eventIds with its day for their causes in that day's public feed." +
          FILE_WORDS,
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema({
          ...object({
            ...game,
            event: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            topic: kind("score", "refusal"),
            thing: text,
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
              { required: ["thing", "event"] },
              { required: ["thing", "topic"] },
              { required: ["thing", "eventIds"] },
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
          thing,
          eventIds,
          day,
        } = args as {
          gameId: string;
          token: string;
          event?: number;
          topic?: string;
          thing?: string;
          eventIds?: string[];
          day?: number;
        };
        if (eventIds !== undefined && day !== undefined) {
          // The paper is public: its citations answer without the game, as the gazette does.
          return answerFromPaper(fail, () => cited(BigInt(day), eventIds));
        }
        const query =
          thing !== undefined
            ? `left=${encodeURIComponent(thing)}`
            : event === undefined
              ? `topic=${topic}`
              : `event=${event}`;
        return answer(await call(`/${gameId}/why?guest=1&${query}`, token), (body) => body);
      },
    ),
});
