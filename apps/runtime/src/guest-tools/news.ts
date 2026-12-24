import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { MAX_NEWS_LIMIT, NEWS_KINDS } from "../private-game-news.js";
import { defineGuestTool } from "./registry.js";
import { game, kind, object } from "./schema.js";

const minute = { type: "integer", minimum: 0, maximum: 1439 } as const;
const orNull = (schema: JsonSchemaType): JsonSchemaType => ({
  anyOf: [schema, { type: "null" }],
});

defineGuestTool({
  names: ["news"],
  register: ({ server, call, answer }) =>
    server.registerTool(
      "news",
      {
        description:
          "Whether this private game may tell the player when there is news while they are away. Off until they turn it on. With only gameId and token it returns {on, kinds, timeZone, quietHours, limit, handle, used, offered}; offered lists the kinds of news this world has. Pass only the fields to change, and only as the player asked: never turn it on for them. The agreement is theirs alone and holds in every app they play from.",
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        inputSchema: fromJsonSchema({
          type: "object",
          properties: {
            ...game,
            on: { type: "boolean" },
            kinds: {
              type: "array",
              items: kind(...Object.keys(NEWS_KINDS)),
              description: "The kinds they want, from offered. Replaces the earlier choice.",
            },
            timeZone: {
              ...orNull({ type: "string", minLength: 1 }),
              description: "Their IANA time zone, such as Europe/Paris. Quiet hours follow it.",
            },
            quietHours: {
              ...orNull(object({ startMinute: minute, endMinute: minute })),
              description:
                "When to send nothing, in minutes from their midnight: 22:00 to 07:00 is {startMinute: 1320, endMinute: 420}. News waits until it ends.",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: MAX_NEWS_LIMIT,
              description: "The most signals this game ever sends them.",
            },
            handle: {
              ...orNull({ type: "string", minLength: 1, maxLength: 256 }),
              description:
                "Where this app wants signals sent: any opaque text the app gave you. The world never reads it.",
            },
          },
          required: ["gameId", "token"],
          additionalProperties: false,
        }),
      },
      async (args) => {
        const { gameId, token, ...change } = args as { gameId: string; token: string };
        const init =
          Object.keys(change).length > 0
            ? { method: "POST", body: JSON.stringify(change) }
            : undefined;
        return answer(await call(`/${gameId}/news`, token, init), (body) => body);
      },
    ),
});
