import { sha256Hex } from "@clockgrove/kernel";
import type { PrivateGamePerception } from "@clockgrove/simulator";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import {
  type EventResult,
  EventsError,
  EventsExtension,
} from "@modelcontextprotocol/server/ext/events";
import { readVisitorEvents } from "./visitor-event-read.js";

const events = [
  [
    "visitor.speech",
    "Words heard by this visitor, including a whisper addressed to them.",
    ["speakerId", "kind", "text"],
  ],
  ["visitor.arrived", "A person came into view here.", ["personId"]],
  ["visitor.left", "A person left the visitor's view here.", ["personId"]],
  ["visitor.place", "The visible place or its conditions or exits changed.", ["placeId"]],
  ["visitor.outcome", "A private game reached its outcome.", ["outcome"]],
] as const;
const text = { type: "string", minLength: 1 } as const;
function fields<T = string>(keys: readonly string[]) {
  return fromJsonSchema<Record<string, T>>({
    type: "object",
    properties: Object.fromEntries(keys.map((key) => [key, text])),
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
  for (const [name, description, keys] of events) {
    if (!guest && name === "visitor.outcome") continue;
    extension.registerEvent(name, {
      description,
      inputSchema,
      payloadSchema: fields<unknown>(keys),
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
  call: (path: string, token: string) => Promise<Response>,
  runtime: ((request: Request) => Promise<Response>) | undefined,
  scopeOf: (token: string) => Promise<Record<string, unknown>>,
) {
  const extension = new EventsExtension({ checkIntervalMs: 1000, defaultNextPollMs: 1000 });
  registerVisitorEvents(
    extension,
    async (name, { token, gameId }, cursor, max) => {
      if (!token) throw new EventsError("invalidParams", "Missing guest token");
      if (gameId) {
        const read = async (path: string) => {
          const response = await call(`/${gameId}/${path}`, token);
          if (!response.ok)
            throw new EventsError(
              response.status === 429 ? "resourceExhausted" : "forbidden",
              "Private game unavailable",
            );
          return await response.json();
        };
        return privateEvents(read, gameId, name, cursor, max);
      }
      if (!runtime || name === "visitor.outcome")
        throw new EventsError("forbidden", "Requires a private game");
      const scope = await scopeOf(token);
      return readVisitorEvents(runtime, token, scope as Record<string, string>, name, cursor, max);
    },
    true,
  );
  return extension;
}

type PerceptionRow = { position: number; perception: PrivateGamePerception };
async function privateEvents(
  read: (path: string) => Promise<unknown>,
  gameId: string,
  name: string,
  cursor: string | null,
  max: number,
): Promise<EventResult> {
  const { answer, place, exits } = (await read("look")) as {
    answer: { turn: number; outcome: string; light: string };
    place?: { id: string };
    exits: unknown;
  };
  if (cursor === "won" || (answer.outcome === "won" && cursor === null))
    throw new EventsError("forbidden", "Game ended");
  if (name === "visitor.outcome" || name === "visitor.place") {
    const outcome = name === "visitor.outcome";
    const next = outcome
      ? answer.outcome
      : sha256Hex(new TextEncoder().encode(JSON.stringify([place, exits, answer.light])));
    const changed =
      cursor !== null &&
      cursor !== next &&
      (outcome ? answer.outcome === "won" : place !== undefined);
    return {
      cursor: answer.outcome === "won" ? "won" : next,
      events: changed
        ? [
            {
              eventId: `${gameId}-${name}-${answer.turn}`,
              data: outcome ? { outcome: answer.outcome } : { placeId: place?.id },
            },
          ]
        : [],
    };
  }
  const after = Number(cursor ?? 0);
  if (!Number.isSafeInteger(after) || after < 0)
    throw new EventsError("invalidParams", "Invalid game cursor");
  const { perceptions } = (await read(`perceptions?after=${after}`)) as {
    perceptions: PerceptionRow[];
  };
  const events: EventResult["events"] = [];
  let last = after;
  for (const { position, perception } of perceptions) {
    if (cursor !== null && name === `visitor.${perception.kind}` && perception.kind !== "act") {
      if (events.length === max) return { events, cursor: String(last), hasMore: true };
      const data =
        perception.kind === "speech"
          ? { speakerId: perception.speaker.id, kind: "say", text: perception.text }
          : { personId: perception.person.id };
      events.push({ eventId: `${gameId}-${position}`, data });
    }
    last = position;
  }
  return { events, cursor: answer.outcome === "won" ? "won" : String(last) };
}
