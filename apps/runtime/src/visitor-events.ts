import { sha256Hex } from "@clockgrove/kernel";
import type { PrivateGamePerception } from "@clockgrove/simulator";
import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import {
  type EventResult,
  EventsError,
  EventsExtension,
} from "@modelcontextprotocol/server/ext/events";
import { registerGuestMcpEvents } from "./guest-mcp-events.js";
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
  ["visitor.outcome", "A game this player is in reached its outcome.", ["outcome"]],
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
    ? fromJsonSchema<Record<string, string>>({
        type: "object",
        properties: {
          token: text,
          gameId: {
            type: "string",
            pattern: "^[a-f0-9-]{36}$",
            description: "Supply for a private game. Omit for shared play.",
          },
        },
        required: ["token"],
        additionalProperties: false,
      })
    : fields(["tenantId", "worldId", "timelineId", "spaceId"]);
  for (const [name, description, keys, optional] of events) {
    if (!guest && name === "visitor.outcome") continue;
    extension.registerEvent(name, {
      description,
      inputSchema,
      payloadSchema: fields<unknown>(keys, optional),
      // A guest's only webhook is for news.
      ...(guest && { delivery: { webhook: false } as const }),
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
  games: ((request: Request) => Promise<Response>) | undefined,
  base: string,
  runtime: ((request: Request) => Promise<Response>) | undefined,
  scopeOf: (token: string) => Promise<Record<string, unknown>>,
  game: JsonSchemaType,
  read: (path: string, token: string) => Promise<Response>,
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
  registerGuestMcpEvents(extension, game, read);
  registerVisitorEvents(
    extension,
    async (name, { token, gameId }, cursor, max) => {
      if (!token) throw new EventsError("invalidParams", "Missing guest token");
      if (gameId) {
        if (!games) throw new EventsError("forbidden", "Private game unavailable");
        return privateEvents(games, base, token, gameId, name, cursor, max);
      }
      if (!runtime) throw new EventsError("forbidden", "Visitor unavailable");
      const scope = await scopeOf(token);
      return readVisitorEvents(runtime, token, scope as Record<string, string>, name, cursor, max);
    },
    true,
  );
  extension.registerEvent("visitor.perception", {
    description: "Each item this player perceives, as in play_look. Resume with the last cursor.",
    inputSchema: fields(["token"]),
    payloadSchema: fromJsonSchema<Record<string, unknown>>({
      type: "object",
      properties: {
        category: text,
        eventIds: { type: "array", items: text },
        private: { const: true },
        text,
        speech: { type: "object" },
      },
      required: ["category", "eventIds"],
    }),
    delivery: { webhook: false },
    async check(_ctx, { token }, cursor) {
      if (!token || !runtime) throw new EventsError("forbidden", "Visitor unavailable");
      try {
        const scope = await scopeOf(token);
        return await readVisitorEvents(
          runtime,
          token,
          scope as Record<string, string>,
          "visitor.perception",
          cursor,
          1,
        );
      } catch (error) {
        if (error instanceof EventsError) throw error;
        throw new EventsError("forbidden", "Visitor unavailable");
      }
    },
  });
  if (news && runtime) registerNewsEvent(extension, fields<unknown>(["token"]));
  return extension;
}

type PerceptionRow = { position: number; perception: PrivateGamePerception };
async function privateEvents(
  games: (request: Request) => Promise<Response>,
  base: string,
  token: string,
  gameId: string,
  name: string,
  cursor: string | null,
  max: number,
): Promise<EventResult> {
  if (cursor === "won" || cursor === "ended") throw new EventsError("forbidden", "Game ended");
  const url = new URL(`/internal/private-game-events/${gameId}`, base);
  const outcome = name === "visitor.outcome";
  const [offset, previousPlace] = cursor?.split(":") ?? [];
  const after = Number(offset ?? 0);
  if (!Number.isSafeInteger(after) || after < 0)
    throw new EventsError("invalidParams", "Invalid game cursor");
  if (cursor !== null) url.searchParams.set("after", String(after));
  if (name === "visitor.place") url.searchParams.set("place", "1");
  else if (!outcome) url.searchParams.set("perceptions", "1");
  const response = await games(new Request(url, { headers: { authorization: `Bearer ${token}` } }));
  if (!response.ok)
    throw new EventsError(
      response.status === 429 ? "resourceExhausted" : "forbidden",
      "Private game unavailable",
    );
  const { status, position, place, exits, light, perceptions } = (await response.json()) as {
    status: string;
    position: number;
    place?: { id: string };
    exits?: unknown;
    light?: string;
    perceptions?: PerceptionRow[];
  };
  const ended = status !== "playing";
  if (ended && cursor === null) throw new EventsError("forbidden", "Game ended");
  if (outcome || name === "visitor.place") {
    const digest = outcome
      ? undefined
      : sha256Hex(new TextEncoder().encode(JSON.stringify([place, exits, light])));
    const changed =
      cursor !== null && (outcome ? ended : place !== undefined && previousPlace !== digest);
    return {
      cursor: ended ? status : outcome ? String(position) : `${position}:${digest}`,
      events: changed
        ? [
            {
              eventId: `${gameId}-${name}-${position}`,
              data: outcome ? { outcome: status } : { placeId: place?.id },
            },
          ]
        : [],
    };
  }
  const events: EventResult["events"] = [];
  let last = after;
  for (const { position, perception } of perceptions ?? []) {
    if (
      cursor !== null &&
      name === `visitor.${perception.kind}` &&
      perception.kind !== "act" &&
      perception.kind !== "heard"
    ) {
      if (events.length === max) return { events, cursor: String(last), hasMore: true };
      const data =
        perception.kind === "speech"
          ? {
              speakerId: perception.speaker.id,
              kind: "say",
              text: perception.text,
              ...(perception.private && { private: true }),
            }
          : { personId: perception.person.id };
      events.push({ eventId: `${gameId}-${position}`, data });
    }
    last = position;
  }
  return { events, cursor: ended ? status : String(position) };
}
