import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { MAX_NEWS_LIMIT, NEWS_KINDS } from "../private-game-news.js";
import { WORLD_NEWS_KINDS, WORLD_NEWS_ROUTE } from "../world-news-kinds.js";
import { defineGuestTool } from "./registry.js";
import { type Fields, game, kind, object } from "./schema.js";
import { SharedRefusal } from "./shared-play.js";

const minute = { type: "integer", minimum: 0, maximum: 1439 } as const;
const orNull = (schema: JsonSchemaType): JsonSchemaType => ({
  anyOf: [schema, { type: "null" }],
});

defineGuestTool({
  names: ["news"],
  register: ({ server, call, answer, fail, shared }) =>
    server.registerTool(
      "news",
      {
        description:
          "Whether this world may tell the player when there is news while they are away. Pass gameId and token for a private game, or the token alone for the world a shared_* token plays in. Off until they turn it on. With nothing more it returns {on, kinds, timeZone, quietHours, limit, handle, used, offered}; offered lists the kinds of news it has. Pass only the fields to change, and only as the player asked: never turn it on for them. The agreement is theirs alone and holds in every app they play from.",
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        inputSchema: fromJsonSchema({
          type: "object",
          properties: {
            ...game,
            on: { type: "boolean" },
            kinds: {
              type: "array",
              items: kind(
                ...new Set([...Object.keys(NEWS_KINDS), ...Object.keys(WORLD_NEWS_KINDS)]),
              ),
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
              description: "The most signals it ever sends them.",
            },
            handle: {
              ...orNull({ type: "string", minLength: 1, maxLength: 256 }),
              description:
                "Where this app wants signals sent: any opaque text the app gave you. The world never reads it.",
            },
          },
          required: ["token"],
          additionalProperties: false,
        }),
      },
      async (args) => {
        const { gameId, token, ...change } = args as { gameId?: string; token: string };
        const changing = Object.keys(change).length > 0;
        if (gameId !== undefined)
          return answer(
            await call(
              `/${gameId}/news`,
              token,
              changing ? { method: "POST", body: JSON.stringify(change) } : undefined,
            ),
            (body) => body,
          );
        let result: Fields;
        try {
          const scope = { version: 1, ...(await shared.scopeOf(token)) };
          const body = changing ? { scope, change } : { scope };
          result = await shared.required("runtime", WORLD_NEWS_ROUTE, token, body);
        } catch (error) {
          if (!(error instanceof SharedRefusal)) throw error;
          const refusal = JSON.stringify(error.body);
          fail(refusal);
          return { content: [{ type: "text" as const, text: refusal }], isError: true };
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result,
        };
      },
    ),
});
