import { z } from "@clockgrove/model-gateway";
import { EventsError, type EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { now } from "./clock.js";
import { GAME_LIST_PAGE, readGameList, type WorldMcpReadApplication } from "./world-mcp-reads.js";

const payload = z.strictObject({ gameId: z.uuid() });
const game = z.object({
  ...payload.shape,
  startedAtMs: z.int(),
  lastActiveAtMs: z.int(),
  status: z.enum(["playing", "won", "ended"]),
});
const page = z.object({ games: z.array(game).max(GAME_LIST_PAGE) });
const checkpoint = z.strictObject({
  type: z.enum(["game.started", "game.won", "game.idle"]),
  idleSeconds: z.int().positive().nullable(),
  observedAt: z.int(),
  matches: z.array(z.tuple([payload.shape.gameId, z.int()])).max(GAME_LIST_PAGE),
});

function resume(cursor: string, type: string, idleSeconds: number | null) {
  try {
    const prior = checkpoint.parse(JSON.parse(cursor));
    if (prior.type === type && prior.idleSeconds === idleSeconds)
      return { observedAt: prior.observedAt, matches: new Map(prior.matches) };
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
    type: z.infer<typeof checkpoint>["type"],
    cursor: string | null,
    idleSeconds: number | null = null,
  ) {
    const previous = cursor === null ? null : resume(cursor, type, idleSeconds);
    const observedAt = now();
    const result = await readGameList(games, credential);
    if (!result.ok)
      throw new EventsError(result.status === 429 ? "resourceExhausted" : "forbidden", result.code);

    const matches: [string, number][] = [];
    const events = [];
    for (const { gameId, startedAtMs, lastActiveAtMs, status } of page.parse(result.value).games) {
      if (type === "game.won" && status !== "won") continue;
      if (
        idleSeconds !== null &&
        (status !== "playing" || observedAt - lastActiveAtMs < idleSeconds * 1000)
      )
        continue;
      // Reading a won game can refresh its activity without causing another win.
      const position = idleSeconds === null ? startedAtMs : lastActiveAtMs;
      matches.push([gameId, position]);
      if (!previous || previous.matches.get(gameId) === position) continue;
      // An old game can return to the first page after new activity.
      if (type === "game.started" && startedAtMs < previous.observedAt) continue;
      const at =
        idleSeconds === null
          ? type === "game.started"
            ? startedAtMs
            : lastActiveAtMs
          : lastActiveAtMs + idleSeconds * 1000;
      events.push({
        eventId: `${type}:${gameId}:${at}`,
        timestamp: new Date(at).toISOString(),
        data: { gameId },
      });
    }
    return { events, cursor: JSON.stringify({ type, idleSeconds, observedAt, matches }) };
  }

  for (const type of ["game.started", "game.won"] as const)
    extension.registerEvent(type, {
      description:
        type === "game.started" ? "New private games." : "Private games entering won status.",
      inputSchema: z.strictObject({}),
      payloadSchema: payload,
      delivery: { poll: false, webhook: false },
      check: (_ctx, _args, cursor) => check(type, cursor),
    });
  extension.registerEvent("game.idle", {
    description: "Playing private games reaching the chosen inactivity threshold.",
    inputSchema: z.strictObject({ idleSeconds: z.int().positive() }),
    payloadSchema: payload,
    delivery: { poll: false, webhook: false },
    check: (_ctx, args, cursor) => check("game.idle", cursor, args.idleSeconds),
  });
}
