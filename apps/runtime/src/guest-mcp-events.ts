import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events";

type Perception = { position: number; cause: number; perception: Record<string, unknown> };

export function guestMcpEvents(
  game: JsonSchemaType,
  read: (path: string, token: string) => Promise<Response>,
) {
  // Use the same periodic read cadence as the world's journal stream.
  const extension = new EventsExtension({ checkIntervalMs: 15_000 });
  extension.registerEvent("game.perception", {
    description: "Your private game's perceptions. Start live or resume after a journal position.",
    inputSchema: fromJsonSchema<{ gameId: string; token: string }>(game),
    payloadSchema: fromJsonSchema<Perception>({
      type: "object",
      properties: {
        position: { type: "integer" },
        cause: { type: "integer" },
        perception: { type: "object" },
      },
      required: ["position", "cause", "perception"],
      additionalProperties: false,
    }),
    delivery: { poll: false, webhook: false },
    async check(_ctx, { gameId, token }, cursor) {
      if (
        cursor !== null &&
        (!/^(0|[1-9][0-9]*)$/u.test(cursor) || !Number.isSafeInteger(Number(cursor)))
      )
        throw new EventsError("invalidParams", "Invalid perception cursor");
      const response = await read(`/${gameId}/perceptions?after=${cursor ?? "0"}`, token);
      if (!response.ok)
        throw new EventsError(
          response.status === 429 ? "resourceExhausted" : "forbidden",
          "Cannot read this game's perceptions",
        );
      const { perceptions } = (await response.json()) as { perceptions: Perception[] };
      return {
        cursor: String(perceptions.at(-1)?.position ?? cursor ?? 0),
        events:
          cursor === null
            ? []
            : perceptions.map((data) => ({ eventId: `${gameId}:${data.position}`, data })),
      };
    },
  });
  return extension;
}
