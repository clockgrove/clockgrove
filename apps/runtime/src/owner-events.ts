import { z } from "@clockgrove/model-gateway";
import { EventsError } from "@modelcontextprotocol/server/ext/events";
import { dispatchRead, type WorldMcpReadApplication } from "./world-mcp-reads.js";
import type { WorldEvents } from "./world-mcp-subscriptions.js";

const id = z.string().min(1).max(1024);
const scope = z.strictObject({ tenantId: id, worldId: id, timelineId: id, spaceId: id });
const idle = scope.extend({ idleMs: z.int().positive() });
const point = z.strictObject({
  at: z.int().nonnegative(),
  position: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
});
const kinds = {
  started: "A private world started in this town.",
  won: "A player won a game in a private world.",
  ended: "A private game ended without a human winner.",
  idle: "A private world went idle for idleMs milliseconds.",
};
export const ownerEventFilter = z
  .strictObject({
    kind: z.enum(["started", "won", "ended", "idle"]),
    idleMs: z.int().positive().optional(),
    after: point.nullable(),
  })
  .refine(({ kind, idleMs }) => (kind === "idle") === (idleMs !== undefined));

const page = z.strictObject({
  events: z.array(z.strictObject({ scope, point })),
  next: point,
  hasMore: z.boolean(),
});

function resume(cursor: string, key: string) {
  try {
    return z.strictObject({ key: z.literal(key), after: point }).parse(JSON.parse(cursor)).after;
  } catch {
    throw new EventsError("invalidParams", "Invalid private world cursor");
  }
}

export function registerOwnerEvents(
  extension: WorldEvents,
  application: WorldMcpReadApplication,
  credential: () => string,
) {
  for (const [kind, description] of Object.entries(kinds)) {
    const name = `private.${kind}`;
    extension.registerCheck(name, {
      description,
      inputSchema: kind === "idle" ? idle : scope,
      payloadSchema: scope,
      async check({ maxEvents }, args, cursor) {
        const { tenantId, worldId, timelineId, spaceId } = args;
        const idleMs = "idleMs" in args ? args.idleMs : undefined;
        const key = JSON.stringify([name, tenantId, worldId, timelineId, spaceId, idleMs]);
        const after = cursor === null ? null : resume(cursor, key);
        const result = await dispatchRead(
          application,
          "/v1/runtime/private-worlds/inspect",
          credential(),
          JSON.stringify({
            version: 1,
            tenantId,
            worldId,
            timelineId,
            spaceId,
            limit: Math.min(100, maxEvents ?? 100),
            event: { kind, idleMs, after },
          }),
        );
        if (!result.ok)
          throw new EventsError(
            result.status === 429 ? "resourceExhausted" : "forbidden",
            result.code,
          );
        const { events, next, hasMore } = page.parse(result.value);
        return {
          events: events.map(({ point, scope }) => ({
            eventId: `${name}:${point.position}${idleMs === undefined ? "" : ":" + idleMs}`,
            timestamp: new Date(point.at).toISOString(),
            data: scope,
          })),
          hasMore,
          cursor: JSON.stringify({ key, after: next }),
        };
      },
    });
  }
}
