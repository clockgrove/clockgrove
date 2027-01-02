import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import {
  type EventResult,
  EventsError,
  EventsExtension,
} from "@modelcontextprotocol/server/ext/events";
import { readVisitorEvents } from "./visitor-event-read.js";
import { type NewsCall, newsWebhooks, registerNewsEvent } from "./visitor-news.js";

const events = [
  [
    "visitor.speech",
    "Words heard by this visitor, including a whisper addressed to them, marked private: true.",
    ["speakerId", "kind", "text"],
    { private: { const: true } },
  ],
  ["visitor.arrived", "A person came into view here.", ["personId"]],
  ["visitor.left", "A person left the visitor's view here.", ["personId"]],
  ["visitor.place", "The visible place or its conditions or exits changed.", ["placeId"]],
  [
    "visitor.media",
    "A delayed picture or sound clip is ready. Collect it with play_look and this clip id.",
    ["clip"],
  ],
  ["visitor.outcome", "A game this player is in reached its outcome.", ["outcome"]],
  [
    "visitor.perception",
    "Each item this player perceives, as in play_look. Resume with the last cursor.",
    ["category", "eventIds"],
  ],
] as const;
const text = { type: "string", minLength: 1 } as const;
function fields<T = string>(
  keys: readonly string[],
  optional: Readonly<Record<string, JsonSchemaType>> = {},
) {
  return fromJsonSchema<Record<string, T>>({
    type: "object",
    properties: { ...Object.fromEntries(keys.map((key) => [key, text])), ...optional },
    required: [...keys],
    additionalProperties: false,
  });
}

type Visit = (
  name: string,
  args: Record<string, string>,
  cursor: string | null,
  max: number,
) => Promise<EventResult>;
export function registerVisitorEvents(extension: EventsExtension, visit: Visit, guest = false) {
  const inputSchema = guest
    ? fields(["token"])
    : fields(["tenantId", "worldId", "timelineId", "spaceId"]);
  for (const [name, description, keys, optional] of events) {
    const items = name === "visitor.perception";
    extension.registerEvent(name, {
      description,
      inputSchema,
      payloadSchema: items
        ? fromJsonSchema<Record<string, unknown>>({
            type: "object",
            properties: {
              category: text,
              eventIds: { type: "array", items: text },
              private: { const: true },
              text,
              speech: { type: "object" },
            },
            required: [...keys],
          })
        : fields<unknown>(keys, optional),
      // A guest's only webhook is for news.
      ...((guest || items || name === "visitor.outcome" || name === "visitor.media") && {
        delivery: { webhook: false } as const,
      }),
      async check(ctx, args, cursor) {
        try {
          // SEP-3415 default page when the client supplies no maximum.
          return await visit(name, args, cursor, ctx.maxEvents ?? 100);
        } catch (error) {
          if (error instanceof EventsError) throw error;
          throw new EventsError("forbidden", "Visitor unavailable");
        }
      },
    });
  }
}

export function guestEvents(
  runtime: ((request: Request) => Promise<Response>) | undefined,
  scopeOf: (token: string) => Promise<Record<string, unknown>>,
  news?: Pick<NewsCall, "method" | "sending" | "keys"> & { readonly token: unknown },
) {
  const extension = new EventsExtension({
    checkIntervalMs: 1000,
    defaultNextPollMs: 1000,
    ...(news &&
      runtime &&
      newsWebhooks({
        ...news,
        runtime,
        // The token, part of what the SDK digests into the subscription's id, tells guests apart.
        principal: "guest",
        async visitor() {
          const token = String(news.token);
          return { token, scope: await scopeOf(token) };
        },
      })),
  });

  registerVisitorEvents(
    extension,
    async (name, { token }, cursor, max) => {
      if (!token) throw new EventsError("invalidParams", "Missing guest token");
      if (!runtime) throw new EventsError("forbidden", "Visitor unavailable");
      const scope = await scopeOf(token);
      return readVisitorEvents(runtime, token, scope as Record<string, string>, name, cursor, max);
    },
    true,
  );
  if (news && runtime) registerNewsEvent(extension, fields<unknown>(["token"]));
  return extension;
}
