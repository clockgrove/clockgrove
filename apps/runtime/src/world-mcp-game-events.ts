import { z } from "@clockgrove/model-gateway";
import { EventsError, type EventsExtension } from "@modelcontextprotocol/server/ext/events";
import {
  type GameEventQuery,
  gameEventPage,
  gameEventPayload,
  gameEventQuery,
} from "./private-game-events.js";
import { readGameEvents, type WorldMcpReadApplication } from "./world-mcp-reads.js";

function resume(cursor: string, type: string, idleSeconds: number | null) {
  try {
    const prior = gameEventQuery.parse(JSON.parse(cursor));
    if (prior.type === type && prior.idleSeconds === idleSeconds && prior.after) return prior.after;
  } catch {
    // Never echo caller-supplied cursor content.
  }
  throw new EventsError("invalidParams", "Invalid game cursor");
}

export function registerGameEvents(
  extension: EventsExtension,
  games: WorldMcpReadApplication,
  credential: string,
) {
  async function check(
    type: GameEventQuery["type"],
    cursor: string | null,
    maxEvents: number | undefined,
    idleSeconds: number | null = null,
  ) {
    const after = cursor === null ? null : resume(cursor, type, idleSeconds);
    const result = await readGameEvents(games, credential, { type, idleSeconds, after });
    if (!result.ok)
      throw new EventsError(result.status === 429 ? "resourceExhausted" : "forbidden", result.code);
    const { scope, next, events } = gameEventPage.parse(result.value);
    const page = events.slice(0, maxEvents);
    const hasMore = page.length < events.length;
    const { sequence, at } = hasMore ? page.at(-1)! : next;
    return {
      hasMore,
      events: page.map(({ gameId, sequence, at }) => ({
        eventId: `${type}:${gameId}:${sequence}:${at}`,
        timestamp: new Date(at).toISOString(),
        data: { ...scope, gameId },
      })),
      cursor: JSON.stringify({ type, idleSeconds, after: { sequence, at } }),
    };
  }

  for (const type of ["game.started", "game.won"] as const)
    extension.registerEvent(type, {
      description:
        type === "game.started" ? "New private games." : "Private games entering won status.",
      inputSchema: z.strictObject({}),
      payloadSchema: gameEventPayload,
      delivery: { webhook: false },
      check: ({ maxEvents }, _args, cursor) => check(type, cursor, maxEvents),
    });
  extension.registerEvent("game.idle", {
    description: "Playing private games reaching the chosen inactivity threshold.",
    inputSchema: z.strictObject({ idleSeconds: z.int().positive() }),
    payloadSchema: gameEventPayload,
    delivery: { webhook: false },
    check: ({ maxEvents }, args, cursor) => check("game.idle", cursor, maxEvents, args.idleSeconds),
  });
}
